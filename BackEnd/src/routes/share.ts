// =============================================================================
// Route POST /api/share/import — import des PDF partagés depuis le mobile
// -----------------------------------------------------------------------------
// Parcours « partage automatique mobile » (1 geste) : l'utilisateur partage
// des PDF depuis une autre appli (MAIF, Fichiers, Gmail…) vers BienCouvert
// (PWA via le service worker, ou appli Android via le plugin ShareReceiver).
// La page /partage les envoie ici.
//
// Ce qui est réutilisé : le pipeline d'import des connecteurs
// (importConnectorDocuments) — classification depuis le contenu, déduplication
// SHA-256, rattachement à la CG centrale, création du contrat. La route
// /api/cg/user/upload ne convient pas : elle exige insurance_type_code +
// insurer_code, qu'un PDF partagé ne connaît pas d'avance.
//
// Volontairement HORS feature flag CONNECTORS_ENABLED : ce flag protège le
// pilote de connexion assistée (validation DPO en attente). Le partage est
// un dépôt de PDF que l'utilisateur détient déjà — exactement comme l'upload
// manuel — sans aucun accès à un espace assureur.
//
// Consentement (le serveur est source de vérité) : l'import exige
// consent=true dans le formulaire OU le consentement permanent stocké
// (users.auto_import_consent, migration 027). Sans l'un ni l'autre :
// 400 CONSENT_REQUIRED.
// =============================================================================

import { Router, Request, Response } from 'express';
import multer from 'multer';
import { query } from '../db';
import { authMiddleware } from '../middleware/auth';
import { processUserCgAsync } from './cg';
import { ConnectorError, importConnectorDocuments } from '../connectors';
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
 * POST /api/share/import
 * Import des PDF partagés depuis le mobile (multipart `files`, max 10, 4 Mo).
 * Corps : consent ('true' si la case unique a été cochée), source ('pwa' |
 * 'android', défaut 'pwa'). Réponse 202 : traitement asynchrone, suivi via
 * GET /api/cg/user/status/:id (existant).
 */
router.post('/import', authMiddleware, upload.array('files', 10), async (req: any, res: Response) => {
  // Consentement : case unique du formulaire OU consentement permanent stocké.
  const consent = req.body?.consent === 'true' || req.body?.consent === true;
  let consentOk = consent;
  if (!consentOk) {
    try {
      const stored = await query(
        'SELECT auto_import_consent FROM users WHERE id = $1',
        [req.user.id]
      );
      consentOk = stored.rows[0]?.auto_import_consent === true;
    } catch (err: any) {
      // Colonne absente (migration 027 non appliquée) : pas de consentement stocké.
      if (err?.code !== '42703') {
        console.error('❌ [share] lecture consentement stocké:', err);
      }
      consentOk = false;
    }
  }
  if (!consentOk) {
    return res.status(400).json({
      error: 'CONSENT_REQUIRED',
      message:
        'Merci de cocher la case de consentement, ou d’activer l’import automatique dans Profil → Imports automatiques : vous autorisez BienCouvert à traiter les documents PDF que vous partagez depuis une autre appli, pour détecter et analyser vos contrats.',
    });
  }

  const source =
    req.body?.source === 'android' ? 'android' : 'pwa';

  try {
    const files = (req.files || []) as Express.Multer.File[];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Aucun fichier PDF fourni (champ `files`)' });
    }
    const result = await importConnectorDocuments(prodDeps, {
      userId: req.user.id,
      userEmail: req.user.email,
      // Assureur inconnu d'avance : détecté dans le contenu du PDF
      // (option generic), sinon 'AUTRE' (migration 026).
      insurerCode: 'AUTRE',
      files: files.map((f) => ({ buffer: f.buffer, originalname: f.originalname, mimetype: f.mimetype })),
      recordConnection: false,
      source: `share:${source}`,
      generic: true,
    });
    const duplicates = result.skipped.filter((s) => s.reason.startsWith('Doublon')).length;
    res.status(202).json({ success: true, duplicates, ...result });
  } catch (err: any) {
    if (err instanceof ConnectorError) {
      return res.status(400).json({ error: err.code, message: err.message });
    }
    console.error('❌ [share] import:', err);
    res.status(500).json({ error: 'Server error', details: err?.message });
  }
});

export default router;
