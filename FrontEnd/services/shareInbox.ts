// =============================================================================
// Boîte de réception des documents partagés (PWA)
// -----------------------------------------------------------------------------
// IndexedDB partagée avec le service worker (public/sw.js) : mêmes constantes
// DB_NAME / STORE_NAME / keyPath 'id' — à garder synchronisées.
//
// Le service worker y dépose les PDF reçus via le partage Android ; cette
// page (/partage) les relit, les envoie via shareService, puis les supprime.
// Les fichiers restent ici tant que l'envoi n'a pas réussi (reprise possible
// après reconnexion — la session expirée ne fait pas perdre les documents).
// =============================================================================

export interface PendingSharedFile {
  id: string;
  name: string;
  type: string;
  size: number;
  blob: Blob;
  receivedAt: number;
  origin: 'pwa-share' | 'android-share';
  /** Id côté plugin natif (partages Android uniquement) — sert au nettoyage. */
  nativeId?: string;
}

const DB_NAME = 'biencouvert-share';
const STORE_NAME = 'pending-files';
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Tous les fichiers en attente, du plus récent au plus ancien. */
export async function listPendingFiles(): Promise<PendingSharedFile[]> {
  const db = await openDb();
  try {
    const files = await new Promise<PendingSharedFile[]>((resolve, reject) => {
      const request = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME).getAll();
      request.onsuccess = () => resolve((request.result || []) as PendingSharedFile[]);
      request.onerror = () => reject(request.error);
    });
    return files.sort((a, b) => b.receivedAt - a.receivedAt);
  } finally {
    db.close();
  }
}

/** Supprime les fichiers indiqués (après envoi réussi). */
export async function removePendingFiles(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const id of ids) store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** Vide toute la boîte de réception. */
export async function clearPendingFiles(): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
