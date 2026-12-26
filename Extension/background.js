/* =============================================================================
 * BienCouvert — Import MAIF (v2 « automatique ») — service worker (Manifest V3)
 * -----------------------------------------------------------------------------
 * v2 vs v0.1 : après l'appariement ET un consentement explicite (case à
 * cocher dans la popup, horodaté, révocable), l'extension surveille les
 * onglets maif.fr (navigation + alarme toutes les 5 min), détecte les
 * documents seule, les envoie seule à BienCouvert, et prévient l'utilisateur
 * (badge + notification + journal d'activité dans la popup). Le bouton
 * manuel « Analyser / Envoyer » de la v0.1 est conservé comme repli.
 *
 * Règles non négociables (identiques v0.1) :
 *  - L'utilisateur se connecte TOUJOURS lui-même sur maif.fr, dans son
 *    propre navigateur. Aucun identifiant MAIF n'est lu, stocké ou transmis.
 *  - Le content script ne lit jamais un champ mot de passe (il teste
 *    seulement sa PRÉSENCE pour détecter une page de connexion).
 *  - Aucun envoi automatique sans consentement explicite (bc_consent).
 *  - Le seul credential est le token d'appareil opaque, en
 *    chrome.storage.local (jamais sync), obtenu par code d'appariement.
 *    Il n'apparaît JAMAIS dans un log, une notification ou un message.
 *  - Déduplication : SHA-256 du PDF calculé localement avant envoi
 *    (bc_sentHashes) + déduplication serveur (même assureur + type +
 *    SHA-256) en filet de sécurité — un document déjà importé n'est
 *    jamais ré-envoyé.
 *  - Anti-spam API : 1 scan automatique par page et par heure, backoff
 *    exponentiel en cas d'échec, aucune boucle de retry sur session expirée.
 *
 * v0.2.1 (optimisations, 26/12/2026 — voir OPTIMISATIONS.md) :
 *  - Envoi par lots ≤ 4 Mo (Vercel Hobby plafonne le corps de requête à
 *    4,5 Mo : un lot trop gros revenait 413 et partait en backoff sans
 *    jamais aboutir) ; un 413 découpe le lot en deux et réessaie.
 *  - Déclenchement événementiel : MutationObserver côté content script
 *    (nouveaux liens apparus) + chrome.downloads (téléchargement MAIF) —
 *    le cooldown d'1 h est contourné quand le contenu a vraiment changé.
 *  - Pré-vérification HEAD avant téléchargement (taille + ETag /
 *    Last-Modified) : un document déjà envoyé n'est plus re-téléchargé.
 *  - Télémétrie log-only (pages sans document, kinds inconnus) pour
 *    corriger les sélecteurs avec les données réelles du pilote.
 *  - Garde-fou quota : le serveur plafonne les imports automatiques à
 *    10 fichiers/jour/utilisateur (embeddings gratuits 1 000 req/jour) ;
 *    l'extension s'arrête jusqu'au lendemain quand le quota est atteint.
 * ============================================================================= */

const API_BASE = 'https://api.biencouvert.fr';
const INSURER = 'MAI01';
const API = {
  pair: `${API_BASE}/api/connectors/extension/pair`,
  import: `${API_BASE}/api/connectors/extension/import`,
  selectors: `${API_BASE}/api/connectors/extension/selectors?insurer=${INSURER}`,
  telemetry: `${API_BASE}/api/connectors/extension/telemetry`,
  revokeMe: `${API_BASE}/api/connectors/extension/devices/me`,
};

const AUTO_SCAN_INTERVAL_MIN = 5; // alarme périodique
const PAGE_SCAN_COOLDOWN_MS = 60 * 60 * 1000; // 1 scan auto par page et par heure
const SESSION_EXPIRED_NOTIFY_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 1 notif / jour
const BACKOFF_STEPS_MIN = [5, 15, 30, 60]; // backoff exponentiel, plafonné à 60 min
const MAX_ACTIVITY = 20;
const MAX_PENDING = 50;
// Optimisations v0.2.1 — voir OPTIMISATIONS.md (P0/P1).
const MAX_BATCH_BYTES = 4 * 1024 * 1024; // Vercel Hobby : corps de requête plafonné à 4,5 Mo (413 au-delà) — on reste sous 4 Mo par envoi, marge pour l'overhead multipart.
const MAX_MANUAL_SCAN_INTERVAL_MS = 30 * 1000; // anti-spam du bouton « Vérifier maintenant »
const SENT_HASH_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // durée de vie du token : les empreintes plus vieilles sont purgées

/* ---------------------------------------------------------------------------
 * Stockage local — clés :
 *  bc_device        : token d'appareil (v0.1, inchangé)
 *  bc_consent       : { granted, grantedAt, scope } — envoi automatique
 *  bc_settings      : { autoSend, askBeforeSend, docTypes: {...} }
 *  bc_sentHashes    : { [sha256]: { fileName, at } } — déduplication locale
 *  bc_lastScan      : { [pageUrl]: at } — throttle 1 scan / page / heure
 *  bc_pending       : [ { url, title, documentType, fileName, pageUrl, foundAt } ]
 *  bc_activity      : [ { at, kind, text } ] — journal (max 20)
 *  bc_lastSync / bc_recentImports / bc_lastError : v0.1, inchangés
 *  bc_wasLoggedIn   : bool — détecter une expiration de session
 *  bc_backoffUntil / bc_backoffLevel : anti-spam API
 *  bc_sessionExpiredNotifiedAt : dernière notification « session expirée »
 *  bc_lastAutoScanAt : dernière vérification automatique (affichée popup)
 *  bc_quotaDay      : 'AAAA-MM-JJ' local — quota auto du jour atteint
 *  bc_lastLinkFp    : { [pageUrl]: empreinte des liens } — déclencheur DOM
 *  bc_lastManualScanAt : anti-spam du bouton « Vérifier maintenant »
 * ------------------------------------------------------------------------- */

