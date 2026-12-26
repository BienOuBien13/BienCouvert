// =============================================================================
// Service API — connecteurs assureurs (connexion assistée)
// -----------------------------------------------------------------------------
// Appelle les routes /api/connectors (feature flag CONNECTORS_ENABLED côté
// serveur — 403 CONNECTORS_DISABLED tant que la validation DPO n'est pas
// obtenue). Aucun identifiant assureur ne transite jamais par ce service.
// L'import exige le consentement explicite de l'utilisateur (case à cocher
// dans l'interface, champ `consent=true` envoyé au serveur).
// =============================================================================

import { API_URL } from './apiUrl';

export interface ConnectorStep {
  order: number;
  title: string;
  detail: string;
}

export interface ConnectorInfo {
  code: string;
  name: string;
  loginUrl: string;
  homeUrl: string;
  authMethod: string;
  twoFactor: 'none' | 'sms' | 'email' | 'app' | 'unknown';
  steps: ConnectorStep[];
  contractsPageHint: string;
  documentsPageHint: string;
  supportedDocumentTypes: string[];
  notes: string[];
  parserVersion: number;
}

export interface DocumentClassification {
  insurerCode: string | null;
  insurerName: string | null;
  insuranceTypeCode: string | null;
  insuranceTypeLabel: string | null;
  documentType: string;
  contractNumber: string | null;
  formula: string | null;
  startDate: string | null;
  endDate: string | null;
  premium: string | null;
  confidence: number;
  reasons: string[];
}

export interface ImportedDocument {
  fileName: string;
  /** Id user_cg créé, ou null si la CG a été rattachée à la base centrale. */
  userCgId: number | null;
  classification: DocumentClassification;
  /** true quand le document n'a pas été ré-importé (déjà présent). */
  alreadyPresent?: boolean;
  alreadyPresentKind?: 'central_cg' | 'user_cg';
  centralCgId?: number | null;
  duplicateOfUserCgId?: number | null;
  /** Contrat du portefeuille (créé par cet import, ou déjà existant). */
  policyId?: number | null;
  policyCreated?: boolean;
  policyNote?: string | null;
}

export interface ImportResult {
  insurerCode: string;
  imported: ImportedDocument[];
  skipped: { fileName: string; reason: string }[];
}

export interface ConnectorConnection {
  id: number;
  insurer_code: string;
  status: string;
  last_sync_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

async function getCsrfToken(): Promise<string> {
  const res = await fetch(`${API_URL}/api/csrf-token`, { credentials: 'include' });
  const data = await res.json();
  return data.csrfToken as string;
}

async function handleResponse(res: Response): Promise<any> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: any = new Error(data.message || data.error || 'Erreur serveur');
    err.code = data.error;
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function listConnectors(): Promise<{ enabled: boolean; connectors: ConnectorInfo[] }> {
  const res = await fetch(`${API_URL}/api/connectors`, { credentials: 'include' });
  return handleResponse(res);
}

export async function getConnector(code: string): Promise<ConnectorInfo> {
  const res = await fetch(`${API_URL}/api/connectors/${encodeURIComponent(code)}`, { credentials: 'include' });
  return handleResponse(res);
}

export async function importConnectorDocuments(code: string, files: File[], consent: boolean): Promise<ImportResult> {
  const csrfToken = await getCsrfToken();
  const formData = new FormData();
  formData.append('consent', consent ? 'true' : 'false');
  for (const file of files) formData.append('files', file);
  const res = await fetch(`${API_URL}/api/connectors/${encodeURIComponent(code)}/import`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'X-CSRF-Token': csrfToken },
    body: formData,
  });
  return handleResponse(res);
}

export async function listConnections(code: string): Promise<{ connections: ConnectorConnection[] }> {
  const res = await fetch(`${API_URL}/api/connectors/${encodeURIComponent(code)}/connections`, {
    credentials: 'include',
  });
  return handleResponse(res);
}

export async function revokeConnection(code: string, connectionId: number): Promise<{ success: boolean }> {
  const csrfToken = await getCsrfToken();
  const res = await fetch(
    `${API_URL}/api/connectors/${encodeURIComponent(code)}/connections/${connectionId}`,
    { method: 'DELETE', credentials: 'include', headers: { 'X-CSRF-Token': csrfToken } }
  );
  return handleResponse(res);
}
