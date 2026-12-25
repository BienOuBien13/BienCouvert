/**
 * P0 Vercel — garde pour les routes qui ne peuvent pas tourner en serverless
 * (ingestion, vectorisation, watchdog, lecture de fichiers sur disque...).
 * Sur Vercel (VERCEL=1, défini automatiquement), répond 501 ; en local, ne fait rien.
 *
 * Appel en tête de handler :
 *   blockOnVercel(res); if (res.headersSent) return;
 *
 * Retourne true si la requête a été bloquée (réponse déjà envoyée).
 */
import type { Response } from 'express';

export function blockOnVercel(res: Response): boolean {
  if (process.env.VERCEL !== '1') return false;
  res.status(501).json({
    error: 'Fonction non disponible sur Vercel (traitement long : ingestion et vectorisation en local)',
  });
  return true;
}
