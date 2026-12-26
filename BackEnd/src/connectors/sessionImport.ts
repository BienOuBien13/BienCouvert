// =============================================================================
// Connecteurs assureurs — import d'une session (documents déposés par l'user)
// -----------------------------------------------------------------------------
// Flux v1 (« connexion assistée ») :
//   1. L'utilisateur s'est connecté lui-même sur le site de l'assureur
//      (mot de passe jamais vu ni stocké par BienCouvert).
//   2. Il a téléchargé ses documents (CP, attestations…) et les dépose ici.
//   3. Chaque PDF est classifié automatiquement (assureur, type, nature,
//      n° de contrat, formule, dates) puis :
//      - CG : DÉDUPLICATION contre la base centrale — une CG déjà présente
//        dans central_cg n'est PAS ré-ingérée : le contrat de l'utilisateur
//        est rattaché à la CG existante (policies.central_cg_id).
//      - Document personnel (CP, attestation…) : déduplication contre les
//        documents déjà importés par CE utilisateur (même assureur, type,
//        nature, n° de contrat) — pas de doublon dans user_cg.
//      - Les autres documents rejoignent le pipeline d'ingestion existant
//        (user_cg → extraction → embeddings → Vision → faits → formules).
//   4. Pour chaque document, le contrat correspondant est créé (ou retrouvé)
//      dans le portefeuille de l'utilisateur (policies, user_id du JWT —
//      jamais un autre utilisateur) : l'utilisateur n'a plus à l'ajouter
//      à la main. Limite de 10 contrats respectée.
//   5. La connexion est enregistrée (SANS identifiant) pour affichage et
//      révocation ; la table insurer_connections (migration 016) est créée
//      automatiquement au premier import si elle n'existe pas encore.
//
// Dépendances injectables (tests) : en production, `query` vient de ../db et
// `runPipeline` est `processUserCgAsync` (routes/cg.ts, exporté).
// =============================================================================

import { createHash } from 'crypto';
import { classifyDocumentText } from './documentClassifier';
import { ConnectorError } from './types';
import type { DocumentClassification } from './types';

export interface ConnectorFileInput {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  /**
   * URL d'origine du document (extension navigateur / navigateur intégré).
   * Sert à alimenter l'inventaire insurer_documents (clé url_hash) : sans
   * elle, le versionnement par URL est impossible et l'inventaire n'est
   * pas mis à jour (l'import lui-même n'en dépend pas).
   */
  sourceUrl?: string | null;
}

export interface ImportedDocument {
  fileName: string;
  /** Id user_cg créé, ou l'id existant en cas de doublon personnel, ou null si le document a été rattaché sans user_cg (CG déjà en base centrale). */
  userCgId: number | null;
  classification: DocumentClassification;
  /** true quand le document n'a pas été ré-importé (déjà présent). */
  alreadyPresent?: boolean;
  /** D'où vient le document déjà présent. */
  alreadyPresentKind?: 'central_cg' | 'user_cg';
  /** CG centrale rattachée (cas alreadyPresentKind === 'central_cg'). */
  centralCgId?: number | null;
  /** user_cg déjà existant (cas alreadyPresentKind === 'user_cg'). */
  duplicateOfUserCgId?: number | null;
  /** Contrat du portefeuille (créé par cet import, ou déjà existant). */
  policyId?: number | null;
  /** true si le contrat vient d'être créé par cet import. */
  policyCreated?: boolean;
  /** Raison pour laquelle aucun contrat n'a été créé (ex. limite de 10 atteinte). */
  policyNote?: string | null;
  /**
   * SHA-256 du contenu (NOUVEAU, v0.2.1) : permet aux appelants (route
   * inapp, route extension) de mettre à jour l'inventaire
   * insurer_documents — version_no + 1 quand le contenu change pour la
   * même URL — sans re-lire le fichier. Sans lui, `updated` n'était
   * jamais émis (voir routes/inapp.ts).
   */
  sha256?: string | null;
  /** URL d'origine, telle que fournie par l'appelant (inventaire). */
  sourceUrl?: string | null;
}

