// =============================================================================
// Orchestration du POC navigateur intégré (pilote MAIF).
// -----------------------------------------------------------------------------
// Machine à états côté front (le navigateur natif est piloté par le plugin,
// l'envoi vers le serveur passe par les appels HTTP classiques de l'appli
// — cookie httpOnly + CSRF — comme le parcours de partage) :
//
//   consentement → ouverture → attente de connexion → collecte (téléchargement
//   natif) → inventaire serveur → envoi des seuls documents nouveaux ou
//   modifiés → rapport de synchronisation.
//
// Le consentement est exigé côté serveur (case cochée OU consentement
// permanent users.auto_import_consent, migration 027) : le front ne fait
// que le transmettre, il ne peut pas le contourner.
// =============================================================================

import { API_URL } from './apiUrl';
import { fetchCsrfToken } from './authService';
import { InAppBrowser, isInAppBrowserAvailable } from './inAppBrowser';
import type { CollectionProgress, InAppDocument, InAppPageState } from './inAppBrowser';
import { INAPP_SCAN_JS } from './inAppScanJs';
import type { ImportResult } from './connectorService';

export type InAppSyncPhase =
  | 'consent'
  | 'opening'
  | 'waiting-login'
  | 'collecting'
  | 'inventory'
  | 'uploading'
  | 'report'
  | 'cancelled'
  | 'error';

export interface InAppSyncEvent {
  phase: InAppSyncPhase;
  message: string;
  state?: InAppPageState;
  progress?: CollectionProgress;
  collected?: number;
  total?: number;
}

export interface InventoryEntry {
  url: string;
  urlHash: string;
  fileName: string | null;
  documentType: string;
  title: string;
  contractNumber: string | null;
  status: 'new' | 'known' | 'updated';
  versionNo: number;
}

export interface InventoryResult {
  insurerCode: string;
  entries: InventoryEntry[];
  counts: { new: number; known: number; updated: number };
}

