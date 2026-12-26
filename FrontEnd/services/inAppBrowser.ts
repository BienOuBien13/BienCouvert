// =============================================================================
// Wrapper du plugin natif « InAppBrowser » (navigateur intégré, POC MAIF).
// -----------------------------------------------------------------------------
// Le plugin vit côté natif (android/InAppBrowserPlugin.java) : il ouvre une
// WebView dédiée sur maif.fr, y détecte la session, et télécharge les PDF
// avec les cookies de session. Ce fichier n'est que le pont TypeScript.
//
// Règles :
// - Sur le web (navigateur desktop / PWA), le plugin n'existe pas :
//   isInAppBrowserAvailable() rend false et la page explique le repli
//   (parcours manuel). Le POC ne tourne QUE dans l'appli Android.
// - Aucun cookie ni mot de passe ne transite ici : le plugin n'expose
//   pas les cookies, et le scan ne lit que la page (voir inAppScanJs.ts).
// =============================================================================

import { Capacitor, registerPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';

export interface InAppDocument {
  title: string;
  url: string;
  documentType: string;
  contractNumber: string | null;
  fileName: string | null;
}

export interface InAppPageState {
  url: string;
  loggedIn: boolean;
  loginPage: boolean;
  pageKind: 'login' | 'documents' | 'contracts' | 'other';
  blocked: boolean;
  blockedReason: string | null;
  documents: InAppDocument[];
  selectorVersion: number;
  scannedAt: number;
}

export interface InAppBrowserState {
  state: InAppPageState;
  collecting: boolean;
  collectedCount: number;
  hasWebView: boolean;
}

export interface CollectedFileMeta {
  id: string;
  sourceUrl: string;
  fileName: string;
  documentType: string;
  title: string;
  size: number;
  sha256: string;
}

export interface CollectionProgress {
  done: number;
  total: number;
  url: string;
  fileName: string;
  status: 'downloaded' | 'failed';
  error?: string;
}

export interface CollectionSummary {
  downloaded: CollectedFileMeta[];
  failed: { url: string; fileName: string; reason: string }[];
  total: number;
  stopped: boolean;
}

export interface InAppBrowserPlugin {
  open(options: {
    url: string;
    insurerCode: string;
    insurerName: string;
    scanJs: string;
  }): Promise<{ closed: boolean; resultCode: number; state: InAppPageState }>;
  close(): Promise<void>;
  stop(): Promise<void>;
  getState(): Promise<InAppBrowserState>;
  startCollection(): Promise<CollectionSummary>;
  readCollectedFile(options: { id: string }): Promise<{
    base64: string;
    fileName: string;
    size: number;
    sha256: string;
  }>;
  listCollectedFiles(): Promise<{ files: CollectedFileMeta[] }>;
  clearCollectedFiles(options: { ids?: string[] }): Promise<void>;
  addListener(
    eventName: 'inAppBrowserState',
    listener: (event: { state: InAppPageState }) => void
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'collectionProgress',
    listener: (event: CollectionProgress) => void
  ): Promise<PluginListenerHandle>;
}

const InAppBrowser = registerPlugin<InAppBrowserPlugin>('InAppBrowser');

/** Vrai uniquement dans l'appli native (Android) — le POC ne tourne pas sur le web. */
export function isInAppBrowserAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export { InAppBrowser };
