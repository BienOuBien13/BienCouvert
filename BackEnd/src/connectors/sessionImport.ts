// =============================================================================
// Connecteurs assureurs — import d'une session (documents déposés par l'user)
// -----------------------------------------------------------------------------
// Flux v1 (« connexion assistée ») :
//   1. L'utilisateur s'est connecté lui-même sur le site de l'assureur
//      (mot de passe jamais vu ni stocké par BienCouvert).
//   2. Il a téléchargé ses documents (CP, attestations…) et les dépose ici.
//   3. Chaque PDF est classifié automatiquement (assureur, type, nature,
//      n° de contrat, formule, dates) puis chargé dans le pipeline
//      d'ingestion existant (user_cg → extraction → embeddings → Vision →
//      faits → formules), exactement comme un upload manuel.
//   4. La connexion est enregistrée (SANS identifiant) pour affichage et
//      révocation ; la création des contrats dans le portefeuille se fait
//      ensuite via l'endpoint existant POST /api/policies (limite 10,
//      vérifications de propriété).
//
// Dépendances injectables (tests) : en production, `query` vient de ../db et
// `runPipeline` est `processUserCgAsync` (routes/cg.ts, exporté).
// =============================================================================

import { classifyDocumentText } from './documentClassifier';
import { ConnectorError } from './types';
import type { DocumentClassification } from './types';

export interface ConnectorFileInput {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
}

export interface ImportedDocument {
  fileName: string;
  userCgId: number;
  classification: DocumentClassification;
}

export interface SkippedDocument {
  fileName: string;
  reason: string;
}

export interface ImportResult {
  insurerCode: string;
  imported: ImportedDocument[];
  skipped: SkippedDocument[];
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
}

const MAX_FILES = 10;

function isPdf(file: ConnectorFileInput): boolean {
  return file.mimetype === 'application/pdf' || /\.pdf$/i.test(file.originalname);
}

async function insertUserCg(
  deps: ImportDeps,
  opts: ImportOptions,
  file: ConnectorFileInput,
  classification: DocumentClassification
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
        source: `connector:${opts.insurerCode.toLowerCase()}`,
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

  const imported: ImportedDocument[] = [];
  const skipped: SkippedDocument[] = [];

  for (const file of opts.files) {
    try {
      if (!isPdf(file)) {
        skipped.push({ fileName: file.originalname, reason: 'Seuls les fichiers PDF sont acceptés' });
        continue;
      }
      const text = await deps.extractText(file.buffer).catch(() => '');
      const classification = classifyDocumentText(text || '', file.originalname);

      // Garde-fou : un document d'un autre assureur, détecté avec confiance,
      // n'est pas importé sous le mauvais assureur.
      if (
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

      const userCgId = await insertUserCg(deps, opts, file, classification);
      // Pipeline existant (extraction → embeddings → Vision → faits), en
      // arrière-plan : on ne bloque pas la réponse sur le traitement.
      deps
        .runPipeline(userCgId, file.buffer.toString('base64'), classification.insuranceTypeLabel || 'Contrat', opts.userId)
        .catch((err) => console.error(`❌ [connectors] pipeline user_cg ${userCgId}:`, err?.message || err));
      imported.push({ fileName: file.originalname, userCgId, classification });
    } catch (err: any) {
      skipped.push({ fileName: file.originalname, reason: err?.message || 'Erreur inconnue' });
    }
  }

  if (imported.length > 0 && opts.recordConnection !== false) {
    await recordConnectionBestEffort(deps, opts.userId, opts.insurerCode);
  }

  return { insurerCode: opts.insurerCode, imported, skipped };
}
