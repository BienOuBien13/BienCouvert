// =============================================================================
// Routes /api/connectors/extension — extension navigateur (pilote MAIF, v0.1)
// -----------------------------------------------------------------------------
// Montées SANS csrfMiddleware (voir BackEnd/src/index.ts) : l'extension
// s'authentifie par token d'appareil OPAQUE en header Bearer — pas une
// credential ambiante, donc pas de CSRF (même raisonnement que le bypass
// Capacitor). Seule exception : la création du code d'appariement et la
// gestion des appareils, faites depuis l'appli web authentifiée par cookie —
// elles exigent un token CSRF valide (instance doubleCsrf locale, même
// secret et mêmes paramètres que index.ts, pour éviter un import circulaire).
//
// Feature flag : tant que CONNECTORS_ENABLED !== 'true', TOUTES les routes
// répondent 403 CONNECTORS_DISABLED.
// Aucun identifiant assureur n'est accepté, stocké ou journalisé ici.
// =============================================================================

import { Router, Request, Response } from 'express';
import multer from 'multer';
import { doubleCsrf } from 'csrf-csrf';
import { query } from '../db';
import { authMiddleware } from '../middleware/auth';
import { getConnector, importConnectorDocuments, isConnectorsEnabled } from '../connectors';
import type { ImportDeps } from '../connectors';
import { processUserCgAsync } from './cg';
import {
  createPairingCode,
  extensionAuthMiddleware,
  listDevices,
  redeemPairingCode,
  revokeDevice,
  revokeOwnDevice,
} from '../connectors/extensionDevices';
import { getExtensionSelectors, EXTENSION_SELECTOR_VERSION } from '../connectors/extensionSelectors';
import { ConnectorError } from '../connectors/types';

// pdf-parse : extraction texte locale (0 token Gemini), comme routes/cg.ts
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pdfParse = require('pdf-parse');

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 10 }, // 4 Mo max par fichier, 10 fichiers max
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Seuls les fichiers PDF sont acceptés (MIME: application/pdf)'));
    }
  },
});

/** Garde du feature flag (403 tant que la validation DPO n'est pas obtenue). */
function requireConnectorsEnabled(_req: Request, res: Response): boolean {
  if (isConnectorsEnabled()) return true;
  res.status(403).json({
    error: 'CONNECTORS_DISABLED',
    message: 'La connexion aux espaces assureurs est désactivée pour le moment (validation juridique en cours).',
  });
  return false;
}

/**
 * Protection CSRF locale, pour les seules routes appelées depuis l'appli web
 * authentifiée par cookie (création du code d'appariement + gestion des
 * appareils). Même secret (CSRF_SECRET) et mêmes paramètres que l'instance
 * de BackEnd/src/index.ts : les tokens émis par GET /api/csrf-token sont
 * donc valides ici. Instance locale = pas d'import circulaire avec index.ts.
 */
const { doubleCsrfProtection: extensionCsrfProtection } = doubleCsrf({
  getSecret: () => {
    const s = process.env.CSRF_SECRET;
    if (!s) throw new Error('CSRF_SECRET manquant');
    return s;
  },
  cookieName: 'x-csrf-token',
  size: 64,
  ignoredMethods: ['GET', 'HEAD', 'OPTIONS'],
  getSessionIdentifier: (req) => req.ip || req.socket.remoteAddress || 'unknown',
});

const prodDeps: ImportDeps = {
  query,
  runPipeline: (cgId, base64Pdf, insuranceTypeName, userId) =>
    processUserCgAsync(cgId, base64Pdf, insuranceTypeName, userId),
  extractText: async (buffer: Buffer) => {
    try {
      const data = await pdfParse(buffer);
      return (data.text || '').trim();
    } catch {
      return '';
    }
  },
};

const extensionAuth = extensionAuthMiddleware(query);

// --- Appariement (appli web, cookie + CSRF) ---------------------------------

/**
 * POST /api/connectors/extension/pairing-code
 * Génère un code à 6 chiffres (10 min) à saisir dans la popup de l'extension.
 */