export interface SkippedDocument {
  fileName: string;
  reason: string;
}

export interface ImportResult {
  insurerCode: string;
  imported: ImportedDocument[];
  skipped: SkippedDocument[];
  /**
   * true quand le plafond automatique du jour a été atteint pendant cet
   * import (certains fichiers sont en `skipped` avec la raison quota) :
   * l'appelant (extension) doit s'arrêter jusqu'à demain.
   */
  quotaHit?: boolean;
}

export interface ImportDeps {
  query: (text: string, params?: any[]) => Promise<{ rows: any[] }>;
  runPipeline: (cgId: number, base64Pdf: string, insuranceTypeName: string, userId: number | null) => Promise<void>;
  extractText: (buffer: Buffer) => Promise<string>;
}

export interface ImportOptions {
  userId: number;
  userEmail: string;
  insurerCode: string;
  files: ConnectorFileInput[];
  /** Laisser l'import créer la fiche de connexion (défaut : oui). */
  recordConnection?: boolean;
  /** Provenance tracée dans les métadonnées (défaut : `connector:<code>`). */
  source?: string;
  /**
   * Import générique (partage mobile PWA/Android) : l'assureur n'est pas
   * connu d'avance — il est détecté dans le contenu du PDF (sinon 'AUTRE',
   * migration 026). Le garde-fou « mauvais assureur » est désactivé dans ce
   * mode : il n'y a pas de code attendu à comparer. Ne pas utiliser pour les
   * connecteurs mono-assureur (MAIF, AXA), où le garde-fou doit rester actif.
   */
  generic?: boolean;
}

const MAX_FILES = 10;
const MAX_POLICIES_PER_USER = 10;
/**
 * Plafond automatique journalier (v0.2.1, garde-fou quota Gemini gratuit :
 * 1 000 embeddings/jour partagés avec l'ingestion centrale). Ne s'applique
 * qu'aux sources automatiques (extension `:auto`, navigateur intégré) :
 * un envoi manuel explicite n'est jamais plafonné. Les documents déjà
 * présents (déduplication) ne comptent pas — seuls les nouveaux documents
 * (pipeline = coût embeddings + Vision) consomment le plafond.
 */
const DAILY_AUTO_FILE_CAP = 10;
/** Une source est-elle automatique (plafonnée) ? */
function isAutoSource(source: string | undefined): boolean {
  const s = source ?? '';
  return s.endsWith(':auto') || s === 'inapp:mai01';
}

function isPdf(file: ConnectorFileInput): boolean {
  return file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname);
}

/**
 * Empreinte du contenu d'un document : texte normalisé (minuscules, seuls les
 * caractères alphanumériques sont gardés, début du document) haché en SHA-256.
 * Deux PDF de la même CG (même version, téléchargés au même endroit) donnent
 * la même empreinte ; deux CG différentes ne la partagent pas (titre et
 * références diffèrent dès les premières pages). Un faux négatif (empreinte
 * différente à cause d'une extraction légèrement différente) est sans danger :
 * le document est alors simplement importé normalement.
 */
