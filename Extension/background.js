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
 * ============================================================================= */

const API_BASE = 'https://api.biencouvert.fr';
const INSURER = 'MAI01';
const API = {
  pair: `${API_BASE}/api/connectors/extension/pair`,
  import: `${API_BASE}/api/connectors/extension/import`,
  selectors: `${API_BASE}/api/connectors/extension/selectors?insurer=${INSURER}`,
  revokeMe: `${API_BASE}/api/connectors/extension/devices/me`,
};

const AUTO_SCAN_INTERVAL_MIN = 5; // alarme périodique
const PAGE_SCAN_COOLDOWN_MS = 60 * 60 * 1000; // 1 scan auto par page et par heure
const SESSION_EXPIRED_NOTIFY_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 1 notif / jour
const BACKOFF_STEPS_MIN = [5, 15, 30, 60]; // backoff exponentiel, plafonné à 60 min
const MAX_ACTIVITY = 20;
const MAX_PENDING = 50;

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
 * ------------------------------------------------------------------------- */

const STORAGE_KEYS = [
  'bc_device', 'bc_consent', 'bc_settings', 'bc_sentHashes', 'bc_lastScan',
  'bc_pending', 'bc_activity', 'bc_lastSync', 'bc_recentImports', 'bc_lastError',
  'bc_wasLoggedIn', 'bc_backoffUntil', 'bc_backoffLevel', 'bc_sessionExpiredNotifiedAt',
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
    // API injoignable : copie embarquée (sélecteurs v2).
    const res = await fetch(chrome.runtime.getURL('selectors-maif-v3.json'));
    return await res.json();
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
  const form = new FormData();
  const metaDocs = [];
  const failed = [];
  const alreadySent = [];
  for (const doc of documents) {
    try {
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
      form.append('files', blob, fileName);
      metaDocs.push({
        fileName,
        title: doc.title,
        documentType: doc.documentType,
        contractNumber: doc.contractNumber,
        sha256: hash,
      });
    } catch (e) {
      failed.push({ title: doc.title, reason: 'Téléchargement impossible depuis maif.fr.' });
    }
  }
  if (metaDocs.length === 0) {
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
  form.append('insurerCode', INSURER);
  form.append(
    'metadata',
    JSON.stringify({ insurerCode: INSURER, documents: metaDocs, autoSend: isAuto })
  );
  let result;
  try {
    const res = await fetch(API.import, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bc_device.token}` },
      body: form,
    });
    result = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(result.message || result.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = result.error;
      throw err;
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
  // Succès : on mémorise les SHA-256 envoyés (déduplication locale future).
  const updatedHashes = { ...sentHashes };
  for (const d of metaDocs) {
    if (d.sha256) updatedHashes[d.sha256] = { fileName: d.fileName, at: new Date().toISOString() };
  }
  await setStored({
    bc_sentHashes: updatedHashes,
    bc_lastSync: new Date().toISOString(),
    bc_recentImports: (result.imported || []).map((d) => ({
      fileName: d.fileName,
      userCgId: d.userCgId,
      at: new Date().toISOString(),
    })),
    bc_lastError: null,
  });
  await clearBackoff();
  const summary = {
    ok: true,
    imported: result.imported || [],
    skipped: [...(result.skipped || []), ...failed.map((f) => ({ fileName: f.title, reason: f.reason }))],
    duplicates: (result.duplicates || 0) + alreadySent.length,
  };
  return summary;
}

/* ---------------------------------------------------------------------------
 * Envoi automatique (v2)
 * ------------------------------------------------------------------------- */

let autoScanRunning = false; // verrou en mémoire (le worker peut redémarrer)

async function maybeAutoScan(tabId, pageUrl, trigger) {
  if (autoScanRunning) return { ok: false, error: 'SCAN_IN_PROGRESS' };
  const stored = await getStored();
  const settings = getSettings(stored);
  if (!stored.bc_device || !stored.bc_device.token) return { ok: false, error: 'NOT_PAIRED' };
  if (!hasAutoConsent(stored)) return { ok: false, error: 'NO_CONSENT' };
  if (!settings.autoSend) return { ok: false, error: 'AUTO_DISABLED' };
  if (inBackoff(stored)) return { ok: false, error: 'BACKOFF' };
  // Throttle : 1 scan automatique par page et par heure (sauf déclenchement manuel).
  const normPage = normalizeUrl(pageUrl);
  const lastScan = stored.bc_lastScan || {};
  const lastAt = lastScan[normPage] ? new Date(lastScan[normPage]).getTime() : 0;
  if (trigger !== 'manual' && Date.now() - lastAt < PAGE_SCAN_COOLDOWN_MS) {
    return { ok: false, error: 'COOLDOWN' };
  }

  autoScanRunning = true;
  try {
    await setStored({ bc_lastScan: { ...lastScan, [normPage]: new Date().toISOString() } });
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

    if (!scan.documents || scan.documents.length === 0) {
      return { ok: true, found: 0 };
    }

    // Filtre par type de document choisi par l'utilisateur (défaut : tout).
    const fresh = scan.documents.filter((d) => settings.docTypes[d.documentType] !== false);
    if (fresh.length === 0) return { ok: true, found: 0, filtered: scan.documents.length };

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
        const results = await autoScanAllMaifTabs('manual');
        sendResponse({ ok: true, results });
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
