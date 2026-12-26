// =============================================================================
// Routes /api/connectors — connexion assistée aux espaces clients assureurs
// -----------------------------------------------------------------------------
// Principe (décision 25/12/2026) : l'utilisateur se connecte LUI-MÊME sur le
// site de l'assureur, dans son propre navigateur. BienCouvert ne voit jamais
// son mot de passe et ne se connecte jamais à sa place. L'API ne manipule
// que des PDF déposés par l'utilisateur et du HTML de pages qu'il fournit.
//
// Feature flag : tant que CONNECTORS_ENABLED !== 'true', TOUTES les routes
// répondent 403 CONNECTORS_DISABLED (validation DPO/juridique en attente).
// Aucun identifiant assureur n'est accepté, stocké ou journalisé ici.
// L'import exige en plus un consentement explicite de l'utilisateur
// (champ `consent=true` du formulaire, case à cocher dans l'interface).
// =============================================================================

import { Router, Request, Response } from 'express';
import multer from 'multer';
import { query } from '../db';
import { authMiddleware } from '../middleware/auth';
import { processUserCgAsync } from './cg';
import {
  ConnectorError,
  getConnector,
  importConnectorDocuments,
  isConnectorsEnabled,
  listConnectors,
  publicConnectorConfig,
} from '../connectors';
import type { ImportDeps } from '../connectors';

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
    message:
      'La connexion aux espaces assureurs est désactivée pour le moment (validation juridique en cours). Vous pouvez toujours ajouter vos contrats en déposant vos PDF.',
  });
  return false;
}

/** Dépendances réelles de l'import (pipeline d'ingestion existant). */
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

/**
 * GET /api/connectors
 * Liste des assureurs connectables + statut du feature flag.
 */
router.get('/', authMiddleware, (_req: Request, res: Response) => {
  if (!requireConnectorsEnabled(_req, res)) return;
  res.json({
    enabled: true,
    connectors: listConnectors().map((c) => publicConnectorConfig(c)),
  });
});

/**
 * GET /api/connectors/:code
 * Fiche d'un connecteur : étapes guidées, URLs, documents attendus.
 */