const STORAGE_KEYS = [
  'bc_device', 'bc_consent', 'bc_settings', 'bc_sentHashes', 'bc_lastScan',
  'bc_pending', 'bc_activity', 'bc_lastSync', 'bc_recentImports', 'bc_lastError',
  'bc_wasLoggedIn', 'bc_backoffUntil', 'bc_backoffLevel', 'bc_sessionExpiredNotifiedAt',
  'bc_lastAutoScanAt', 'bc_quotaDay', 'bc_lastLinkFp', 'bc_lastManualScanAt',
];

const DEFAULT_SETTINGS = {
  autoSend: true,
  askBeforeSend: false,
  docTypes: {
    CP: true, CG: true, ATTESTATION: true,
    AVIS_ECHEANCE: true, RELEVE_INFORMATION: true, AUTRE: true,
  },
};

async function getStored() {
  return chrome.storage.local.get(STORAGE_KEYS);
}

async function setStored(patch) {
  await chrome.storage.local.set(patch);
}

function getSettings(stored) {
  const s = stored.bc_settings || {};
  return {
    autoSend: s.autoSend !== false, // défaut : activé (mais le consentement fait foi)
    askBeforeSend: s.askBeforeSend === true,
    docTypes: { ...DEFAULT_SETTINGS.docTypes, ...(s.docTypes || {}) },
  };
}

function hasAutoConsent(stored) {
  return !!(stored.bc_consent && stored.bc_consent.granted === true);
}

/* ---------------------------------------------------------------------------
 * Utilitaires
 * ------------------------------------------------------------------------- */

function normalizeUrl(u) {
  try {
    const url = new URL(u);
    [...url.searchParams.keys()].forEach((k) => {
      if (/^(utm_|fbclid|gclid|mc_)/i.test(k)) url.searchParams.delete(k);
    });
    return url.toString();
  } catch (e) {
    return u;
  }
}

async function sha256Hex(arrayBuffer) {
  const hash = await crypto.subtle.digest('SHA-256', arrayBuffer);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function apiJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.error;
    throw err;
  }
  return data;
}

async function getSelectors(token) {
  try {
    return await apiJson(API.selectors, { headers: { Authorization: `Bearer ${token}` } });
  } catch (e) {
    // API injoignable : copie embarquée (sélecteurs v3).
    const res = await fetch(chrome.runtime.getURL('selectors-maif-v3.json'));
    return await res.json();
  }
}

