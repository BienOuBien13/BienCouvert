import { Capacitor } from '@capacitor/core';

// P0 Vercel : l'ancien fallback '' supposait un proxy nginx (disparu avec Azure).
// - Web : VITE_API_URL (définie dans le projet Vercel du front).
// - Capacitor natif : l'URL de production de l'API.
// Sans VITE_API_URL en local, le dev server Vite proxie /api vers localhost:4000.
export const API_URL: string =
  Capacitor.isNativePlatform()
    ? (import.meta.env.VITE_API_URL ?? 'https://api.biencouvert.fr')
    : (import.meta.env.VITE_API_URL ?? '');