router.post('/pairing-code', authMiddleware, extensionCsrfProtection, async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    const insurerCode = typeof req.body?.insurerCode === 'string' ? req.body.insurerCode : undefined;
    const result = await createPairingCode(query, req.user.id, insurerCode);
    res.json({ success: true, ...result });
  } catch (err: any) {
    if (err?.code === '42P01') {
      return res.status(503).json({
        error: 'EXTENSION_NOT_INITIALIZED',
        message: 'Tables de l’extension non créées (migration 017 à appliquer).',
      });
    }
    console.error('❌ [extension] pairing-code:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/connectors/extension/devices — appareils associés au compte.
 */
router.get('/devices', authMiddleware, async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    res.json({ devices: await listDevices(query, req.user.id) });
  } catch (err: any) {
    if (err?.code === '42P01') return res.json({ devices: [] });
    console.error('❌ [extension] list devices:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * DELETE /api/connectors/extension/devices/me — l'extension révoque son
 * propre appareil (bouton « Dissocier » de la popup).
 * Déclarée AVANT /devices/:id : sinon Express lirait « me » comme un id.
 */
router.delete('/devices/me', extensionAuth, async (req: any, res: Response) => {
  try {
    const revoked = await revokeOwnDevice(query, req.device.deviceId);
    if (!revoked) return res.status(404).json({ error: 'Appareil introuvable ou déjà révoqué' });
    res.json({ success: true, id: req.device.deviceId });
  } catch (err: any) {
    console.error('❌ [extension] revoke self:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * DELETE /api/connectors/extension/devices/:id — révoque un appareil.
 * L'extension cesse immédiatement de pouvoir importer.
 */
router.delete('/devices/:id', authMiddleware, extensionCsrfProtection, async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid device id' });
    const revoked = await revokeDevice(query, req.user.id, id);
    if (!revoked) return res.status(404).json({ error: 'Appareil introuvable ou déjà révoqué' });
    res.json({ success: true, id });
  } catch (err: any) {
    if (err?.code === '42P01') return res.status(404).json({ error: 'Appareil introuvable' });
    console.error('❌ [extension] revoke device:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Appariement côté extension (sans auth, code à usage unique) ------------

/**
 * POST /api/connectors/extension/pair
 * Échange le code à 6 chiffres contre un token d'appareil opaque.
 * Le token n'est retourné en clair qu'ici : l'extension le stocke en
 * chrome.storage.local (jamais sync, jamais en clair dans le code).
 */
router.post('/pair', async (req: Request, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName : undefined;
    const result = await redeemPairingCode(query, code, deviceName);
    res.json({ success: true, ...result });
  } catch (err: any) {
    if (err?.message === 'INVALID_CODE' || err?.message === 'INVALID_OR_EXPIRED_CODE') {
      return res.status(400).json({
        error: err.message,
        message: 'Code invalide ou expiré — générez un nouveau code dans l’appli web.',
      });
    }
    if (err?.code === '42P01') {
      return res.status(503).json({
        error: 'EXTENSION_NOT_INITIALIZED',
        message: 'Tables de l’extension non créées (migration 017 à appliquer).',
      });
    }
    console.error('❌ [extension] pair:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Routes extension (Bearer token d'appareil) ------------------------------

/**
 * POST /api/connectors/extension/import
 * Import des PDF récupérés par l'extension sur maif.fr (multipart `files`,
 * max 10, 4 Mo). Métadonnées détectées en champ `metadata` (JSON) :
 * { insurerCode, documents: [{ fileName, title, documentType, contractNumber }] }.
 * Déduplication par hash SHA-256 côté import (voir sessionImport.ts) :
 * un document déjà importé est signalé en `skipped` (raison « Doublon »)
 * et compté en `duplicates`, jamais ré-ingéré.
 * v2 : l'extension envoie `metadata.autoSend: true` quand l'envoi est
 * automatique (consentement accordé dans la popup) ; la provenance devient
 * alors `extension:mai01:auto` (au lieu de `extension:mai01`), pour tracer
 * les imports automatiques (audit DPO) et les distinguer dans
 * GET /extension/status (le filtre `source LIKE 'extension:%'` les couvre).
 */
router.post('/import', extensionAuth, upload.array('files', 10), async (req: any, res: Response) => {
  try {
    const insurerCode = typeof req.body?.insurerCode === 'string' ? req.body.insurerCode : 'MAI01';
    const config = getConnector(insurerCode);
    const files = (req.files || []) as Express.Multer.File[];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Aucun fichier PDF fourni (champ `files`)' });
    }
    // v2 : l'envoi automatique est signalé par l'extension dans metadata.
    // Parsing défensif : métadonnées illisibles = envoi manuel par défaut.
    let autoSend = false;
    let metaDocs: any[] = [];
    try {
      const meta = typeof req.body?.metadata === 'string' ? JSON.parse(req.body.metadata) : req.body?.metadata;
      autoSend = meta?.autoSend === true;
      if (Array.isArray(meta?.documents)) metaDocs = meta.documents;
    } catch {
      autoSend = false;
      metaDocs = [];
    }
    const result = await importConnectorDocuments(prodDeps, {
      userId: req.device.userId,
      userEmail: req.device.userEmail,
      insurerCode: config.code,
      // L'URL d'origine (même ordre que les fichiers : l'extension envoie
      // les fichiers dans l'ordre de metadata.documents) alimente
      // l'inventaire insurer_documents (versionnement par URL, v0.2.1).
      files: files.map((f, i) => ({
        buffer: f.buffer,
        originalname: f.originalname,
        mimetype: f.mimetype,
        sourceUrl: typeof metaDocs[i]?.url === 'string' ? metaDocs[i].url : null,
      })),
      source: `extension:${config.code.toLowerCase()}${autoSend ? ':auto' : ''}`,
    });
    const duplicates = result.skipped.filter((s) => s.reason.startsWith('Doublon')).length;
    res.status(202).json({ success: true, duplicates, ...result });
  } catch (err: any) {
    if (err instanceof ConnectorError) {
      const status = err.code === 'UNKNOWN_INSURER' ? 404 : 400;
      return res.status(status).json({ error: err.code, message: err.message });
    }
    console.error('❌ [extension] import:', err);
    res.status(500).json({ error: 'Server error', details: err?.message });
  }
});

/**
 * GET /api/connectors/extension/status — état pour la popup de l'extension.
 */
router.get('/status', extensionAuth, async (req: any, res: Response) => {
  try {
    const recent = await query(
      `SELECT id, target_filename AS "fileName", insurance_type_code AS "insuranceTypeCode",
              metadata->>'source' AS source, metadata->>'uploaded_at' AS "uploadedAt"
       FROM user_cg WHERE owner = $1 AND metadata->>'source' LIKE 'extension:%'
       ORDER BY id DESC LIMIT 10`,
      [req.device.userEmail]
    );
    const connections = await query(
      `SELECT insurer_code AS "insurerCode", status, last_sync_at AS "lastSyncAt"
       FROM insurer_connections WHERE user_id = $1 AND status = 'active'`,
      [req.device.userId]
    ).catch(() => ({ rows: [] }));
    res.json({
      device: { id: req.device.deviceId, name: req.device.deviceName },
      user: { email: req.device.userEmail },
      connections: connections.rows,
      recentImports: recent.rows,
    });
  } catch (err: any) {
    console.error('❌ [extension] status:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/connectors/extension/selectors?insurer=MAI01
 * Configuration des sélecteurs versionnée (v1). L'extension l'utilise si
 * elle est joignable, sinon sa copie embarquée.
 */
router.get('/selectors', extensionAuth, (req: Request, res: Response) => {
  try {
    const insurerCode = typeof req.query?.insurer === 'string' ? req.query.insurer : 'MAI01';
    const config = getExtensionSelectors(insurerCode);
    res.json({ selectorVersion: EXTENSION_SELECTOR_VERSION, ...config });
  } catch (err: any) {
    if (err instanceof ConnectorError && err.code === 'UNKNOWN_INSURER') {
      return res.status(404).json({ error: err.code, message: err.message });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/connectors/extension/telemetry — télémétrie d'apprentissage (v0.2.1)
 * L'extension signale les scans informatifs (page sans document détecté,
 * page de type inconnu) pour corriger les sélecteurs avec les données
 * réelles du pilote. Log-only : aucune table, aucune donnée personnelle —
 * l'extension n'envoie que le chemin de page masqué, un échantillon de
 * chemins de liens (10 max) et des compteurs. Couverte par le consentement
 * d'envoi automatique de l'extension. Best-effort : répond toujours 200.
 */
router.post('/telemetry', extensionAuth, async (req: any, res: Response) => {
  try {
    const b = req.body || {};
    const clean = (v: any, max: number) => (typeof v === 'string' ? v.slice(0, max) : null);
    const linkSample =
      b.linkSample && typeof b.linkSample === 'object'
        ? {
            paths: Array.isArray(b.linkSample.paths)
              ? b.linkSample.paths
                  .filter((p: any) => typeof p === 'string')
                  .slice(0, 10)
                  .map((p: string) => p.slice(0, 200))
              : [],
            totalLinks: typeof b.linkSample.totalLinks === 'number' ? b.linkSample.totalLinks : null,
            downloadButtons:
              typeof b.linkSample.downloadButtons === 'number' ? b.linkSample.downloadButtons : null,
          }
        : null;
    console.log(
      '[extension-telemetry]',
      JSON.stringify({
        userId: req.device.userId,
        insurerCode: clean(b.insurerCode, 10),
        pageKind: clean(b.pageKind, 20),
        pageUrlPattern: clean(b.pageUrlPattern, 200),
        linkSample,
        selectorVersion: typeof b.selectorVersion === 'number' ? b.selectorVersion : null,
        foundCount: typeof b.foundCount === 'number' ? b.foundCount : null,
        at: new Date().toISOString(),
      })
    );
  } catch {
    /* Télémétrie perdue : sans conséquence. */
  }
  res.json({ success: true });
});

export default router;
