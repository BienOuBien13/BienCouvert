// =============================================================================
// Routes /api/connectors/inapp — navigateur intégré (POC collecte MAIF)
// -----------------------------------------------------------------------------
// Montées AVANT /api/connectors (sinon la route /api/connectors/:code
// avalerait « inapp » comme un code assureur) et AVEC csrfMiddleware (tous
// les appels viennent de l'appli web authentifiée par cookie — même modèle
// que routes/connectors.ts). Feature flag CONNECTORS_ENABLED requis : c'est
// une connexion assistée à un espace assureur, validation DPO en attente
// (comme l'extension et les connecteurs).
//
// Deux routes :
// - POST /inventory : l'appli envoie la liste des documents vus dans
//   l'espace assureur ; le serveur enregistre l'inventaire (table
//   insurer_documents, migration 028) et rend pour chaque document son
//   statut — new (à envoyer), known (déjà là, ne pas renvoyer), updated
//   (nouvelle version, à envoyer). Le SHA-256 seul ne suffit pas : la clé
//   de déduplication est l'URL normalisée (url_hash), la version est
//   incrémentée quand le contenu change.
// - POST /import : import des PDF collectés — même pipeline que les
//   connecteurs (importConnectorDocuments, déduplication, rattachement à
//   la CG centrale, création du contrat). Garde-fou mono-assureur conservé
//   (insurerCode 'MAI01', pas d'option generic) : un document dont
//   l'assureur détecté diffère est ignoré avec une raison.
// - GET /inventory/:insurerCode : inventaire de l'utilisateur (lecture).
//
// Consentement (le serveur est source de vérité, même modèle que la route
// de partage) : l'import exige consent=true dans le formulaire OU le
// consentement permanent stocké (users.auto_import_consent, migration 027).
// Sans l'un ni l'autre : 400 CONSENT_REQUIRED. L'inventaire seul (sans
// envoi de fichier) n'exige pas de consentement : il ne fait qu'enregistrer
// des métadonnées de documents déjà visibles par l'utilisateur.
// =============================================================================

import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import multer from 'multer';
import { query } from '../db';
import { authMiddleware } from '../middleware/auth';
import { getConnector, importConnectorDocuments, isConnectorsEnabled } from '../connectors';
import type { ImportDeps } from '../connectors';
import { processUserCgAsync } from './cg';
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

/** Normalise une URL de document (même logique que l'extension) : sans elle,
 *  la même page vue avec ?utm_… ou ?session=… créerait deux entrées. */
export function normalizeDocumentUrl(raw: string): string {
  try {
    const url = new URL(raw);
    [...url.searchParams.keys()].forEach((k) => {
      if (/^(utm_|fbclid|gclid|mc_)/i.test(k)) url.searchParams.delete(k);
    });
    return url.toString();
  } catch {
    return raw;
  }
}

function urlHash(normalizedUrl: string): string {
  return crypto.createHash('sha256').update(normalizedUrl).digest('hex');
}

interface InventoryDocInput {
  url: string;
  fileName?: string | null;
  documentType?: string | null;
  title?: string | null;
  contractNumber?: string | null;
}

async function readStoredConsent(userId: number): Promise<boolean> {
  try {
    const stored = await query('SELECT auto_import_consent FROM users WHERE id = $1', [userId]);
    return stored.rows[0]?.auto_import_consent === true;
  } catch (err: any) {
    // Colonne absente (migration 027 non appliquée) : pas de consentement stocké.
    if (err?.code !== '42703') {
      console.error('❌ [inapp] lecture consentement stocké:', err);
    }
    return false;
  }
}

// --- Inventaire --------------------------------------------------------------

/**
 * POST /api/connectors/inapp/inventory
 * Corps JSON : { insurerCode, documents: [{ url, fileName, documentType,
 * title, contractNumber }] } (max 50 par appel).
 * Enregistre / met à jour l'inventaire et rend le statut de chaque
 * document : new | known | updated (+ versionNo).
 */
