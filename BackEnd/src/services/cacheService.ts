/**
 * Service de cache EN MÉMOIRE pour AssurClair (P0 Vercel).
 * Remplace la version Redis (ioredis) : pas de Redis en serverless Vercel.
 *
 * Comportement : le cache ne vit que le temps d'une instance (quelques
 * requêtes) — en pratique, comme l'ancien fallback quand Redis était down
 * (pas de cache, pas d'erreur). Les réponses IA/RAG coûteuses ne sont donc
 * plus partagées entre instances ; c'est le prix du serverless gratuit.
 * Si un cache partagé devient nécessaire : Vercel KV / Upstash Redis.
 *
 * API identique à l'ancienne version : makeCacheKey, cacheGet, cacheSet,
 * cacheDel, cacheDelPattern.
 *
 * Variables d'environnement :
 *   CACHE_TTL   — TTL en secondes (défaut: 1800 = 30 min)
 *   CACHE_MAX   — nombre max d'entrées (défaut: 500, éviction FIFO)
 */

import crypto from 'crypto';

const CACHE_TTL = parseInt(process.env.CACHE_TTL || '1800', 10); // 30 min
const CACHE_MAX = parseInt(process.env.CACHE_MAX || '500', 10);

interface Entry {
  value: string;
  expiresAt: number;
}

const store = new Map<string, Entry>();

function prune(): void {
  const now = Date.now();
  for (const [k, e] of store) {
    if (e.expiresAt <= now) store.delete(k);
  }
  while (store.size > CACHE_MAX) {
    // Éviction FIFO : la plus ancienne entrée insérée part en premier.
    const oldest = store.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** Génère une clé de cache déterministe depuis les paramètres */
export function makeCacheKey(prefix: string, ...parts: string[]): string {
  const hash = crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
  return `assurclair:${prefix}:${hash}`;
}

/** Tente de lire une entrée depuis le cache */
export async function cacheGet<T>(key: string): Promise<T | null> {
  const entry = store.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    store.delete(key);
    return null;
  }
  try {
    return JSON.parse(entry.value) as T;
  } catch {
    store.delete(key);
    return null;
  }
}

/** Stocke une entrée dans le cache avec TTL */
export async function cacheSet(key: string, value: unknown, ttl = CACHE_TTL): Promise<void> {
  prune();
  store.set(key, { value: JSON.stringify(value), expiresAt: Date.now() + ttl * 1000 });
}

/** Invalide une clé (ex: après modification d'une policy) */
export async function cacheDel(key: string): Promise<void> {
  store.delete(key);
}

/** Invalide toutes les clés d'un pattern (ex: pour un userId) */
export async function cacheDelPattern(pattern: string): Promise<void> {
  // Supporte les patterns simples avec '*' (ex: 'assurclair:chat:*').
  const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  for (const key of [...store.keys()]) {
    if (re.test(key)) store.delete(key);
  }
}
