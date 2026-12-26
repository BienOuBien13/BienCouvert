// =============================================================================
// Extension navigateur — codes d'appariement + tokens d'appareil
// -----------------------------------------------------------------------------
// Principe (plan extension v0.1, 26/12/2026) :
// - L'extension est un client public : AUCUN secret n'y est embarqué.
// - L'utilisateur génère un code d'appariement à 6 chiffres dans l'appli web
//   (déjà authentifiée par cookie) ; il le colle dans la popup de
//   l'extension ; le back l'échange contre un token d'appareil OPAQUE
//   (aléatoire, 256 bits, stocké HASHÉ en base, jamais en clair).
// - Le token d'appareil n'est PAS un JWT : il n'est accepté QUE par les
//   routes /api/connectors/extension/* (extensionAuthMiddleware). Il ne peut
//   pas servir sur les autres routes (authMiddleware ferait échouer
//   jwt.verify sur une chaîne aléatoire).
// - Révocation : statut 'revoked' en base, effet immédiat.
// - Aucun identifiant assureur n'est accepté, stocké ou journalisé ici.
// =============================================================================

import crypto from 'crypto';
import { isConnectorsEnabled } from './registry';

export interface ExtensionDevice {
  id: number;
  userId: number;
  deviceName: string;
  status: 'active' | 'revoked';
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
}

export interface DeviceAuthContext {
  deviceId: number;
  userId: number;
  userEmail: string;
  deviceName: string;
}

export type QueryFn = (text: string, params?: any[]) => Promise<{ rows: any[] }>;

const PAIRING_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEVICE_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000; // 90 jours

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Génère un code d'appariement à 6 chiffres pour l'utilisateur.
 * Un seul code actif à la fois : les anciens codes non utilisés sont invalidés.
 * Le code n'est retourné en clair qu'ici — en base, seul son hash est stocké.
 */
export async function createPairingCode(
  query: QueryFn,
  userId: number,
  insurerCode?: string
): Promise<{ code: string; expiresAt: string; expiresInSeconds: number }> {
  const code = String(crypto.randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + PAIRING_CODE_TTL_MS);
  await query(`DELETE FROM extension_pairing_codes WHERE user_id = $1 AND used_at IS NULL`, [userId]);
  await query(
    `INSERT INTO extension_pairing_codes (user_id, insurer_code, code_hash, expires_at)
     VALUES ($1, $2, $3, $4)`,
    [userId, insurerCode ?? null, sha256Hex(code), expiresAt.toISOString()]
  );
  return { code, expiresAt: expiresAt.toISOString(), expiresInSeconds: PAIRING_CODE_TTL_MS / 1000 };
}

/**
 * Échange un code d'appariement contre un token d'appareil opaque.
 * Le token n'est retourné en clair qu'ici — en base, seul son hash est stocké.
 * Force brute : code à 6 chiffres, TTL 10 min, et le rate limiting général
 * de l'API (100 req / 15 min / IP) borne les essais à ~66 par fenêtre.
 */
