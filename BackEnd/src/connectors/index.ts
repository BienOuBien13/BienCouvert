// =============================================================================
// Connecteurs assureurs — point d'entrée du module
// =============================================================================

export * from './types';
export { isConnectorsEnabled, listConnectors, getConnector, publicConnectorConfig } from './registry';
export { maifConnector, parseMaifContractsPage, parseMaifDocumentsPage } from './maif';
export { axaConnector, parseAxaContractsPage, parseAxaDocumentsPage } from './axa';
export { classifyDocumentText } from './documentClassifier';
export { importConnectorDocuments } from './sessionImport';
export type { ImportDeps, ImportOptions, ImportResult, ImportedDocument, SkippedDocument, ConnectorFileInput } from './sessionImport';
