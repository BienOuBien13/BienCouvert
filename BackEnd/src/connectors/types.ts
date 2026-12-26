// =============================================================================
// Connecteurs assureurs — types communs
// -----------------------------------------------------------------------------
// Principe de sécurité (décision 25/12/2026, confirmée 26/12/2026) :
// BienCouvert ne voit JAMAIS le mot de passe de l'assureur et ne se connecte
// jamais à sa place. L'utilisateur se connecte lui-même, dans son propre
// navigateur, sur le site de l'assureur. Le connecteur ne manipule que :
//   - des pages HTML publiques de l'espace client (fournies par l'utilisateur
//     ou, plus tard, par une extension navigateur),
//   - des PDF que l'utilisateur a téléchargés lui-même puis déposés ici.
// Aucun identifiant assureur n'est accepté, stocké ou journalisé par l'API.
// =============================================================================

export type InsuranceDocumentType =
  | 'CP' // Conditions particulières
  | 'CG' // Conditions générales
  | 'ATTESTATION'
  | 'AVIS_ECHEANCE'
  | 'RELEVE_INFORMATION'
  | 'AUTRE';

export interface DetectedContract {
  insurerCode: string;
  insuranceTypeCode: string | null;
  insuranceTypeLabel: string | null;
  contractNumber: string | null;
  productName: string | null;
  formula: string | null;
  startDate: string | null; // ISO (AAAA-MM-JJ)
  endDate: string | null; // ISO (AAAA-MM-JJ)
  status: 'active' | 'expired' | 'unknown';
  sourceUrl: string | null;
  /** Libellé brut tel qu'affiché sur la page (traçabilité). */
  rawLabel: string;
}

export interface DetectedDocument {
  title: string;
  /** URL absolue ou relative telle que trouvée sur la page. */
  url: string;
  documentType: InsuranceDocumentType;
  contractNumber: string | null;
  insuranceTypeCode: string | null;
  fileName: string | null;
}

export interface ConnectorStep {
  order: number;
  title: string;
  detail: string;
}

/**
 * Configuration d'un connecteur assureur.
 *
 * Les parsers HTML sont des fonctions pures (aucun accès réseau, aucun
 * identifiant) : ils transforment le HTML des pages « Mes contrats » /
 * « Mes documents » de l'espace client en structures typées. Ils sont
 * volontairement « best-effort » et versionnés : la structure exacte des
 * pages change régulièrement et doit être re-validée à chaque pilote
 * (voir docs/connectors.md).
 */
export interface InsurerConnectorConfig {
  /** Code référentiel (ex. 'MAI01'). */
  code: string;
  /** Nom affiché (ex. 'MAIF'). */
  name: string;
  /** URL de la page de connexion de l'espace client. */
  loginUrl: string;
  /** URL d'accueil de l'espace client (après connexion). */
  homeUrl: string;
  /** Méthode d'authentification côté assureur (informationnel). */
  authMethod: string;
  /** Double authentification côté assureur. */
  twoFactor: 'none' | 'sms' | 'email' | 'app' | 'unknown';
  /** Étapes guidées affichées à l'utilisateur. */
  steps: ConnectorStep[];
  /** Où trouver ses contrats une fois connecté (aide textuelle). */
  contractsPageHint: string;
  /** Où trouver ses documents une fois connecté (aide textuelle). */
  documentsPageHint: string;
  /** Types de documents que l'utilisateur peut récupérer chez cet assureur. */
  supportedDocumentTypes: InsuranceDocumentType[];
  /** Remarques (limites connues, 2FA, anti-bot…). */
  notes: string[];
  /** Version des parsers (à incrémenter quand la structure des pages change). */
  parserVersion: number;
  /** Parse le HTML de la page « Mes contrats ». */
  parseContractsPage: (html: string) => DetectedContract[];
  /** Parse le HTML de la page « Mes documents ». */
  parseDocumentsPage: (html: string, baseUrl?: string) => DetectedDocument[];
}

export type ConnectorErrorCode =
  | 'CONNECTORS_DISABLED'
  | 'UNKNOWN_INSURER'
  | 'NO_CONTRACTS_FOUND'
  | 'NO_DOCUMENTS_FOUND'
  | 'TWO_FACTOR_REQUIRED'
  | 'SITE_UNAVAILABLE'
  | 'UNSUPPORTED_DOCUMENT'
  | 'IMPORT_FAILED'
  | 'CONSENT_REQUIRED'
  | 'SESSION_EXPIRED';

export class ConnectorError extends Error {
  code: ConnectorErrorCode;
  constructor(code: ConnectorErrorCode, message: string) {
    super(message);
    this.name = 'ConnectorError';
    this.code = code;
  }
}

/** Résultat de la classification automatique d'un document déposé. */
export interface DocumentClassification {
  insurerCode: string | null;
  insurerName: string | null;
  insuranceTypeCode: string | null;
  insuranceTypeLabel: string | null;
  documentType: InsuranceDocumentType;
  contractNumber: string | null;
  formula: string | null;
  startDate: string | null; // ISO
  endDate: string | null; // ISO
  premium: string | null; // ex. "432,10 €"
  /** 0..1 — < 0.5 = à vérifier par l'utilisateur. */
  confidence: number;
  /** Signaux qui ont conduit à cette classification (traçabilité). */
  reasons: string[];
}

/** Enregistrement d'une connexion assureur (SANS identifiant — jamais stocké). */
export interface ConnectorConnection {
  id: number;
  userId: number;
  insurerCode: string;
  status: 'active' | 'revoked';
  lastSyncAt: string | null;
  createdAt: string;
  revokedAt: string | null;
}