export async function redeemPairingCode(
  query: QueryFn,
  code: string,
  deviceName?: string
): Promise<{ token: string; deviceId: number; userId: number; userEmail: string; expiresAt: string }> {
  const normalized = (code || '').trim();
  if (!/^\d{6}$/.test(normalized)) {
    throw new Error('INVALID_CODE');
  }
  const found = await query(
    `SELECT p.id, p.user_id, u.email
     FROM extension_pairing_codes p
     JOIN users u ON u.id = p.user_id
     WHERE p.code_hash = $1 AND p.used_at IS NULL AND p.expires_at > NOW()
     ORDER BY p.created_at DESC LIMIT 1`,
    [sha256Hex(normalized)]
  );
  if (found.rows.length === 0) {
    throw new Error('INVALID_OR_EXPIRED_CODE');
  }
  const row = found.rows[0];
  await query(`UPDATE extension_pairing_codes SET used_at = NOW() WHERE id = $1`, [row.id]);

  const token = crypto.randomBytes(32).toString('hex'); // 256 bits, opaque
  const expiresAt = new Date(Date.now() + DEVICE_TOKEN_TTL_MS);
  const created = await query(
    `INSERT INTO extension_devices (user_id, device_name, token_hash, status, expires_at)
     VALUES ($1, $2, $3, 'active', $4) RETURNING id`,
    [row.user_id, (deviceName || 'Extension navigateur').slice(0, 120), sha256Hex(token), expiresAt.toISOString()]
  );
  return {
    token,
    deviceId: created.rows[0].id as number,
    userId: row.user_id as number,
    userEmail: row.email as string,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Vérifie un token d'appareil (Bearer). Retourne null si inconnu, révoqué
 * ou expiré. Met à jour last_used_at en best-effort (sans bloquer l'appel).
 */
export async function verifyDeviceToken(query: QueryFn, token: string): Promise<DeviceAuthContext | null> {
  if (!token || token.length < 32) return null;
  const found = await query(
    `SELECT d.id AS device_id, d.user_id, d.device_name, u.email
     FROM extension_devices d
     JOIN users u ON u.id = d.user_id
     WHERE d.token_hash = $1 AND d.status = 'active' AND d.expires_at > NOW()
     LIMIT 1`,
    [sha256Hex(token)]
  );
  if (found.rows.length === 0) return null;
  const row = found.rows[0];
  query(`UPDATE extension_devices SET last_used_at = NOW() WHERE id = $1`, [row.device_id]).catch(() => {});
  return {
    deviceId: row.device_id as number,
    userId: row.user_id as number,
    userEmail: row.email as string,
    deviceName: row.device_name as string,
  };
}

export async function listDevices(query: QueryFn, userId: number): Promise<ExtensionDevice[]> {
  const result = await query(
    `SELECT id, user_id AS "userId", device_name AS "deviceName", status,
            created_at AS "createdAt", last_used_at AS "lastUsedAt",
            expires_at AS "expiresAt", revoked_at AS "revokedAt"
     FROM extension_devices WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId]
  );
  return result.rows as ExtensionDevice[];
}

export async function revokeDevice(query: QueryFn, userId: number, deviceId: number): Promise<boolean> {
  const result = await query(
    `UPDATE extension_devices SET status = 'revoked', revoked_at = NOW()
     WHERE id = $1 AND user_id = $2 AND status = 'active' RETURNING id`,
    [deviceId, userId]
  );
  return result.rows.length > 0;
}

/** Révoque l'appareil qui appelle (l'extension elle-même, via son token). */
export async function revokeOwnDevice(query: QueryFn, deviceId: number): Promise<boolean> {
  const result = await query(
    `UPDATE extension_devices SET status = 'revoked', revoked_at = NOW()
     WHERE id = $1 AND status = 'active' RETURNING id`,
    [deviceId]
  );
  return result.rows.length > 0;
}

/**
 * Middleware d'authentification des routes extension.
 * Bearer opaque uniquement (pas de cookie, pas de JWT) + feature flag.
 * Pas de CSRF ici : un token Bearer n'est pas une credential ambiante
 * (le navigateur ne l'envoie jamais tout seul) — même raisonnement que le
 * bypass Capacitor documenté dans BackEnd/src/index.ts.
 */
export function extensionAuthMiddleware(query: QueryFn) {
  return async (req: any, res: any, next: any) => {
    if (!isConnectorsEnabled()) {
      return res.status(403).json({
        error: 'CONNECTORS_DISABLED',
        message: 'La connexion aux espaces assureurs est désactivée pour le moment (validation juridique en cours).',
      });
    }
    const auth = req.headers.authorization || '';
    const parts = auth.split(' ');
    const token = parts.length === 2 && parts[0] === 'Bearer' ? parts[1] : '';
    if (!token) {
      return res.status(401).json({ error: 'MISSING_DEVICE_TOKEN', message: 'Token d’appareil manquant' });
    }
    try {
      const device = await verifyDeviceToken(query, token);
      if (!device) {
        return res.status(401).json({
          error: 'INVALID_DEVICE_TOKEN',
          message: 'Token d’appareil invalide, révoqué ou expiré — associez à nouveau l’extension',
        });
      }
      req.device = device;
      req.user = { id: device.userId, email: device.userEmail };
      return next();
    } catch (err: any) {
      console.error('❌ [extension] auth:', err?.message);
      return res.status(500).json({ error: 'Server error' });
    }
  };
}
