// =============================================================================
// Service worker BienCouvert — cible de partage (Web Share Target, niveau 2)
// -----------------------------------------------------------------------------
// Rôle UNIQUE : intercepter le POST /partage envoyé par Android quand
// l'utilisateur partage des PDF vers la PWA installée, stocker les fichiers
// en IndexedDB, puis rediriger vers la page /partage qui lance l'envoi.
//
// Volontairement MINIMAL : aucun precaching, aucune mise en cache de
// l'application — tout le reste du trafic passe en direct (pas de risque de
// servir un vieux bundle). Le service worker doit être enregistré (première
// visite de biencouvert.fr, voir index.tsx) AVANT le premier partage, sinon
// le POST est réécrit vers /index.html par Vercel et les fichiers sont perdus.
//
// Limites appliquées ici (miroir de multer côté serveur) : 10 fichiers max,
// 4 Mo max par fichier, PDF uniquement.
// =============================================================================

const DB_NAME = 'biencouvert-share';
const STORE_NAME = 'pending-files';
const DB_VERSION = 1;
const MAX_FILES = 10;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function openDb() {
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

function storeFiles(files) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        for (const file of files) store.put(file);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      })
  );
}

self.addEventListener('install', () => {
  // Prendre le relais immédiatement (pas d'attente d'un rechargement).
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // Seul le POST /partage est intercepté. Tout le reste passe en direct.
  if (event.request.method !== 'POST' || url.pathname !== '/partage') return;
  event.respondWith(handleShare(event.request));
});

async function handleShare(request) {
  const redirect = (path) =>
    Response.redirect(new URL(path, self.location.origin).toString(), 303);
  try {
    const formData = await request.formData();
    const shared = formData
      .getAll('files')
      .filter((entry) => entry instanceof File);
    const accepted = [];
    for (const file of shared.slice(0, MAX_FILES)) {
      const isPdf =
        file.type === 'application/pdf' ||
        file.name.toLowerCase().endsWith('.pdf');
      if (!isPdf || file.size === 0 || file.size > MAX_FILE_BYTES) continue;
      accepted.push({
        id:
          typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `pwa-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: file.name,
        type: 'application/pdf',
        size: file.size,
        blob: file,
        receivedAt: Date.now(),
        origin: 'pwa-share',
      });
    }
    if (accepted.length > 0) await storeFiles(accepted);
    return redirect(`/partage?recus=${accepted.length}`);
  } catch (err) {
    return redirect('/partage?erreur=partage');
  }
}
