// =============================================================================
// Tests — registre des connecteurs + feature flag
// =============================================================================

import { getConnector, isConnectorsEnabled, listConnectors, publicConnectorConfig } from '../../connectors/registry';

describe('Registre des connecteurs', () => {
  it('est désactivé par défaut (flag CONNECTORS_ENABLED absent)', () => {
    const prev = process.env.CONNECTORS_ENABLED;
    delete process.env.CONNECTORS_ENABLED;
    expect(isConnectorsEnabled()).toBe(false);
    if (prev !== undefined) process.env.CONNECTORS_ENABLED = prev;
  });

  it("s'active uniquement avec CONNECTORS_ENABLED=true", () => {
    const prev = process.env.CONNECTORS_ENABLED;
    process.env.CONNECTORS_ENABLED = 'true';
    expect(isConnectorsEnabled()).toBe(true);
    process.env.CONNECTORS_ENABLED = '1';
    expect(isConnectorsEnabled()).toBe(false);
    if (prev !== undefined) process.env.CONNECTORS_ENABLED = prev;
    else delete process.env.CONNECTORS_ENABLED;
  });

  it('enregistre MAIF (pilote) et AXA', () => {
    const codes = listConnectors().map((c) => c.code);
    expect(codes).toContain('MAI01');
    expect(codes).toContain('AXA01');
  });

  it('retrouve un connecteur par code (insensible à la casse)', () => {
    expect(getConnector('mai01').name).toBe('MAIF');
    expect(getConnector('AXA01').name).toBe('AXA');
  });

  it('rejette un assureur inconnu avec UNKNOWN_INSURER', () => {
    expect(() => getConnector('XXX99')).toThrow(/non pris en charge/);
  });

  it('expose une fiche publique sans fonctions (sérialisable en JSON)', () => {
    const pub = publicConnectorConfig(getConnector('MAI01'));
    expect(pub.code).toBe('MAI01');
    expect(pub.loginUrl).toContain('maif.fr');
    expect(Array.isArray(pub.steps)).toBe(true);
    expect(() => JSON.stringify(pub)).not.toThrow();
    expect(JSON.stringify(pub)).not.toContain('parseContractsPage');
  });
});
