// =============================================================================
// Réception native des partages Android (plugin Capacitor « ShareReceiver »)
// -----------------------------------------------------------------------------
// L'appli Android (FrontEnd/android) déclare MainActivity comme cible de
// partage PDF (ACTION_SEND / SEND_MULTIPLE) et embarque le plugin natif
// ShareReceiverPlugin.java, qui copie les PDF partagés dans le cache de
// l'appli et les expose ici. Aucune dépendance npm ajoutée.
//
// Sur le web (PWA), ce module ne fait rien : les partages passent par le
// service worker + shareInbox.ts. Toutes les fonctions se gardent donc
// derrière isNativeShareAvailable() et résolvent [] / null hors Android.
// =============================================================================

import { Capacitor, registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export interface NativeSharedFile {
  id: string;
  name: string;
  size: number;
  receivedAt: number;
}

interface ShareReceiverPlugin {
  getPendingShares(): Promise<{ shares: NativeSharedFile[] }>;
  readSharedFile(options: { id: string }): Promise<{ base64: string }>;
  clearSharedFiles(options: { ids: string[] }): Promise<void>;
  addListener(
    eventName: 'shareReceived',
    listenerFunc: (data: { count: number }) => void
  ): Promise<PluginListenerHandle>;
}

const ShareReceiver = registerPlugin<ShareReceiverPlugin>('ShareReceiver');

/** Vrai uniquement dans l'appli Android (pas sur le web, pas sur iOS). */
export function isNativeShareAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

/** Fichiers partagés en attente dans le cache natif (sans les lire). */
export async function getNativePendingShares(): Promise<NativeSharedFile[]> {
  if (!isNativeShareAvailable()) return [];
  try {
    const result = await ShareReceiver.getPendingShares();
    return result.shares ?? [];
  } catch {
    return [];
  }
}

function base64ToBlob(base64: string, type = 'application/pdf'): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

/** Lit un fichier partagé natif et le rend sous forme de Blob (PDF). */
export async function readNativeSharedFileAsBlob(share: NativeSharedFile): Promise<Blob> {
  const { base64 } = await ShareReceiver.readSharedFile({ id: share.id });
  return base64ToBlob(base64);
}

/** Supprime les fichiers natifs indiqués (après envoi réussi). */
export async function clearNativeSharedFiles(ids: string[]): Promise<void> {
  if (!isNativeShareAvailable() || ids.length === 0) return;
  try {
    await ShareReceiver.clearSharedFiles({ ids });
  } catch {
    // Nettoyage best-effort : un échec ici ne doit pas faire échouer l'envoi.
  }
}

/**
 * Écoute les partages reçus pendant que l'appli est ouverte (warm start).
 * Résout null hors Android. L'appelant doit retirer le listener au démontage.
 */
export async function onNativeShareReceived(
  callback: (data: { count: number }) => void
): Promise<PluginListenerHandle | null> {
  if (!isNativeShareAvailable()) return null;
  try {
    return await ShareReceiver.addListener('shareReceived', callback);
  } catch {
    return null;
  }
}