export function textFingerprint(text: string): string {
  const normalized = (text || '').toLowerCase().replace(/[^a-z0-9à-ÿ]/g, '').slice(0, 6000);
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** Empreinte du début du document (comparaison avec la page 1 d'une CG centrale). */
export function textHeadFingerprint(text: string): string {
  const normalized = (text || '').toLowerCase().replace(/[^a-z0-9à-ÿ]/g, '').slice(0, 1500);
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/** « 432,10 € » → 432.1 ; illisible → null. */
export function parsePremium(premium: string | null): number | null {
  if (!premium) return null;
  const cleaned = premium.replace(/[€\s ]/g, '').replace(',', '.');
  const value = parseFloat(cleaned);
  return Number.isFinite(value) ? value : null;
}

/** Garde une date ISO AAAA-MM-JJ, sinon null. */
export function validIsoDate(value: string | null): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  return value;
}

/**
 * Crée la table insurer_connections (migration 016) si elle n'existe pas.
 * Best-effort : en cas d'échec, l'import continue (la connexion ne sera
 * simplement pas tracée). Évite d'avoir à passer par la console SQL Neon.
 */
async function ensureInsurerConnectionsTable(deps: ImportDeps): Promise<void> {
  try {
    await deps.query(`
      CREATE TABLE IF NOT EXISTS insurer_connections (
        id            SERIAL PRIMARY KEY,
        user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        insurer_code  VARCHAR(20) NOT NULL,
        status        VARCHAR(20) NOT NULL DEFAULT 'active',
        last_sync_at  TIMESTAMPTZ,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        revoked_at    TIMESTAMPTZ
      )
    `);
    await deps.query(`CREATE INDEX IF NOT EXISTS idx_insurer_connections_user ON insurer_connections(user_id)`);
    await deps.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_insurer_connections_active
      ON insurer_connections(user_id, insurer_code) WHERE status = 'active'`);
  } catch (err: any) {
    console.warn('⚠️ [connectors] table insurer_connections non créée :', err?.message);
  }
}

/**
 * Retrouve une CG déjà présente dans la base centrale (même assureur, même
 * type, nature CG) en comparant l'empreinte du contenu. Retourne l'id
 * central_cg, ou null si la CG n'est pas encore en base.
 */
async function findCentralCg(
  deps: ImportDeps,
  insurerCode: string,
  insuranceTypeCode: string,
  text: string
): Promise<number | null> {
  const fullFp = textFingerprint(text);
  const headFp = textHeadFingerprint(text);
  const result = await deps.query(
    `SELECT c.id, c.content_text, p.content_text AS page_text
     FROM central_cg c
     LEFT JOIN central_cg_pages p ON p.central_cg_id = c.id AND p.page_number = 1
     WHERE c.insurer_code = $1 AND c.insurance_type_code = $2
       AND c.document_type_code = 'CG' AND c.status = 'active'`,
    [insurerCode, insuranceTypeCode]
  );
  for (const row of result.rows) {
    if (row.content_text && textFingerprint(row.content_text) === fullFp) return row.id as number;
    if (row.page_text && textHeadFingerprint(row.page_text) === headFp) return row.id as number;
  }
  return null;
}

/**
 * Retrouve un document personnel déjà importé par CET utilisateur (même
 * assureur, type, nature, n° de contrat). Retourne l'id user_cg, ou null.
 */
async function findDuplicateUserCg(
  deps: ImportDeps,
  ownerEmail: string,
  insurerCode: string,
  insuranceTypeCode: string,
  documentType: string,
  contractNumber: string | null
): Promise<number | null> {
  if (!contractNumber) return null;
  const result = await deps.query(
    `SELECT id FROM user_cg
     WHERE owner = $1 AND insurer_code = $2 AND insurance_type_code = $3
       AND document_type_code = $4 AND detail = $5 AND status = 'active'
     ORDER BY created_at DESC LIMIT 1`,
    [ownerEmail, insurerCode, insuranceTypeCode, documentType, `Contrat ${contractNumber}`]
  );
  return result.rows.length > 0 ? (result.rows[0].id as number) : null;
}

interface PolicyLink {
  policyId: number | null;
  created: boolean;
  note: string | null;
}

/**
 * Retrouve le contrat de l'utilisateur dans son portefeuille (même assureur,
 * type, et n° de contrat ou document rattaché), ou le crée. Le contrat est
 * toujours rattaché à l'utilisateur qui fait l'import (user_id du JWT).
 * Si le contrat existe déjà mais sans le lien vers le document, le lien est
 * complété. La limite de 10 contrats est respectée (comme POST /api/policies).
 */
async function findOrCreatePolicy(
  deps: ImportDeps,
  opts: ImportOptions,
  classification: DocumentClassification,
  links: { userCgId: number | null; centralCgId: number | null }
): Promise<PolicyLink> {
  const insurerCode = classification.insurerCode || opts.insurerCode;
  const insuranceTypeCode = classification.insuranceTypeCode;
  if (!insuranceTypeCode) {
    return {
      policyId: null,
      created: false,
      note: 'Type de contrat non détecté — ajoutez le contrat manuellement depuis le portefeuille.',
    };
  }
  const contractNumber = classification.contractNumber || null;

  const existing = await deps.query(
    `SELECT id, central_cg_id, user_cg_id FROM policies
     WHERE user_id = $1 AND insurer_code = $2 AND insurance_type_code = $3 AND status <> 'cancelled'
       AND (policy_number = $4 OR user_cg_id = $5 OR central_cg_id = $6)
     ORDER BY created_at DESC LIMIT 1`,
    [opts.userId, insurerCode, insuranceTypeCode, contractNumber, links.userCgId, links.centralCgId]
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    const updates: string[] = [];
    const params: any[] = [row.id];
    if (links.centralCgId && !row.central_cg_id) {
      params.push(links.centralCgId);
      updates.push(`central_cg_id = $${params.length}`);
    }
    if (links.userCgId && !row.user_cg_id) {
      params.push(links.userCgId);
      updates.push(`user_cg_id = $${params.length}`);
    }
    if (updates.length > 0) {
      await deps.query(
        `UPDATE policies SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $1`,
        params
      );
    }
    return { policyId: row.id as number, created: false, note: null };
  }

  const count = await deps.query(
    `SELECT COUNT(*) AS cnt FROM policies WHERE user_id = $1 AND status <> 'cancelled'`,
    [opts.userId]
  );
  const current = parseInt(count.rows[0]?.cnt ?? '0', 10);
  if (current >= MAX_POLICIES_PER_USER) {
    return {
      policyId: null,
      created: false,
      note: `Limite de ${MAX_POLICIES_PER_USER} contrats atteinte dans votre portefeuille — supprimez un ancien contrat pour ajouter celui-ci.`,
    };
  }

  const name =
    [classification.insurerName, classification.insuranceTypeLabel].filter(Boolean).join(' — ') ||
    'Contrat importé';
  const inserted = await deps.query(
    `INSERT INTO policies (user_id, insurer_code, insurance_type_code, central_cg_id, user_cg_id,
       policy_number, premium, start_date, end_date, status, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10)
     RETURNING id`,
    [
      opts.userId,
      insurerCode,
      insuranceTypeCode,
      links.centralCgId,
      links.userCgId,
      contractNumber,
      parsePremium(classification.premium),
      validIsoDate(classification.startDate),
      validIsoDate(classification.endDate),
      JSON.stringify({
        name,
        formula: classification.formula,
        source: `connector:${opts.insurerCode.toLowerCase()}`,
        auto_created: true,
        needs_review: classification.confidence < 0.5,
        contract_number: contractNumber,
      }),
    ]
  );
  const policyId = inserted.rows[0]?.id as number | undefined;
  if (!policyId) {
    return {
      policyId: null,
      created: false,
      note: 'Le contrat n’a pas pu être créé automatiquement — ajoutez-le depuis le portefeuille.',
    };
  }
  return { policyId, created: true, note: null };
}

async function insertUserCg(
  deps: ImportDeps,
  opts: ImportOptions,
  file: ConnectorFileInput,
  classification: DocumentClassification,
  sha256: string
): Promise<number> {
  const insuranceTypeCode = classification.insuranceTypeCode || 'AUT01';
  const typeLabel = classification.insuranceTypeLabel || classification.insuranceTypeCode || 'Contrat';
  const result = await deps.query(
    `INSERT INTO user_cg (
      insurer_code, insurance_type_code, insurance_sub_type_code,
      document_type_code, version, type, detail, url,
      owner, target_filename, status, metadata, pdf_base64, vectorization_status
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'extracting')
    RETURNING id`,
    [
      classification.insurerCode || opts.insurerCode,
      insuranceTypeCode,
      null,
      classification.documentType,
      '001',
      classification.documentType,
      classification.contractNumber ? `Contrat ${classification.contractNumber}` : null,
      null,
      opts.userEmail,
      file.originalname,
      'active',
      JSON.stringify({
        insurer_name: classification.insurerName,
        insurance_type_name: typeLabel,
        source: opts.source ?? `connector:${opts.insurerCode.toLowerCase()}`,
        sha256,
        uploaded_at: new Date().toISOString(),
        classification: {
          confidence: classification.confidence,
          reasons: classification.reasons,
          formula: classification.formula,
          contractNumber: classification.contractNumber,
          startDate: classification.startDate,
          endDate: classification.endDate,
          premium: classification.premium,
        },
      }),
      file.buffer.toString('base64'),
    ]
  );
  return result.rows[0].id as number;
}

/**
 * Alimente l'inventaire insurer_documents (migration 028, v0.2.1).
 * Clé : (user_id, url_hash) — l'URL normalisée, pas le SHA-256 : deux
 * versions d'un même document ont des contenus légèrement différents
 * (nouvelle date d'émission, régénération) mais la même URL.
 *   - URL jamais vue → version 1, statut 'new'.
 *   - Même URL, SHA-256 différent → version_no + 1, previous_sha256
 *     conservé, statut 'updated' (c'est ici que 'updated' est décidé).
 *   - Même URL, même SHA-256 → statut 'known', dates de vue mises à jour.
 * Best-effort (table absente si migration 028 non appliquée, ou URL non
 * fournie par l'appelant) : l'inventaire ne fait jamais échouer l'import.
 */
async function recordInsurerDocument(
  deps: ImportDeps,
  opts: { userId: number; insurerCode: string; source?: string },
  doc: {
    sourceUrl: string | null | undefined;
    fileName: string;
    documentType: string;
    title?: string | null;
    contractNumber?: string | null;
    sha256: string | null;
    fileSize?: number | null;
    userCgId: number | null;
    policyId: number | null;
  }
): Promise<void> {
  const rawUrl = (doc.sourceUrl || '').trim();
  if (!rawUrl) return;
  try {
    const urlHash = createHash('sha256').update(rawUrl, 'utf8').digest('hex');
    const existing = await deps.query(
      `SELECT id, sha256, version_no FROM insurer_documents WHERE user_id = $1 AND url_hash = $2`,
      [opts.userId, urlHash]
    );
    if (existing.rows.length === 0) {
      await deps.query(
        `INSERT INTO insurer_documents
           (user_id, insurer_code, contract_number, document_url, url_hash,
            file_name, document_type, title, sha256, file_size, version_no, status, source, user_cg_id, policy_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1, 'new', $11, $12, $13)`,
        [
          opts.userId,
          opts.insurerCode,
          doc.contractNumber ?? null,
          rawUrl,
          urlHash,
          doc.fileName.slice(0, 255),
          (doc.documentType || 'AUTRE').slice(0, 32),
          doc.title ? doc.title.slice(0, 500) : null,
          doc.sha256 ?? null,
          doc.fileSize ?? null,
          opts.source ?? `extension:${opts.insurerCode.toLowerCase()}`,
          doc.userCgId ?? null,
          doc.policyId ?? null,
        ]
      );
      return;
    }
    const prev = existing.rows[0];
    if (doc.sha256 && prev.sha256 && doc.sha256 !== prev.sha256) {
      await deps.query(
        `UPDATE insurer_documents
            SET previous_sha256 = $2, sha256 = $3, version_no = version_no + 1,
                status = 'updated', retrieved_at = NOW(), last_seen_at = NOW(),
                file_size = $4, user_cg_id = $5, policy_id = $6
          WHERE id = $1`,
        [prev.id, prev.sha256, doc.sha256, doc.fileSize ?? null, doc.userCgId ?? null, doc.policyId ?? null]
      );
    } else {
      await deps.query(
        `UPDATE insurer_documents
            SET last_seen_at = NOW(), retrieved_at = NOW(), status = 'known',
                sha256 = COALESCE($2, sha256), file_size = COALESCE($3, file_size),
                user_cg_id = COALESCE($4, user_cg_id), policy_id = COALESCE($5, policy_id)
          WHERE id = $1`,
        [prev.id, doc.sha256 ?? null, doc.fileSize ?? null, doc.userCgId ?? null, doc.policyId ?? null]
      );
    }
  } catch (err: any) {
    console.warn('⚠️ [connectors] inventaire non mis à jour :', err?.message);
  }
}

/**
 * Enregistre la connexion (sans identifiant). Best-effort : si la table
 * insurer_connections n'existe pas encore (migration 016 non appliquée),
 * l'import continue — un avertissement est journalisé.
 */
async function recordConnectionBestEffort(
  deps: ImportDeps,
  userId: number,
  insurerCode: string
): Promise<void> {
  try {
    const existing = await deps.query(
      `SELECT id FROM insurer_connections WHERE user_id = $1 AND insurer_code = $2 AND status = 'active' LIMIT 1`,
      [userId, insurerCode]
    );
    if (existing.rows.length > 0) {
      await deps.query(
        `UPDATE insurer_connections SET last_sync_at = NOW() WHERE id = $1`,
        [existing.rows[0].id]
      );
    } else {
      await deps.query(
        `INSERT INTO insurer_connections (user_id, insurer_code, status, last_sync_at) VALUES ($1, $2, 'active', NOW())`,
        [userId, insurerCode]
      );
    }
  } catch (err: any) {
    // Table absente (migration 016 non appliquée) : on ne bloque pas l'import.
    console.warn(`⚠️ [connectors] connexion non enregistrée (${insurerCode}) :`, err?.message);
  }
}

/** Crée (ou retrouve) le contrat du portefeuille, sans jamais faire échouer l'import. */
async function linkPolicySafe(
  deps: ImportDeps,
  opts: ImportOptions,
  classification: DocumentClassification,
  links: { userCgId: number | null; centralCgId: number | null }
): Promise<PolicyLink> {
  try {
    return await findOrCreatePolicy(deps, opts, classification, links);
  } catch (err: any) {
    console.error('❌ [connectors] création du contrat :', err?.message || err);
    return {
      policyId: null,
      created: false,
      note: 'Le contrat n’a pas pu être créé automatiquement — ajoutez-le depuis le portefeuille.',
    };
  }
}

/**
 * Importe les documents déposés après connexion assistée.
 * Ne lève pas d'exception globale : chaque fichier en échec est listé dans
 * `skipped` avec sa raison.
 */
export async function importConnectorDocuments(deps: ImportDeps, opts: ImportOptions): Promise<ImportResult> {
  if (!opts.files || opts.files.length === 0) {
    throw new ConnectorError('IMPORT_FAILED', 'Aucun document fourni');
  }
  if (opts.files.length > MAX_FILES) {
    throw new ConnectorError('IMPORT_FAILED', `Maximum ${MAX_FILES} documents par import`);
  }

  // Migration 016 auto-appliquée au premier import (best-effort).
  await ensureInsurerConnectionsTable(deps);

  // Plafond automatique du jour (v0.2.1) : combien de nouveaux documents
  // cet utilisateur a-t-il déjà importés automatiquement aujourd'hui ?
  // (user_cg créés aujourd'hui avec une source automatique — les doublons
  // et les rattachements à la base centrale ne coûtent rien et ne comptent pas.)
  const autoCapped = isAutoSource(opts.source);
  let autoUsedToday = 0;
  let quotaHit = false;
  if (autoCapped) {
    try {
      const counted = await deps.query(
        `SELECT COUNT(*) AS cnt FROM user_cg
          WHERE owner = $1 AND created_at >= CURRENT_DATE
            AND (metadata->>'source' LIKE '%:auto' OR metadata->>'source' = 'inapp:mai01')`,
        [opts.userEmail]
      );
      autoUsedToday = parseInt(counted.rows[0]?.cnt ?? '0', 10);
    } catch {
      autoUsedToday = 0; // compteur indisponible : on n'applique pas le plafond à l'aveugle
    }
  }

  const imported: ImportedDocument[] = [];
  const skipped: SkippedDocument[] = [];

  for (const file of opts.files) {
    try {
      if (!isPdf(file)) {
        skipped.push({ fileName: file.originalname, reason: 'Seuls les fichiers PDF sont acceptés' });
        continue;
      }
      // Déduplication par hash (connecteur manuel + extension v0.1) : un PDF
      // déjà importé par cet utilisateur n'est jamais ré-ingéré.
      const sha256 = createHash('sha256').update(file.buffer).digest('hex');
      const existing = await deps.query(
        `SELECT id FROM user_cg WHERE owner = $1 AND metadata->>'sha256' = $2 LIMIT 1`,
        [opts.userEmail, sha256]
      );
      if (existing.rows.length > 0) {
        skipped.push({
          fileName: file.originalname,
          reason: `Doublon : document déjà importé (user_cg #${existing.rows[0].id})`,
        });
        continue;
      }

      const text = await deps.extractText(file.buffer).catch(() => '');
      const classification = classifyDocumentText(text || '', file.originalname);

      // Garde-fou : un document d'un autre assureur, détecté avec confiance,
      // n'est pas importé sous le mauvais assureur.
      if (
        !opts.generic &&
        classification.insurerCode &&
        classification.insurerCode !== opts.insurerCode &&
        classification.confidence >= 0.5
      ) {
        skipped.push({
          fileName: file.originalname,
          reason: `Document détecté comme ${classification.insurerName} (${classification.insurerCode}), pas ${opts.insurerCode} — déposez-le via le connecteur ${classification.insurerName}`,
        });
        continue;
      }

      const insurerCode = classification.insurerCode || opts.insurerCode;
      const insuranceTypeCode = classification.insuranceTypeCode || 'AUT01';

      // 1. CG déjà présente dans la base centrale → pas de ré-ingestion,
      //    on rattache le contrat à la CG existante.
      if (classification.documentType === 'CG' && classification.insuranceTypeCode) {
        const centralId = await findCentralCg(deps, insurerCode, classification.insuranceTypeCode, text || '').catch(
          () => null
        );
        if (centralId) {
          const policy = await linkPolicySafe(deps, opts, classification, {
            userCgId: null,
            centralCgId: centralId,
          });
          imported.push({
            fileName: file.originalname,
            userCgId: null,
            classification,
            alreadyPresent: true,
            alreadyPresentKind: 'central_cg',
            centralCgId: centralId,
            policyId: policy.policyId,
            policyCreated: policy.created,
            policyNote: policy.note,
            sha256,
            sourceUrl: file.sourceUrl ?? null,
          });
          await recordInsurerDocument(
            deps,
            { userId: opts.userId, insurerCode, source: opts.source },
            {
              sourceUrl: file.sourceUrl ?? null,
              fileName: file.originalname,
              documentType: classification.documentType,
              title: classification.insuranceTypeLabel,
              contractNumber: classification.contractNumber,
              sha256,
              fileSize: file.buffer.length,
              userCgId: null,
              policyId: policy.policyId,
            }
          );
          continue;
        }
      }

      // 2. Document personnel déjà importé par cet utilisateur → pas de doublon.
      if (classification.contractNumber) {
        const dupId = await findDuplicateUserCg(
          deps,
          opts.userEmail,
          insurerCode,
          insuranceTypeCode,
          classification.documentType,
          classification.contractNumber
        ).catch(() => null);
        if (dupId) {
          const policy = await linkPolicySafe(deps, opts, classification, {
            userCgId: dupId,
            centralCgId: null,
          });
          imported.push({
            fileName: file.originalname,
            userCgId: dupId,
            classification,
            alreadyPresent: true,
            alreadyPresentKind: 'user_cg',
            duplicateOfUserCgId: dupId,
            policyId: policy.policyId,
            policyCreated: policy.created,
            policyNote: policy.note,
            sha256,
            sourceUrl: file.sourceUrl ?? null,
          });
          await recordInsurerDocument(
            deps,
            { userId: opts.userId, insurerCode, source: opts.source },
            {
              sourceUrl: file.sourceUrl ?? null,
              fileName: file.originalname,
              documentType: classification.documentType,
              title: classification.insuranceTypeLabel,
              contractNumber: classification.contractNumber,
              sha256,
              fileSize: file.buffer.length,
              userCgId: dupId,
              policyId: policy.policyId,
            }
          );
          continue;
        }
      }

      // Plafond automatique du jour (v0.2.1) : au-delà de DAILY_AUTO_FILE_CAP
      // nouveaux documents, on reporte à demain au lieu de saturer le quota
      // Gemini gratuit (embeddings 1 000 req/jour, partagé avec l'ingestion
      // centrale). Les doublons et rattachements ci-dessus ne comptent pas.
      if (autoCapped && autoUsedToday >= DAILY_AUTO_FILE_CAP) {
        quotaHit = true;
        skipped.push({
          fileName: file.originalname,
          reason: `Quota automatique du jour atteint (${DAILY_AUTO_FILE_CAP} documents/jour) — le document sera repris demain.`,
        });
        continue;
      }

      // 3. Nouveau document : insertion + pipeline, puis création du contrat.
      const userCgId = await insertUserCg(deps, opts, file, classification, sha256);
      autoUsedToday++;
      // Pipeline existant (extraction → embeddings → Vision → faits), en
      // arrière-plan : on ne bloque pas la réponse sur le traitement.
      deps
        .runPipeline(userCgId, file.buffer.toString('base64'), classification.insuranceTypeLabel || 'Contrat', opts.userId)
        .catch((err) => console.error(`❌ [connectors] pipeline user_cg ${userCgId}:`, err?.message || err));
      const policy = await linkPolicySafe(deps, opts, classification, {
        userCgId,
        centralCgId: null,
      });
      imported.push({
        fileName: file.originalname,
        userCgId,
        classification,
        policyId: policy.policyId,
        policyCreated: policy.created,
        policyNote: policy.note,
        sha256,
        sourceUrl: file.sourceUrl ?? null,
      });
      await recordInsurerDocument(
        deps,
        { userId: opts.userId, insurerCode, source: opts.source },
        {
          sourceUrl: file.sourceUrl ?? null,
          fileName: file.originalname,
          documentType: classification.documentType,
          title: classification.insuranceTypeLabel,
          contractNumber: classification.contractNumber,
          sha256,
          fileSize: file.buffer.length,
          userCgId,
          policyId: policy.policyId,
        }
      );
    } catch (err: any) {
      skipped.push({ fileName: file.originalname, reason: err?.message || 'Erreur inconnue' });
    }
  }

  if (imported.length > 0 && opts.recordConnection !== false) {
    await recordConnectionBestEffort(deps, opts.userId, opts.insurerCode);
  }

  return { insurerCode: opts.insurerCode, imported, skipped, quotaHit };
}