router.post('/inventory', authMiddleware, async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  const insurerCode = typeof req.body?.insurerCode === 'string'
    ? req.body.insurerCode.trim().toUpperCase()
    : '';
  if (insurerCode !== 'MAI01') {
    return res.status(400).json({
      error: 'UNKNOWN_INSURER',
      message: 'Le navigateur intégré ne prend en charge que MAIF pour le moment (pilote).',
    });
  }
  const docs = Array.isArray(req.body?.documents) ? req.body.documents as InventoryDocInput[] : [];
  if (docs.length === 0) {
    return res.status(400).json({ error: 'Aucun document fourni' });
  }
  if (docs.length > 50) {
    return res.status(400).json({ error: '50 documents maximum par inventaire' });
  }
  try {
    const entries: any[] = [];
    let counts = { new: 0, known: 0, updated: 0 };
    for (const doc of docs) {
      const rawUrl = typeof doc.url === 'string' ? doc.url : '';
      if (!rawUrl) continue;
      const normalized = normalizeDocumentUrl(rawUrl);
      const hash = urlHash(normalized);
      const existing = await query(
        `SELECT id, sha256, version_no FROM insurer_documents
          WHERE user_id = $1 AND url_hash = $2`,
        [req.user.id, hash]
      );
      if (existing.rows.length === 0) {
        const inserted = await query(
          `INSERT INTO insurer_documents
             (user_id, insurer_code, contract_number, document_url, url_hash,
              file_name, document_type, title, status, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'new', 'inapp:mai01')
           RETURNING id, version_no`,
          [
            req.user.id,
            insurerCode,
            doc.contractNumber || null,
            normalized,
            hash,
            doc.fileName ? doc.fileName.slice(0, 255) : null,
            (doc.documentType || 'AUTRE').slice(0, 32),
            doc.title ? doc.title.slice(0, 500) : null,
          ]
        );
        counts.new++;
        entries.push({
          url: normalized,
          urlHash: hash,
          fileName: doc.fileName || null,
          documentType: doc.documentType || 'AUTRE',
          title: doc.title || null,
          contractNumber: doc.contractNumber || null,
          status: 'new',
          versionNo: inserted.rows[0]?.version_no ?? 1,
        });
      } else {
        // Document déjà inventorié : on met à jour la date de dernière vue.
        // Le statut 'updated' (nouvelle version) est décidé à l'import,
        // quand le SHA-256 du contenu est connu — l'inventaire seul ne
        // connaît que l'URL, pas le contenu.
        await query(
          `UPDATE insurer_documents SET last_seen_at = NOW() WHERE id = $1`,
          [existing.rows[0].id]
        );
        counts.known++;
        entries.push({
          url: normalized,
          urlHash: hash,
          fileName: doc.fileName || null,
          documentType: doc.documentType || 'AUTRE',
          title: doc.title || null,
          contractNumber: doc.contractNumber || null,
          status: 'known',
          versionNo: existing.rows[0].version_no,
        });
      }
    }
    res.json({ insurerCode, entries, counts });
  } catch (err: any) {
    if (err?.code === '42P01') {
      return res.status(503).json({
        error: 'INSURER_DOCS_NOT_INITIALIZED',
        message: 'Table d’inventaire non créée (migration 028 à appliquer).',
      });
    }
    console.error('❌ [inapp] inventory:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/connectors/inapp/inventory/:insurerCode
 * Inventaire de l'utilisateur pour un assureur (100 derniers, triés par
 * dernière vue décroissante).
 */
router.get('/inventory/:insurerCode', authMiddleware, async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  const insurerCode = (req.params.insurerCode || '').trim().toUpperCase();
  try {
    const result = await query(
      `SELECT document_url AS url, url_hash AS "urlHash", file_name AS "fileName",
              document_type AS "documentType", title, contract_number AS "contractNumber",
              issued_date AS "issuedDate", retrieved_at AS "retrievedAt",
              sha256, version_no AS "versionNo", status,
              first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt"
         FROM insurer_documents
        WHERE user_id = $1 AND insurer_code = $2
        ORDER BY last_seen_at DESC LIMIT 100`,
      [req.user.id, insurerCode]
    );
    res.json({ insurerCode, entries: result.rows });
  } catch (err: any) {
    if (err?.code === '42P01') {
      return res.status(503).json({
        error: 'INSURER_DOCS_NOT_INITIALIZED',
        message: 'Table d’inventaire non créée (migration 028 à appliquer).',
      });
    }
    console.error('❌ [inapp] inventory GET:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// --- Import ------------------------------------------------------------------

/**
 * POST /api/connectors/inapp/import
 * Import des PDF collectés par le navigateur intégré (multipart `files`,
 * max 10, 4 Mo). Corps : consent ('true' si la case a été cochée),
 * insurerCode ('MAI01'). Réponse 202 : traitement asynchrone.
 * Après un import réussi, l'inventaire est mis à jour (sha256, version,
 * user_cg_id / policy_id) — c'est là que 'updated' est décidé : même
 * url_hash avec un sha256 différent → version_no + 1, previous_sha256
 * conservé ; même sha256 → 'known', pas de ré-import.
 */
router.post('/import', authMiddleware, upload.array('files', 10), async (req: any, res: Response) => {
  if (!requireConnectorsEnabled(req, res)) return;
  const consent = req.body?.consent === 'true' || req.body?.consent === true;
  let consentOk = consent;
  if (!consentOk) consentOk = await readStoredConsent(req.user.id);
  if (!consentOk) {
    return res.status(400).json({
      error: 'CONSENT_REQUIRED',
      message:
        'Merci de cocher la case de consentement, ou d’activer l’import automatique dans Profil → Imports automatiques : vous autorisez BienCouvert à explorer votre espace MAIF et à traiter vos documents d’assurance.',
    });
  }
  const insurerCode = typeof req.body?.insurerCode === 'string'
    ? req.body.insurerCode.trim().toUpperCase()
    : 'MAI01';
  if (insurerCode !== 'MAI01') {
    return res.status(400).json({
      error: 'UNKNOWN_INSURER',
      message: 'Le navigateur intégré ne prend en charge que MAIF pour le moment (pilote).',
    });
  }
  // Le connecteur doit exister dans le registre (MAI01, pilote).
  try {
    getConnector(insurerCode);
  } catch (err: any) {
    return res.status(400).json({ error: err?.code || 'UNKNOWN_INSURER', message: err?.message });
  }

  try {
    const files = (req.files || []) as Express.Multer.File[];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Aucun fichier PDF fourni (champ `files`)' });
    }
    const result = await importConnectorDocuments(prodDeps, {
      userId: req.user.id,
      userEmail: req.user.email,
      insurerCode,
      files: files.map((f) => ({ buffer: f.buffer, originalname: f.originalname, mimetype: f.mimetype })),
      recordConnection: true,
      source: 'inapp:mai01',
    });
    // Mise à jour de l'inventaire avec le résultat de l'import (v0.2.1 :
    // ImportResult expose désormais le SHA-256 — la version est décidée
    // ici : même ligne (rapprochée par fileName, le front envoie les
    // fichiers dans le même ordre que l'inventaire) avec un SHA-256
    // différent → version_no + 1, previous_sha256 conservé, statut
    // 'updated' ; même SHA-256 → 'known').
    for (const imported of result.imported) {
      try {
        const row = await query(
          `SELECT id, sha256, version_no FROM insurer_documents
            WHERE user_id = $1 AND insurer_code = $2 AND file_name = $3
            ORDER BY last_seen_at DESC LIMIT 1`,
          [req.user.id, insurerCode, imported.fileName]
        );
        if (row.rows.length === 0) continue;
        const prev = row.rows[0];
        if (imported.sha256 && prev.sha256 && imported.sha256 !== prev.sha256) {
          await query(
            `UPDATE insurer_documents
                SET previous_sha256 = $2, sha256 = $3, version_no = version_no + 1,
                    status = 'updated', retrieved_at = NOW(), last_seen_at = NOW(),
                    user_cg_id = $4, policy_id = $5
              WHERE id = $1`,
            [prev.id, prev.sha256, imported.sha256, imported.userCgId ?? null, imported.policyId ?? null]
          );
        } else {
          await query(
            `UPDATE insurer_documents
                SET retrieved_at = NOW(), last_seen_at = NOW(),
                    status = 'known', sha256 = COALESCE($2, sha256),
                    user_cg_id = $3, policy_id = $4
              WHERE id = $1`,
            [prev.id, imported.sha256 ?? null, imported.userCgId ?? null, imported.policyId ?? null]
          );
        }
      } catch (e) {
        console.error('❌ [inapp] mise à jour inventaire:', (e as any)?.message || e);
      }
    }
    const duplicates = result.skipped.filter((s) => s.reason.startsWith('Doublon')).length;
    res.status(202).json({ success: true, duplicates, ...result });
  } catch (err: any) {
    if (err instanceof ConnectorError) {
      return res.status(400).json({ error: err.code, message: err.message });
    }
    console.error('❌ [inapp] import:', err);
    res.status(500).json({ error: 'Server error', details: err?.message });
  }
});

export default router;