export interface InAppSyncReport {
  insurerCode: string;
  insurerName: string;
  downloaded: number;
  uploaded: number;
  alreadyKnown: number;
  updated: number;
  failed: { url: string; fileName: string; reason: string }[];
  missing: string[];
  contractsFound: number;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function base64ToFile(base64: string, fileName: string): File {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new File([bytes], fileName, { type: 'application/pdf' });
}

/**
 * Enregistre l'inventaire des documents vus dans l'espace assureur.
 * Le serveur déduplique par URL (hash) et versionne (SHA-256) : il rend
 * pour chaque document son statut — new (à envoyer), known (déjà là,
 * on ne renvoie pas), updated (nouvelle version, à envoyer).
 */
export async function sendInventory(
  insurerCode: string,
  documents: InAppDocument[]
): Promise<InventoryResult> {
  const csrfToken = await fetchCsrfToken();
  const res = await fetch(`${API_URL}/api/connectors/inapp/inventory`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
    },
    body: JSON.stringify({ insurerCode, documents }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: any = new Error(data.message || data.error || 'Erreur serveur');
    err.code = data.error;
    err.status = res.status;
    throw err;
  }
  return data as InventoryResult;
}

/** Envoie les PDF collectés vers le pipeline d'ingestion (route inapp). */
export async function importInAppFiles(files: File[], consent: boolean): Promise<ImportResult> {
  const csrfToken = await fetchCsrfToken();
  const formData = new FormData();
  formData.append('consent', consent ? 'true' : 'false');
  formData.append('insurerCode', 'MAI01');
  for (const file of files) formData.append('files', file);
  const res = await fetch(`${API_URL}/api/connectors/inapp/import`, {
    method: 'POST',
    credentials: 'include',
    headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : {},
    body: formData,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: any = new Error(data.message || data.error || 'Erreur serveur');
    err.code = data.error;
    err.status = res.status;
    throw err;
  }
  return data as ImportResult;
}

export interface RunCollectionOptions {
  insurerCode: string;
  insurerName: string;
  loginUrl: string;
  /** Consentement explicite coché sur l'écran (ou permanent déjà actif). */
  consent: boolean;
  onEvent: (event: InAppSyncEvent) => void;
}

/**
 * Parcours complet du POC. Ne fait rien sur le web (le plugin n'y existe
 * pas) : l'appelant doit vérifier isInAppBrowserAvailable() avant.
 *
 * L'ouverture du navigateur rend une promesse qui ne se résout qu'à la
 * fermeture : le polling de l'état tourne en parallèle. Si l'utilisateur
 * ferme le navigateur avant de se connecter, le parcours s'arrête
 * proprement (phase 'cancelled').
 */
export async function runInAppCollection(options: RunCollectionOptions): Promise<InAppSyncReport> {
  const { insurerCode, insurerName, loginUrl, consent, onEvent } = options;
  if (!isInAppBrowserAvailable()) {
    throw new Error('Le navigateur intégré n’est disponible que dans l’appli Android.');
  }
  if (!consent) {
    throw new Error('Cochez « J’autorise » pour lancer la collecte.');
  }

  const emit = (phase: InAppSyncPhase, message: string, extra?: Partial<InAppSyncEvent>) =>
    onEvent({ phase, message, ...extra });

  let browserClosed = false;
  let browserCloseError: unknown = null;
  const openPromise = InAppBrowser.open({
    url: loginUrl,
    insurerCode,
    insurerName,
    scanJs: INAPP_SCAN_JS,
  });
  openPromise.then(
    () => { browserClosed = true; },
    (err) => { browserClosed = true; browserCloseError = err; }
  );
  emit('opening', `Ouverture de votre espace ${insurerName}…`);

  // --- 1. Attente de la connexion (l'utilisateur se connecte lui-même) ---
  emit('waiting-login', 'Connectez-vous chez ' + insurerName + ' — BienCouvert ne voit pas vos identifiants.');
  let lastState: InAppPageState | undefined;
  const loginDeadline = Date.now() + 15 * 60 * 1000; // 15 min max pour se connecter
  while (!browserClosed) {
    if (Date.now() > loginDeadline) {
      await InAppBrowser.close().catch(() => {});
      throw new Error('Temps écoulé — la connexion n’a pas abouti. Réessaie quand tu veux.');
    }
    try {
      const { state } = await InAppBrowser.getState();
      lastState = state;
      emit('waiting-login', state.loginPage
        ? 'Connectez-vous chez ' + insurerName + ' — BienCouvert ne voit pas vos identifiants.'
        : 'Vérification de la session…', { state });
      if (state.blocked) {
        await InAppBrowser.close().catch(() => {});
        throw new Error(
          'MAIF refuse ce navigateur intégré (' + (state.blockedReason || 'navigateur non pris en charge') + '). ' +
          'Utilise le partage depuis l’appli MAIF à la place — le parcours manuel reste disponible.'
        );
      }
      if (state.loggedIn) break;
    } catch (e: any) {
      if (e && /refuse ce navigateur/.test(String(e.message || ''))) throw e;
      // getState peut échouer brièvement pendant l'ouverture : on réessaie.
    }
    await sleep(2000);
  }
  if (browserClosed) {
    if (browserCloseError) throw browserCloseError;
    emit('cancelled', 'Navigateur fermé avant la connexion.');
    return emptyReport(insurerCode, insurerName, true);
  }

  // --- 2. Collecte : téléchargement natif des PDF visibles ---------------
  emit('collecting', 'Connexion détectée — récupération de tes documents…', { state: lastState });
  const progressListener = await InAppBrowser.addListener('collectionProgress', (progress) => {
    emit('collecting', `Document ${progress.done} / ${progress.total} — ${progress.fileName}`, {
      progress,
      collected: progress.done,
      total: progress.total,
    });
  });
  let summary;
  try {
    summary = await InAppBrowser.startCollection();
  } finally {
    progressListener.remove().catch(() => {});
  }
  if (summary.downloaded.length === 0) {
    await InAppBrowser.close().catch(() => {});
    emit('report', 'Aucun document récupéré.');
    return {
      ...emptyReport(insurerCode, insurerName, false),
      failed: summary.failed,
      missing: ['Aucun PDF trouvé sur les pages visitées — vérifie que tes documents sont bien dans « Mes documents ».'],
    };
  }

  // --- 3. Inventaire serveur : on n'envoie que le nouveau / modifié -------
  emit('inventory', 'Vérification des documents déjà connus…', {
    collected: summary.downloaded.length,
    total: summary.downloaded.length,
  });
  const inventory = await sendInventory(
    insurerCode,
    summary.downloaded.map((f) => ({
      title: f.title,
      url: f.sourceUrl,
      documentType: f.documentType,
      contractNumber: null,
      fileName: f.fileName,
    }))
  );
  const toUpload = new Map<string, (typeof summary.downloaded)[number]>();
  for (const entry of inventory.entries) {
    if (entry.status === 'new' || entry.status === 'updated') {
      const file = summary.downloaded.find((f) => f.sourceUrl === entry.url);
      if (file) toUpload.set(file.id, file);
    }
  }
  const alreadyKnown = inventory.counts.known;
  const updated = inventory.counts.updated;

  // --- 4. Envoi des nouveaux / modifiés vers l'ingestion ------------------
  let importResult: ImportResult | null = null;
  if (toUpload.size > 0) {
    emit('uploading', `Envoi de ${toUpload.size} document(s)…`, {
      collected: toUpload.size,
      total: toUpload.size,
    });
    const files: File[] = [];
    for (const file of toUpload.values()) {
      const data = await InAppBrowser.readCollectedFile({ id: file.id });
      files.push(base64ToFile(data.base64, file.fileName));
    }
    importResult = await importInAppFiles(files, consent);
    await InAppBrowser.clearCollectedFiles({ ids: [...toUpload.keys()] }).catch(() => {});
  } else {
    emit('uploading', 'Tout est déjà connu — rien à envoyer.');
  }

  await InAppBrowser.close().catch(() => {});
  const report: InAppSyncReport = {
    insurerCode,
    insurerName,
    downloaded: summary.downloaded.length,
    uploaded: importResult ? importResult.imported.length : 0,
    alreadyKnown,
    updated,
    failed: summary.failed,
    missing: [],
    contractsFound: importResult
      ? importResult.imported.filter((d) => d.policyCreated).length
      : 0,
  };
  emit('report', 'Synchronisation terminée.');
  return report;
}

function emptyReport(insurerCode: string, insurerName: string, cancelled: boolean): InAppSyncReport {
  return {
    insurerCode,
    insurerName,
    downloaded: 0,
    uploaded: 0,
    alreadyKnown: 0,
    updated: 0,
    failed: [],
    missing: cancelled ? [] : ['Synchronisation interrompue.'],
    contractsFound: 0,
  };
}
