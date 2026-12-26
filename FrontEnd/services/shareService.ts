// =============================================================================
// Service API — import des documents partagés (PWA + appli Android)
// -----------------------------------------------------------------------------
// Appelle POST /api/share/import : import générique (l'assureur est détecté
// dans le contenu du PDF, déduplication SHA-256 côté serveur, contrat créé
// ou retrouvé). Le consentement est exigé côté serveur : le front n'envoie
// consent=true que si le consentement permanent est actif ou si la case
// unique a été cochée — le serveur vérifie en plus le flag stocké.
// =============================================================================

import { API_URL } from './apiUrl';
import { fetchCsrfToken } from './authService';
import type { ImportResult } from './connectorService';

export type ShareSource = 'pwa' | 'android';

export async function importSharedFiles(
  files: File[],
  consent: boolean,
  source: ShareSource
): Promise<ImportResult> {
  const csrfToken = await fetchCsrfToken();
  const formData = new FormData();
  formData.append('consent', consent ? 'true' : 'false');
  formData.append('source', source);
  for (const file of files) formData.append('files', file);
  const res = await fetch(`${API_URL}/api/share/import`, {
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
