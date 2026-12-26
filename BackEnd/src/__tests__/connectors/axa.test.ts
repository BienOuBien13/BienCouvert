// =============================================================================
// Tests — connecteur AXA (parsers HTML, fixtures représentatives)
// =============================================================================

import { parseAxaContractsPage, parseAxaDocumentsPage, axaConnector } from '../../connectors/axa';

const CONTRACTS_HTML = `
<html><body>
  <main>
    <h1>Mes contrats</h1>
    <div class="contract-card">
      <h2>Mon assurance auto</h2>
      <p>N° de contrat : 9876543210</p>
      <p>Formule : Tous risques</p>
      <p>Du 15/03/2026 au 15/03/2027</p>
      <a href="/espace-client/contrats/auto/9876543210">Détail du contrat</a>
    </div>
    <div class="contract-card">
      <h2>Mon assurance santé</h2>
      <p>N° de contrat : 5551234567</p>
      <a href="/espace-client/contrats/sante/5551234567">Détail du contrat</a>
    </div>
  </main>
</body></html>
`;

const DOCUMENTS_HTML = `
<html><body>
  <main>
    <h1>Mes documents</h1>
    <ul>
      <li><a href="https://espaceclient.axa.fr/documents/attestation-habitation.pdf">Attestation d'assurance habitation</a></li>
      <li><a href="/documents/cp-auto.pdf">Conditions particulières Auto</a></li>
      <li><a href="/documents/releve-situation-auto.pdf">Relevé de situation auto</a></li>
      <li><a href="/documents/cg-sante.pdf">Conditions générales Santé</a></li>
    </ul>
  </main>
</body></html>
`;

describe('Connecteur AXA', () => {
  it('expose la bonne configuration (2FA SMS, login direct)', () => {
    expect(axaConnector.code).toBe('AXA01');
    expect(axaConnector.loginUrl).toBe('https://espaceclient.axa.fr/');
    expect(axaConnector.twoFactor).toBe('sms');
    expect(axaConnector.steps.length).toBeGreaterThanOrEqual(5);
    expect(axaConnector.steps.some((s) => /code à usage unique/i.test(s.detail))).toBe(true);
  });

  describe('parseAxaContractsPage', () => {
    it('détecte les 2 contrats (auto + santé) avec n° et formule', () => {
      const contracts = parseAxaContractsPage(CONTRACTS_HTML);
      expect(contracts).toHaveLength(2);

      const auto = contracts.find((c) => c.insuranceTypeCode === 'AUT01');
      expect(auto).toBeDefined();
      expect(auto!.contractNumber).toBe('9876543210');
      expect(auto!.formula).toBe('Tous risques');
      expect(auto!.startDate).toBe('2026-03-15');
      expect(auto!.insurerCode).toBe('AXA01');

      const sante = contracts.find((c) => c.insuranceTypeCode === 'SAN01');
      expect(sante).toBeDefined();
      expect(sante!.contractNumber).toBe('5551234567');
    });

    it('ne détecte rien sur une page sans contrat', () => {
      expect(parseAxaContractsPage('<html><body><p>Bienvenue</p></body></html>')).toEqual([]);
    });
  });

  describe('parseAxaDocumentsPage', () => {
    it('détecte les 4 documents avec leur nature', () => {
      const docs = parseAxaDocumentsPage(DOCUMENTS_HTML);
      expect(docs).toHaveLength(4);
      expect(docs.find((d) => d.documentType === 'ATTESTATION')).toBeDefined();
      expect(docs.find((d) => d.documentType === 'CP')).toBeDefined();
      expect(docs.find((d) => d.documentType === 'RELEVE_INFORMATION')).toBeDefined();
      expect(docs.find((d) => d.documentType === 'CG')).toBeDefined();
    });

    it("résout les URL relatives contre l'espace client AXA", () => {
      const docs = parseAxaDocumentsPage(
        '<html><body><a href="/documents/cp-auto.pdf">Conditions particulières Auto</a></body></html>'
      );
      expect(docs[0].url).toBe('https://espaceclient.axa.fr/documents/cp-auto.pdf');
    });
  });
});