router.get('/:code', authMiddleware, (req: Request, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    const config = getConnector(req.params.code);
    res.json(publicConnectorConfig(config));
  } catch (err: any) {
    if (err instanceof ConnectorError && err.code === 'UNKNOWN_INSURER') {
      return res.status(404).json({ error: err.code, message: err.message });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/connectors/:code/import
 * Import des PDF téléchargés depuis l'espace client (multipart `files`).
 * Exige le consentement explicite de l'utilisateur (champ `consent=true`).
 * Chaque PDF est classifié automatiquement, dédupliqué (CG déjà en base
 * centrale, document personnel déjà importé) puis chargé dans le pipeline
 * d'ingestion (user_cg) ; le contrat correspondant est créé (ou retrouvé)
 * dans le portefeuille de l'utilisateur. Réponse 202 : le traitement est
 * asynchrone, le suivi se fait via GET /api/cg/user/status/:id (existant).
 */
router.post('/:code/import', authMiddleware, upload.array('files', 10), async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  const consent = req.body?.consent;
  if (consent !== 'true' && consent !== true) {
    return res.status(400).json({
      error: 'CONSENT_REQUIRED',
      message:
        'Merci de cocher la case de consentement : vous autorisez BienCouvert à traiter les documents que vous téléchargez depuis votre espace client, pour détecter et analyser vos contrats.',
    });
  }
  try {
    const config = getConnector(req.params.code);
    const files = (req.files || []) as Express.Multer.File[];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Aucun fichier PDF fourni (champ `files`)' });
    }
    const result = await importConnectorDocuments(prodDeps, {
      userId: req.user.id,
      userEmail: req.user.email,
      insurerCode: config.code,
      files: files.map((f) => ({ buffer: f.buffer, originalname: f.originalname, mimetype: f.mimetype })),
    });
    res.status(202).json({ success: true, ...result });
  } catch (err: any) {
    if (err instanceof ConnectorError) {
      const status = err.code === 'UNKNOWN_INSURER' ? 404 : 400;
      return res.status(status).json({ error: err.code, message: err.message });
    }
    console.error('❌ [connectors] import:', err);
    res.status(500).json({ error: 'Server error', details: err?.message });
  }
});

/**
 * POST /api/connectors/:code/parse-contracts
 * Socle d'automatisation future : parse le HTML de la page « Mes contrats »
 * (copié depuis l'espace client par l'utilisateur, ou fourni plus tard par
 * une extension navigateur) et renvoie les contrats détectés. Aucun
 * identifiant, aucun accès réseau vers l'assureur.
 */
router.post('/:code/parse-contracts', authMiddleware, async (req: Request, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    const config = getConnector(req.params.code);
    const html = typeof req.body?.html === 'string' ? req.body.html : '';
    if (!html || html.length < 50) {
      return res.status(400).json({ error: 'Champ `html` requis (page « Mes contrats » copiée depuis votre espace client)' });
    }
    const contracts = config.parseContractsPage(html);
    if (contracts.length === 0) {
      return res.status(404).json({
        error: 'NO_CONTRACTS_FOUND',
        message: 'Aucun contrat détecté dans cette page. Vérifiez qu’il s’agit bien de la page « Mes contrats » de votre espace client.',
      });
    }
    res.json({ insurerCode: config.code, parserVersion: config.parserVersion, contracts });
  } catch (err: any) {
    if (err instanceof ConnectorError && err.code === 'UNKNOWN_INSURER') {
      return res.status(404).json({ error: err.code, message: err.message });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * POST /api/connectors/:code/parse-documents
 * Idem pour la page « Mes documents » : renvoie les documents détectés
 * (titre, URL, nature). Le téléchargement reste à l'utilisateur, dans son
 * navigateur, sur le site de l'assureur.
 */
router.post('/:code/parse-documents', authMiddleware, async (req: Request, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    const config = getConnector(req.params.code);
    const html = typeof req.body?.html === 'string' ? req.body.html : '';
    const baseUrl = typeof req.body?.baseUrl === 'string' ? req.body.baseUrl : undefined;
    if (!html || html.length < 50) {
      return res.status(400).json({ error: 'Champ `html` requis (page « Mes documents » copiée depuis votre espace client)' });
    }
    const documents = config.parseDocumentsPage(html, baseUrl);
    if (documents.length === 0) {
      return res.status(404).json({
        error: 'NO_DOCUMENTS_FOUND',
        message: 'Aucun document détecté dans cette page. Vérifiez qu’il s’agit bien de la page « Mes documents » de votre espace client.',
      });
    }
    res.json({ insurerCode: config.code, parserVersion: config.parserVersion, documents });
  } catch (err: any) {
    if (err instanceof ConnectorError && err.code === 'UNKNOWN_INSURER') {
      return res.status(404).json({ error: err.code, message: err.message });
    }
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/connectors/:code/connections
 * Connexions enregistrées de l'utilisateur pour cet assureur (sans identifiant).
 */
router.get('/:code/connections', authMiddleware, async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    const config = getConnector(req.params.code);
    const result = await query(
      `SELECT id, insurer_code, status, last_sync_at, created_at, revoked_at
       FROM insurer_connections
       WHERE user_id = $1 AND insurer_code = $2
       ORDER BY created_at DESC`,
      [req.user.id, config.code]
    );
    res.json({ connections: result.rows });
  } catch (err: any) {
    // Table absente (migration 016 non appliquée) : liste vide, pas d'erreur.
    if (err?.code === '42P01') return res.json({ connections: [] });
    console.error('❌ [connectors] list connections:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * DELETE /api/connectors/:code/connections/:id
 * Révoque une connexion (suppression de l'enregistrement — aucun identifiant
 * n'est stocké, il n'y a donc rien d'autre à effacer côté BienCouvert ;
 * l'utilisateur doit aussi se déconnecter sur le site de l'assureur).
 */
router.delete('/:code/connections/:id', authMiddleware, async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  try {
    const config = getConnector(req.params.code);
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) return res.status(400).json({ error: 'Invalid connection id' });
    const result = await query(
      `UPDATE insurer_connections
       SET status = 'revoked', revoked_at = NOW()
       WHERE id = $1 AND user_id = $2 AND insurer_code = $3 AND status = 'active'
       RETURNING id`,
      [id, req.user.id, config.code]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Connexion introuvable ou déjà révoquée' });
    }
    res.json({ success: true, id });
  } catch (err: any) {
    if (err?.code === '42P01') return res.status(404).json({ error: 'Connexion introuvable' });
    console.error('❌ [connectors] revoke:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
