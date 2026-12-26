// =============================================================================
// Connecteurs assureurs — registre + feature flag
// -----------------------------------------------------------------------------
// Le feature flag CONNECTORS_ENABLED est DÉSACTIVÉ par défaut : le code peut
// être déployé sans que la fonction soit visible, tant que la validation
// DPO/juridique du pilote (MAIF d'abord) n'est pas obtenue (voir
// docs/connectors.md). Activer : CONNECTORS_ENABLED=true en variable
// d'environnement (Vercel : Production + Preview) puis redéployer.
// =============================================================================

import { maifConnector } from './maif';
import { axaConnector } from './axa';
import { ConnectorError } from './types';
import type { InsurerConnectorConfig } from './types';

const CONNECTORS: Record<string, InsurerConnectorConfig> = {
  [maifConnector.code]: maifConnector,
  [axaConnector.code]: axaConnector,
};

/** La fonction est-elle activée en production ? (défaut : non). */
export function isConnectorsEnabled(): boolean {
  return process.env.CONNECTORS_ENABLED === 'true';
}

/** Fiche publique d'un connecteur (sans les fonctions de parsing). */
export function publicConnectorConfig(config: InsurerConnectorConfig) {
  return {
    code: config.code,
    name: config.name,
    loginUrl: config.loginUrl,
    homeUrl: config.homeUrl,
    authMethod: config.authMethod,
    twoFactor: config.twoFactor,
    steps: config.steps,
    contractsPageHint: config.contractsPageHint,
    documentsPageHint: config.documentsPageHint,
    supportedDocumentTypes: config.supportedDocumentTypes,
    notes: config.notes,
    parserVersion: config.parserVersion,
  };
}

export function listConnectors(): InsurerConnectorConfig[] {
  return Object.values(CONNECTORS);
}

export function getConnector(code: string): InsurerConnectorConfig {
  const normalized = (code || '').trim().toUpperCase();
  const config = CONNECTORS[normalized];
  if (!config) {
    throw new ConnectorError('UNKNOWN_INSURER', `Assureur non pris en charge : ${code}`);
  }
  return config;
}