/** Clé jour locale 'AAAA-MM-JJ' (le quota serveur se réinitialise à minuit Pacifique, soit 9h à Paris — la granularité jour suffit pour ce garde-fou). */
function todayKeyLocal() {
  const d = new Date();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${m}-${day}`;
}

/** Le quota automatique du jour a-t-il déjà été atteint (signalé par le serveur) ? */
function isQuotaDayToday(stored) {
  return stored.bc_quotaDay === todayKeyLocal();
}

async function setQuotaDayToday() {
  await setStored({ bc_quotaDay: todayKeyLocal() });
}

/** Purge les empreintes d'envoi plus vieilles que la durée de vie du token (90 j) — bc_sentHashes ne grandit pas indéfiniment. */
function pruneSentHashes(sentHashes) {
  const cutoff = Date.now() - SENT_HASH_MAX_AGE_MS;
  let pruned = 0;
  for (const [hash, rec] of Object.entries(sentHashes || {})) {
    const at = rec && rec.at ? new Date(rec.at).getTime() : 0;
    if (!at || at < cutoff) {
      delete sentHashes[hash];
      pruned++;
    }
  }
  return pruned;
}

/**
 * Télémétrie d'apprentissage (log-only côté serveur, aucune donnée
 * personnelle : URL réduite à son chemin avec segments numériques masqués,
 * pas de query, pas de contenu de document). Best-effort : ne bloque jamais
 * un scan et ne déclenche jamais de backoff. Couverte par le consentement
 * d'envoi automatique (même case dans la popup).
 */
async function sendTelemetry(token, payload) {
  try {
    await fetch(API.telemetry, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ insurerCode: INSURER, at: new Date().toISOString(), ...payload }),
    });
  } catch (e) {
    /* Télémétrie perdue : sans conséquence. */
  }
}

/** Chemin d'URL masqué pour la télémétrie : origine + query retirées, segments numériques → {id}. */
function telemetryPagePattern(pageUrl) {
  try {
    const u = new URL(pageUrl);
    return u.pathname.replace(/\/\d{4,}(?=\/|$)/g, '/{id}').slice(0, 200);
  } catch (e) {
    return String(pageUrl || '').slice(0, 200);
  }
}

async function logActivity(kind, text) {
  const { bc_activity } = await getStored();
  const list = Array.isArray(bc_activity) ? bc_activity : [];
  list.unshift({ at: new Date().toISOString(), kind, text });
  await setStored({ bc_activity: list.slice(0, MAX_ACTIVITY) });
}

/** Notification à l'utilisateur (badge + popup portent l'info si l'icône manque). */
async function notify(id, title, message) {
  try {
    await chrome.notifications.create(id, {
      type: 'basic',
      iconUrl: 'icons/icon48.png',
      title,
      message,
    });
  } catch (e) {
    // Icônes absentes (pilote) ou notification refusée : on ne bloque pas,
    // le badge et le journal d'activité portent l'information.
  }
}

async function setBadge(pendingCount, hasError) {
  try {
    if (hasError) {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#b91c1c' });
    } else if (pendingCount > 0) {
      await chrome.action.setBadgeText({ text: String(Math.min(pendingCount, 99)) });
      await chrome.action.setBadgeBackgroundColor({ color: '#0f766e' });
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (e) {
    /* Badge non disponible : non bloquant. */
  }
}

async function refreshBadge() {
  const { bc_pending, bc_lastError } = await getStored();
  await setBadge(Array.isArray(bc_pending) ? bc_pending.length : 0, !!bc_lastError);
}

async function setBackoff(stored) {
  const level = Math.min((stored.bc_backoffLevel || 0) + 1, BACKOFF_STEPS_MIN.length);
  const minutes = BACKOFF_STEPS_MIN[level - 1];
  await setStored({
    bc_backoffLevel: level,
    bc_backoffUntil: new Date(Date.now() + minutes * 60 * 1000).toISOString(),
  });
}

async function clearBackoff() {
  await setStored({ bc_backoffLevel: 0, bc_backoffUntil: null, bc_lastError: null });
  await refreshBadge();
}

function inBackoff(stored) {
  return !!(stored.bc_backoffUntil && new Date(stored.bc_backoffUntil).getTime() > Date.now());
}

/* ---------------------------------------------------------------------------
 * Appariement (v0.1, inchangé — le consentement n'est PAS accordé ici,
 * il l'est explicitement ensuite dans la popup).
 * ------------------------------------------------------------------------- */

async function handlePair(code, deviceName) {
  const result = await apiJson(API.pair, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName }),
  });
  await setStored({
    bc_device: {
      token: result.token,
      deviceId: result.deviceId,
      userEmail: result.userEmail,
      expiresAt: result.expiresAt,
      deviceName: deviceName || 'Extension navigateur',
    },
    bc_lastError: null,
  });
  await refreshBadge();
  return { ok: true, userEmail: result.userEmail };
}

async function handleUnpair() {
  const { bc_device } = await getStored();
  if (bc_device && bc_device.token) {
    try {
      await fetch(API.revokeMe, { method: 'DELETE', headers: { Authorization: `Bearer ${bc_device.token}` } });
    } catch (e) {
      /* Révocation best-effort : le token est effacé localement dans tous les cas. */
    }
  }
  // Dissocier = tout couper : consentement, file d'attente, mémoire des envois.
  await setStored({
    bc_device: null, bc_consent: null, bc_pending: [], bc_sentHashes: {},
    bc_lastSync: null, bc_recentImports: [], bc_lastError: null,
    bc_wasLoggedIn: false, bc_backoffUntil: null, bc_backoffLevel: 0,
    bc_lastAutoScanAt: null, bc_quotaDay: null, bc_lastLinkFp: {}, bc_lastManualScanAt: null,
  });
  await setBadge(0, false);
  return { ok: true };
}

/* ---------------------------------------------------------------------------
 * Scan manuel (v0.1, conservé comme repli) + envoi manuel
 * ------------------------------------------------------------------------- */

async function findMaifTab() {
  const tabs = await chrome.tabs.query({ url: 'https://*.maif.fr/*' });
  return tabs.find((t) => t.id !== undefined) || null;
}

async function sendToTab(tabId, msg) {
  return chrome.tabs.sendMessage(tabId, msg);
}

async function handleScan() {
  const { bc_device } = await getStored();
  if (!bc_device || !bc_device.token) {
    return { ok: false, error: 'NOT_PAIRED', message: 'Extension non associée — saisissez votre code d’appariement.' };
  }
  const tab = await findMaifTab();
  if (!tab) {
    return {
      ok: false,
      error: 'NO_MAIF_TAB',
      message: 'Ouvrez maif.fr dans un onglet et connectez-vous à votre espace personnel.',
    };
  }
  let selectors = null;
  try {
    selectors = await getSelectors(bc_device.token);
  } catch (e) {
    selectors = null;
  }
  let scan;
  try {
    scan = await sendToTab(tab.id, { type: 'BC_SCAN', selectors });
  } catch (e) {
    return {
      ok: false,
      error: 'CONTENT_SCRIPT_MISSING',
      message: 'Rechargez la page maif.fr puis réessayez (l’extension vient d’être installée).',
    };
  }
  if (!scan || !scan.ok) {
    return { ok: false, error: scan?.error || 'SCAN_FAILED', message: scan?.message || 'Analyse de la page impossible.' };
  }
  if (!scan.loggedIn) {
    return {
      ok: false,
      error: 'SESSION_EXPIRED',
      message: 'Votre session MAIF a expiré — reconnectez-vous sur maif.fr, puis relancez l’analyse.',
      tabId: tab.id,
    };
  }
  if (scan.documents.length === 0) {
    return {
      ok: false,
      error: 'NO_DOCUMENTS',
      message:
        'Aucun document détecté sur cette page — MAIF a peut-être modifié sa page. Utilisez le dépôt manuel dans BienCouvert.',
      tabId: tab.id,
      pageUrl: scan.pageUrl,
    };
  }
  return { ok: true, tabId: tab.id, documents: scan.documents, selectorVersion: scan.selectorVersion };
}

/**
 * Envoie UN lot de documents (P0 — lots ≤ MAX_BATCH_BYTES).
 * Un 413 (plafond Vercel 4,5 Mo) découpe le lot en deux et réessaie chaque
 * moitié (profondeur max 2) : un 413 signifie que la plateforme a rejeté la
 * requête avant le handler — rien n'a été importé, le découpage est sûr.
 * Retourne { imported, skipped, duplicates, quotaHit } agrégés.
 */
async function postImportBatch(token, batch, isAuto, depth) {
  const form = new FormData();
  for (const item of batch) form.append('files', item.blob, item.meta.fileName);
  form.append('insurerCode', INSURER);
  form.append(
    'metadata',
    JSON.stringify({ insurerCode: INSURER, documents: batch.map((i) => i.meta), autoSend: isAuto })
  );
  let res;
  try {
    res = await fetch(API.import, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
  } catch (e) {
    const err = new Error(e.message || 'FETCH_FAILED');
    err.status = 0;
    throw err;
  }
  const result = await res.json().catch(() => ({}));
  if (res.status === 413 && batch.length > 1 && depth < 2) {
    const mid = Math.ceil(batch.length / 2);
    const first = await postImportBatch(token, batch.slice(0, mid), isAuto, depth + 1);
    const second = await postImportBatch(token, batch.slice(mid), isAuto, depth + 1);
    return {
      imported: [...(first.imported || []), ...(second.imported || [])],
      skipped: [...(first.skipped || []), ...(second.skipped || [])],
      duplicates: (first.duplicates || 0) + (second.duplicates || 0),
      quotaHit: first.quotaHit || second.quotaHit || false,
    };
  }
  if (!res.ok) {
    const err = new Error(result.message || result.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = result.error;
    throw err;
  }
  return {
    imported: result.imported || [],
    skipped: result.skipped || [],
    duplicates: result.duplicates || 0,
    quotaHit: result.quotaHit === true,
  };
}

/**
 * Envoi de documents (manuel v0.1 ou automatique v2).
 * @param {Array} documents — [{ url, title, documentType, fileName }]
 * @param {Object} opts — { auto: bool } ; auto=true ajoute metadata.autoSend
 *   (tracé côté serveur en source `extension:mai01:auto`) et met à jour la
 *   mémoire des SHA-256 envoyés.
 */
async function handleSend(documents, opts = {}) {
  const isAuto = opts.auto === true;
  const stored = await getStored();
  const { bc_device } = stored;
  if (!bc_device || !bc_device.token) {
    return { ok: false, error: 'NOT_PAIRED', message: 'Extension non associée — saisissez votre code d’appariement.' };
  }
  if (isAuto && !hasAutoConsent(stored)) {
    return { ok: false, error: 'NO_CONSENT', message: 'Envoi automatique non autorisé — cochez le consentement dans la popup.' };
  }
  const tab = await findMaifTab();
  if (!tab) {
    return { ok: false, error: 'NO_MAIF_TAB', message: 'Ouvrez maif.fr dans un onglet et connectez-vous.' };
  }
  const sentHashes = stored.bc_sentHashes || {};
  pruneSentHashes(sentHashes);
  const toSend = []; // { blob, size, meta, head } — envoyés par lots ≤ MAX_BATCH_BYTES
  const failed = [];
  const alreadySent = [];
  for (const doc of documents) {
    try {
      const normUrl = normalizeUrl(doc.url);
      // Pré-vérification HEAD (P1) : si l'URL, la taille et l'ETag /
      // Last-Modified correspondent à un envoi précédent, le contenu est
      // le même — on ne re-télécharge pas. Si MAIF ne renvoie pas ces
      // en-têtes, on retombe sur le téléchargement + SHA-256 comme avant.
      const head = await sendToTab(tab.id, { type: 'BC_HEAD', url: doc.url }).catch(() => null);
      if (head && head.ok && head.contentLength != null) {
        const prev = Object.values(sentHashes).find(
          (r) => r && r.url === normUrl && r.size === head.contentLength &&
            ((head.etag && r.etag === head.etag) || (head.lastModified && r.lastModified === head.lastModified))
        );
        if (prev) {
          alreadySent.push({ title: doc.title, fileName: doc.fileName });
          continue;
        }
      }
      const res = await sendToTab(tab.id, { type: 'BC_FETCH_PDF', url: doc.url });
      if (!res || !res.ok) {
        failed.push({
          title: doc.title,
          reason:
            res?.error === 'NOT_A_PDF'
              ? 'Le lien ne donne pas directement un PDF (document à générer sur maif.fr) — déposez-le manuellement.'
              : 'Téléchargement impossible depuis maif.fr.',
        });
        continue;
      }
      const buf = res.buffer;
      // Déduplication locale exacte : SHA-256 du contenu, pas seulement l'URL
      // (une attestation régénérée peut garder la même URL avec un contenu neuf).
      let hash = null;
      try {
        hash = await sha256Hex(buf);
      } catch (e) {
        hash = null; // hachage impossible : on envoie quand même, le serveur déduplique.
      }
      if (hash && sentHashes[hash]) {
        alreadySent.push({ title: doc.title, fileName: doc.fileName });
        continue;
      }
      const blob = new Blob([buf], { type: 'application/pdf' });
      const fileName = doc.fileName || 'document.pdf';
      toSend.push({
        blob,
        size: buf.byteLength,
        meta: {
          fileName,
          title: doc.title,
          documentType: doc.documentType,
          contractNumber: doc.contractNumber,
          sha256: hash,
          url: normUrl,
        },
        head: head && head.ok
          ? { size: head.contentLength, etag: head.etag || null, lastModified: head.lastModified || null, url: normUrl }
          : null,
      });
    } catch (e) {
      failed.push({ title: doc.title, reason: 'Téléchargement impossible depuis maif.fr.' });
    }
  }
  if (toSend.length === 0) {
    return {
      ok: true, // rien à envoyer n'est pas une erreur (tout était déjà envoyé)
      imported: [],
      skipped: [
        ...alreadySent.map((d) => ({ fileName: d.title, reason: 'Déjà envoyé par l’extension.' })),
        ...failed.map((f) => ({ fileName: f.title, reason: f.reason })),
      ],
      duplicates: alreadySent.length,
      nothingNew: true,
    };
  }
  // Envoi par lots (P0) : Vercel Hobby plafonne le corps de requête à 4,5 Mo
  // (413 FUNCTION_PAYLOAD_TOO_LARGE, rejeté par la plateforme avant même
  // d'atteindre le handler). Un seul FormData de 10 × 4 Mo échouait donc
  // systématiquement ; on découpe en lots ≤ 4 Mo et on agrège les résultats.
  const batches = [];
  {
    let current = [];
    let currentBytes = 0;
    for (const item of toSend) {
      if (current.length > 0 && currentBytes + item.size > MAX_BATCH_BYTES) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(item);
      currentBytes += item.size;
    }
    if (current.length > 0) batches.push(current);
  }
  const importedAll = [];
  const skippedAll = [];
  let duplicatesCount = 0;
  let quotaHit = false;
  try {
    for (const batch of batches) {
      const batchResult = await postImportBatch(bc_device.token, batch, isAuto, 0);
      importedAll.push(...(batchResult.imported || []));
      skippedAll.push(...(batchResult.skipped || []));
      duplicatesCount += batchResult.duplicates || 0;
      if (batchResult.quotaHit) quotaHit = true;
    }
  } catch (e) {
    if (e.status === 401 || e.code === 'INVALID_DEVICE_TOKEN' || e.code === 'MISSING_DEVICE_TOKEN') {
      await setStored({ bc_device: null, bc_consent: null, bc_pending: [] });
      await setBadge(0, true);
      return {
        ok: false,
        error: 'NEEDS_PAIRING',
        message: 'Association expirée ou révoquée — générez un nouveau code dans BienCouvert.',
      };
    }
    if (e.code === 'CONNECTORS_DISABLED') {
      return {
        ok: false,
        error: 'CONNECTORS_DISABLED',
        message: 'La fonction est désactivée côté BienCouvert (validation juridique en cours).',
      };
    }
    if (isAuto) await setBackoff(stored);
    return { ok: false, error: 'UPLOAD_FAILED', message: `Envoi impossible (${e.message}). Réessayez.`, failed };
  }
  // Succès : on mémorise les SHA-256 envoyés (déduplication locale future),
  // avec l'URL + taille + ETag pour la pré-vérification HEAD du prochain tour.
  // Seuls les fichiers confirmés par le serveur (importés, déjà présents, ou
  // doublons exacts) sont mémorisés : un fichier refusé par le quota du jour
  // n'est PAS mémorisé, sinon il ne serait jamais réessayé demain.
  const importedNames = new Set(importedAll.map((d) => d.fileName));
  const doublonNames = new Set(
    skippedAll.filter((s) => (s.reason || '').startsWith('Doublon')).map((s) => s.fileName)
  );
  const updatedHashes = { ...sentHashes };
  for (const item of toSend) {
    if (!item.meta.sha256) continue;
    if (!importedNames.has(item.meta.fileName) && !doublonNames.has(item.meta.fileName)) continue;
    updatedHashes[item.meta.sha256] = {
      fileName: item.meta.fileName,
      at: new Date().toISOString(),
      url: item.meta.url,
      size: item.size,
      etag: item.head?.etag || null,
      lastModified: item.head?.lastModified || null,
    };
  }
  await setStored({
    bc_sentHashes: updatedHashes,
    bc_lastSync: new Date().toISOString(),
    bc_recentImports: importedAll.map((d) => ({
      fileName: d.fileName,
      userCgId: d.userCgId,
      at: new Date().toISOString(),
    })),
    bc_lastError: null,
  });
  await clearBackoff();
  if (quotaHit) {
    await setQuotaDayToday();
    await logActivity('warn', 'Quota automatique du jour atteint — les nouveaux documents seront repris demain à 9h.');
  }
  const summary = {
    ok: true,
    imported: importedAll,
    skipped: [...skippedAll, ...failed.map((f) => ({ fileName: f.title, reason: f.reason }))],
    duplicates: duplicatesCount + alreadySent.length,
    quotaHit,
  };
  return summary;
}

/* ---------------------------------------------------------------------------
 * Envoi automatique (v2)
 * ------------------------------------------------------------------------- */

let autoScanRunning = false; // verrou en mémoire (le worker peut redémarrer)

async function maybeAutoScan(tabId, pageUrl, trigger, extra) {
  if (autoScanRunning) return { ok: false, error: 'SCAN_IN_PROGRESS' };
  const stored = await getStored();
  const settings = getSettings(stored);
  if (!stored.bc_device || !stored.bc_device.token) return { ok: false, error: 'NOT_PAIRED' };
  if (!hasAutoConsent(stored)) return { ok: false, error: 'NO_CONSENT' };
  if (!settings.autoSend) return { ok: false, error: 'AUTO_DISABLED' };
  if (inBackoff(stored)) return { ok: false, error: 'BACKOFF' };
  // Garde-fou quota (P1) : le serveur a déjà signalé le quota du jour —
  // on ne re-télécharge ni ne ré-envoie rien jusqu'à demain 9h.
  if (trigger !== 'manual' && isQuotaDayToday(stored)) return { ok: false, error: 'QUOTA_DAY' };
  // Throttle : 1 scan automatique par page et par heure (sauf déclenchement manuel).
  // Contourné par les déclencheurs événementiels ('domchange' : le content
  // script a vu les liens changer ; 'download' : l'utilisateur vient de
  // télécharger un PDF) — c'est eux qui donnent la latence réelle, pas l'alarme.
  const normPage = normalizeUrl(pageUrl);
  const lastScan = stored.bc_lastScan || {};
  const lastAt = lastScan[normPage] ? new Date(lastScan[normPage]).getTime() : 0;
  const bypassCooldown = trigger === 'domchange' || trigger === 'download';
  if (trigger !== 'manual' && !bypassCooldown && Date.now() - lastAt < PAGE_SCAN_COOLDOWN_MS) {
    return { ok: false, error: 'COOLDOWN' };
  }

  autoScanRunning = true;
  try {
    await setStored({
      bc_lastScan: { ...lastScan, [normPage]: new Date().toISOString() },
      bc_lastAutoScanAt: new Date().toISOString(),
    });
    let selectors = null;
    try {
      selectors = await getSelectors(stored.bc_device.token);
    } catch (e) {
      selectors = null;
    }
    let scan;
    try {
      scan = await sendToTab(tabId, { type: 'BC_SCAN', selectors });
    } catch (e) {
      return { ok: false, error: 'CONTENT_SCRIPT_MISSING' };
    }
    if (!scan || !scan.ok) return { ok: false, error: scan?.error || 'SCAN_FAILED' };

    // Mémorise l'empreinte des liens (déclencheur DOM) et envoie la
    // télémétrie d'apprentissage quand le scan est informatif : page sans
    // document, ou page de type inconnu ('other').
    if (scan.linkFp) {
      const fpMap = stored.bc_lastLinkFp || {};
      await setStored({ bc_lastLinkFp: { ...fpMap, [normPage]: scan.linkFp } });
    }
    const noDocs = !scan.documents || scan.documents.length === 0;
    if (noDocs || scan.pageKind === 'other') {
      await sendTelemetry(stored.bc_device.token, {
        pageKind: scan.pageKind || 'other',
        pageUrlPattern: telemetryPagePattern(scan.pageUrl || pageUrl),
        linkSample: scan.linkSample || null,
        selectorVersion: scan.selectorVersion || null,
        foundCount: scan.documents ? scan.documents.length : 0,
      });
    }

    // Session expirée : une seule notification par jour, pas de boucle.
    if (!scan.loggedIn) {
      if (stored.bc_wasLoggedIn) {
        const lastNotified = stored.bc_sessionExpiredNotifiedAt
          ? new Date(stored.bc_sessionExpiredNotifiedAt).getTime()
          : 0;
        if (Date.now() - lastNotified > SESSION_EXPIRED_NOTIFY_COOLDOWN_MS) {
          await notify(
            'bc-session-expired',
            'BienCouvert — session MAIF expirée',
            'Reconnectez-vous sur maif.fr pour que l’envoi automatique reprenne.'
          );
          await setStored({ bc_sessionExpiredNotifiedAt: new Date().toISOString() });
        }
        await logActivity('warn', 'Session MAIF expirée — envoi automatique en pause.');
      }
      await setStored({ bc_wasLoggedIn: false });
      return { ok: false, error: 'SESSION_EXPIRED' };
    }
    await setStored({ bc_wasLoggedIn: true });

    const docs = scan.documents || [];
    if (docs.length === 0 && !(extra && extra.url)) {
      return { ok: true, found: 0 };
    }

    // Filtre par type de document choisi par l'utilisateur (défaut : tout).
    const fresh = docs.filter((d) => settings.docTypes[d.documentType] !== false);
    // Déclencheur téléchargement : le fichier téléchargé n'est pas forcément
    // lié sur la page courante — on l'ajoute comme document synthétique
    // (le serveur le re-classifie depuis son contenu, le type 'AUTRE' n'est
    // qu'une indication).
    if (extra && extra.url) {
      const extraNorm = normalizeUrl(extra.url);
      if (!fresh.some((d) => normalizeUrl(d.url) === extraNorm)) {
        fresh.push({
          url: extra.url,
          title: extra.title || extra.fileName || 'Document téléchargé',
          documentType: 'AUTRE',
          fileName: extra.fileName || null,
          contractNumber: null,
        });
      }
    }
    if (fresh.length === 0) return { ok: true, found: 0, filtered: docs.length };

    // Mode « demander avant d'envoyer » : mise en file d'attente + badge.
    if (settings.askBeforeSend) {
      const pending = Array.isArray(stored.bc_pending) ? stored.bc_pending : [];
      const knownUrls = new Set(pending.map((p) => normalizeUrl(p.url)));
      let added = 0;
      for (const d of fresh) {
        const u = normalizeUrl(d.url);
        if (knownUrls.has(u)) continue;
        if (pending.length >= MAX_PENDING) break;
        pending.push({
          url: d.url, title: d.title, documentType: d.documentType,
          fileName: d.fileName || null, pageUrl: normPage, foundAt: new Date().toISOString(),
        });
        knownUrls.add(u);
        added++;
      }
      if (added > 0) {
        await setStored({ bc_pending: pending });
        await setBadge(pending.length, false);
        await notify(
          'bc-pending-review',
          'BienCouvert — nouveaux documents MAIF',
          `${added} nouveau(x) document(s) à vérifier avant envoi — ouvrez la popup de l’extension.`
        );
        await logActivity('info', `${added} document(s) en attente de validation avant envoi.`);
      }
      return { ok: true, found: fresh.length, pending: added };
    }

    // Envoi automatique direct.
    const summary = await handleSend(fresh, { auto: true });
    if (!summary.ok) {
      if (summary.error === 'UPLOAD_FAILED') {
        await setStored({ bc_lastError: summary.message });
        await setBadge(0, true);
        await logActivity('error', `Échec de l’envoi automatique : ${summary.message}`);
      }
      return summary;
    }
    const importedCount = (summary.imported || []).length;
    if (importedCount > 0) {
      await notify(
        'bc-auto-import',
        'BienCouvert — documents MAIF importés',
        `${importedCount} document(s) envoyé(s) vers BienCouvert` +
          (summary.duplicates > 0 ? `, ${summary.duplicates} déjà présent(s).` : '.')
      );
      await logActivity('ok', `${importedCount} document(s) envoyé(s) automatiquement depuis maif.fr.`);
    } else if (!summary.nothingNew) {
      await logActivity('info', 'Vérification automatique : aucun nouveau document à envoyer.');
    }
    await refreshBadge();
    return { ok: true, found: fresh.length, imported: importedCount, duplicates: summary.duplicates };
  } finally {
    autoScanRunning = false;
  }
}

async function autoScanAllMaifTabs(trigger) {
  const tabs = await chrome.tabs.query({ url: 'https://*.maif.fr/*' });
  const results = [];
  for (const tab of tabs) {
    if (tab.id === undefined || !tab.url) continue;
    // eslint-disable-next-line no-await-in-loop
    results.push(await maybeAutoScan(tab.id, tab.url, trigger));
  }
  return results;
}

/** Approuve (envoie) une sélection de documents en attente. */
async function handleApprovePending(urls) {
  const stored = await getStored();
  const pending = Array.isArray(stored.bc_pending) ? stored.bc_pending : [];
  const wanted = new Set((urls || []).map((u) => normalizeUrl(u)));
  const toSend = pending.filter((p) => wanted.has(normalizeUrl(p.url)));
  if (toSend.length === 0) return { ok: false, error: 'NOTHING_SELECTED' };
  const summary = await handleSend(toSend, { auto: false });
  if (summary.ok) {
    const remaining = pending.filter((p) => !wanted.has(normalizeUrl(p.url)));
    await setStored({ bc_pending: remaining });
    await setBadge(remaining.length, false);
    await logActivity('ok', `${(summary.imported || []).length} document(s) envoyé(s) après validation.`);
  }
  return summary;
}

async function handleDismissPending(urls) {
  const stored = await getStored();
  const pending = Array.isArray(stored.bc_pending) ? stored.bc_pending : [];
  const unwanted = new Set((urls || []).map((u) => normalizeUrl(u)));
  const remaining = pending.filter((p) => !unwanted.has(normalizeUrl(p.url)));
  await setStored({ bc_pending: remaining });
  await setBadge(remaining.length, false);
  return { ok: true, remaining: remaining.length };
}

/* ---------------------------------------------------------------------------
 * État (popup) — v2 : consentement, réglages, file d'attente, activité.
 * ------------------------------------------------------------------------- */

async function handleState() {
  const data = await getStored();
  const settings = getSettings(data);
  return {
    paired: !!(data.bc_device && data.bc_device.token),
    device: data.bc_device
      ? {
          deviceName: data.bc_device.deviceName,
          userEmail: data.bc_device.userEmail,
          expiresAt: data.bc_device.expiresAt,
        }
      : null,
    consent: data.bc_consent || { granted: false, grantedAt: null, scope: INSURER },
    settings,
    pending: Array.isArray(data.bc_pending) ? data.bc_pending : [],
    activity: Array.isArray(data.bc_activity) ? data.bc_activity : [],
    lastSync: data.bc_lastSync || null,
    recentImports: data.bc_recentImports || [],
    lastError: data.bc_lastError || null,
    backoffUntil: data.bc_backoffUntil || null,
    quotaDay: data.bc_quotaDay || null,
    lastAutoScanAt: data.bc_lastAutoScanAt || null,
  };
}

/* ---------------------------------------------------------------------------
 * Déclencheurs automatiques
 * ------------------------------------------------------------------------- */

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create('BC_PERIODIC_SCAN', { periodInMinutes: AUTO_SCAN_INTERVAL_MIN });
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('BC_PERIODIC_SCAN', { periodInMinutes: AUTO_SCAN_INTERVAL_MIN });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'BC_PERIODIC_SCAN') return;
  autoScanAllMaifTabs('alarm').catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (!tab.url || !/^https:\/\/([^/]+\.)?maif\.fr\//.test(tab.url)) return;
  maybeAutoScan(tabId, tab.url, 'navigation').catch(() => {});
});

/**
 * Déclencheur téléchargement (P1 — permission « downloads »).
 * Quand l'utilisateur télécharge un PDF depuis maif.fr (clic « Télécharger »
 * dans son espace), c'est la preuve qu'un document existe : on lance un
 * scan immédiat (contourne le cooldown) en ajoutant le fichier téléchargé
 * comme document synthétique (le serveur le re-classifie). Gardé défensif :
 * si la permission manque (manifest non mis à jour), le worker démarre
 * quand même.
 */
if (chrome.downloads && chrome.downloads.onCreated) {
  chrome.downloads.onCreated.addListener((item) => {
    const url = item.url || '';
    if (!/^https:\/\/([^/]+\.)?maif\.fr\//i.test(url)) return;
    if (!/\.pdf(\?|#|$)/i.test(url) && !/telecharger|download/i.test(url)) return;
    findMaifTab()
      .then((tab) => {
        if (!tab || tab.id === undefined || !tab.url) return;
        return maybeAutoScan(tab.id, tab.url, 'download', {
          url,
          title: item.filename ? item.filename.split(/[\\/]/).pop() : null,
          fileName: item.filename ? item.filename.split(/[\\/]/).pop() : null,
        });
      })
      .catch(() => {});
  });
}

/* ---------------------------------------------------------------------------
 * Messages (popup + content script)
 * ------------------------------------------------------------------------- */

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'BC_GET_STATE') sendResponse(await handleState());
      else if (msg.type === 'BC_PAIR') sendResponse(await handlePair(msg.code, msg.deviceName));
      else if (msg.type === 'BC_UNPAIR') sendResponse(await handleUnpair());
      else if (msg.type === 'BC_SCAN') sendResponse(await handleScan());
      else if (msg.type === 'BC_SEND') sendResponse(await handleSend(msg.documents || [], { auto: false }));
      else if (msg.type === 'BC_AUTO_SCAN') {
        // Anti-spam du bouton « Vérifier maintenant » (30 s entre deux clics).
        const s = await getStored();
        const lastManual = s.bc_lastManualScanAt ? new Date(s.bc_lastManualScanAt).getTime() : 0;
        if (Date.now() - lastManual < MAX_MANUAL_SCAN_INTERVAL_MS) {
          sendResponse({ ok: false, error: 'THROTTLED', message: 'Vérification déjà lancée il y a moins de 30 s — patientez.' });
        } else {
          await setStored({ bc_lastManualScanAt: new Date().toISOString() });
          const results = await autoScanAllMaifTabs('manual');
          sendResponse({ ok: true, results });
        }
      } else if (msg.type === 'BC_DOM_CHANGED') {
        // Le content script a vu les liens changer (MutationObserver) : on
        // ne relance un scan que si l'empreinte a vraiment changé, pour ne
        // pas scanner à chaque rendu de la page. On scanne l'onglet
        // émetteur (sender.tab) quand il est connu, sinon le premier
        // onglet MAIF.
        const s = await getStored();
        const fpMap = s.bc_lastLinkFp || {};
        const normPage = normalizeUrl(msg.pageUrl || '');
        if (msg.linkFp && fpMap[normPage] === msg.linkFp) {
          sendResponse({ ok: true, ignored: true });
        } else {
          await setStored({ bc_lastLinkFp: { ...fpMap, [normPage]: msg.linkFp || null } });
          const senderTab = _sender && _sender.tab;
          const tab = senderTab && senderTab.id !== undefined && senderTab.url
            ? senderTab
            : await findMaifTab();
          if (tab && tab.id !== undefined && tab.url) {
            await maybeAutoScan(tab.id, tab.url, 'domchange');
          }
          sendResponse({ ok: true });
        }
      } else if (msg.type === 'BC_SET_CONSENT') {
        const granted = msg.granted === true;
        await setStored({
          bc_consent: granted
            ? { granted: true, grantedAt: new Date().toISOString(), scope: INSURER }
            : { granted: false, grantedAt: null, scope: INSURER },
        });
        if (!granted) await setStored({ bc_pending: [] });
        await refreshBadge();
        await logActivity('info', granted
          ? 'Consentement accordé : envoi automatique des documents MAIF activé.'
          : 'Consentement retiré : envoi automatique coupé.');
        sendResponse({ ok: true, granted });
      } else if (msg.type === 'BC_SET_SETTINGS') {
        const current = getSettings(await getStored());
        const next = {
          autoSend: msg.settings?.autoSend !== undefined ? !!msg.settings.autoSend : current.autoSend,
          askBeforeSend: msg.settings?.askBeforeSend !== undefined ? !!msg.settings.askBeforeSend : current.askBeforeSend,
          docTypes: { ...current.docTypes, ...(msg.settings?.docTypes || {}) },
        };
        await setStored({ bc_settings: next });
        sendResponse({ ok: true, settings: next });
      } else if (msg.type === 'BC_APPROVE_PENDING') sendResponse(await handleApprovePending(msg.urls || []));
      else if (msg.type === 'BC_DISMISS_PENDING') sendResponse(await handleDismissPending(msg.urls || []));
      else sendResponse({ ok: false, error: 'UNKNOWN_MESSAGE' });
    } catch (e) {
      sendResponse({ ok: false, error: e.code || 'ERROR', message: e.message || 'Erreur inattendue.' });
    }
  })();
  return true; // réponse asynchrone
});
