// =============================================================================
// Tests — connecteur MAIF (parsers HTML, fixtures représentatives)
// -----------------------------------------------------------------------------
// Les fixtures imitent la structure des pages « Mes contrats » /
// « Mes documents » de l'espace personnel MAIF (cartes de contrats, liens PDF).
// Elles ne proviennent pas d'une copie des vraies pages (non accessible sans
// compte) : les parsers sont « best-effort » et devront être re-validés sur
// les vraies pages pendant le pilote (voir docs/connectors.md).
// =============================================================================

import { parseMaifContractsPage, parseMaifDocumentsPage, maifConnector } from '../../connectors/maif';

const CONTRACTS_HTML = `
<html><body>
  <main>
    <h1>Mes contrats</h1>
    <article class="contract-card">
      <h2>Assurance Auto</h2>
      <p>N° de contrat : 1234567A</p>
      <p>Formule : Tous Risques</p>
      <p>Du 01/01/2026 au 01/01/2027</p>
      <a href="/espace-personnel/mes-contrats/auto/1234567A">Voir le contrat</a>
    </article>
    <article class="contract-card">
      <h2>Assurance Habitation</h2>
      <p>N° de contrat : 7654321B</p>
      <p>Formule : Habitation Essentielle</p>
      <a href="/espace-personnel/mes-contrats/habitation/7654321B">Voir le contrat</a>
    </article>
    <nav><a href="/espace-personnel/mes-documents">Mes documents</a></nav>
  </main>
</body></html>
`;

const DOCUMENTS_HTML = `
<html><body>
  <main>
    <h1>Mes documents</h1>
    <ul>
      <li><a href="/documents/attestation-auto-1234567A.pdf">Attestation d'assurance auto</a></li>
      <li><a href="/documents/cp-habitation-7654321B.pdf">Conditions particulières Habitation</a></li>
      <li><a href="/documents/avis-echeance-2026.pdf">Avis d'échéance 2026</a></li>
      <li><a href="/documents/releve-informations.pdf">Relevé d'informations auto</a></li>
      <li><a href="/espace-personnel/mes-contrats">Retour à mes contrats</a></li>
    </ul>
  </main>
</body></html>
`;

describe('Connecteur MAIF', () => {
  it('expose la bonne configuration (login, étapes, 2FA inconnue)', () => {
    expect(maifConnector.code).toBe('MAI01');
    expect(maifConnector.loginUrl).toBe('https://www.maif.fr/');
    expect(maifConnector.steps.length).toBeGreaterThanOrEqual(4);
    expect(maifConnector.twoFactor).toBe('unknown');
    expect(maifConnector.supportedDocumentTypes).toContain('CP');
    expect(maifConnector.supportedDocumentTypes).toContain('ATTESTATION');
  });

  describe('parseMaifContractsPage', () => {
    it('détecte les 2 contrats (auto + habitation) avec n° et formule', () => {
      const contracts = parseMaifContractsPage(CONTRACTS_HTML);
      expect(contracts).toHaveLength(2);

      const auto = contracts.find((c) => c.insuranceTypeCode === 'AUT01');
      expect(auto).toBeDefined();
      expect(auto!.contractNumber).toBe('1234567A');
      expect(auto!.formula).toBe('Tous Risques');
      expect(auto!.startDate).toBe('2026-01-01');
      expect(auto!.endDate).toBe('2027-01-01');
      expect(auto!.status).toBe('active');
      expect(auto!.insurerCode).toBe('MAI01');

      const hab = contracts.find((c) => c.insuranceTypeCode === 'HAB01');
      expect(hab).toBeDefined();
      expect(hab!.contractNumber).toBe('7654321B');
    });

    it('ne détecte rien sur une page vide ou sans contrat', () => {
      expect(parseMaifContractsPage('<html><body><p>Bonjour</p></body></html>')).toEqual([]);
      expect(parseMaifContractsPage('')).toEqual([]);
    });

    it('déduplique un même contrat présent deux fois', () => {
      const doubled = CONTRACTS_HTML + CONTRACTS_HTML;
      expect(parseMaifContractsPage(doubled)).toHaveLength(2);
    });
  });

  describe('parseMaifDocumentsPage', () => {
    it('détecte les 4 documents PDF avec leur nature', () => {
      const docs = parseMaifDocumentsPage(DOCUMENTS_HTML);
      expect(docs).toHaveLength(4);

      const attestation = docs.find((d) => d.documentType === 'ATTESTATION');
      expect(attestation).toBeDefined();
      expect(attestation!.url).toContain('attestation-auto-1234567A.pdf');
      expect(attestation!.insuranceTypeCode).toBe('AUT01');

      const cp = docs.find((d) => d.documentType === 'CP');
      expect(cp).toBeDefined();
      expect(cp!.insuranceTypeCode).toBe('HAB01');

      expect(docs.find((d) => d.documentType === 'AVIS_ECHEANCE')).toBeDefined();
      expect(docs.find((d) => d.documentType === 'RELEVE_INFORMATION')).toBeDefined();
    });

    it('ignore les liens non-PDF (navigation)', () => {
      const docs = parseMaifDocumentsPage('<html><body><a href="/mes-contrats">Mes contrats</a></body></html>');
      expect(docs).toEqual([]);
    });

    it('résout les URL relatives contre la base MAIF', () => {
      const docs = parseMaifDocumentsPage(
        '<html><body><a href="/documents/attestation.pdf">Attestation auto</a></body></html>',
        'https://www.maif.fr/espace-personnel/'
      );
      expect(docs[0].url).toBe('https://www.maif.fr/documents/attestation.pdf');
    });
  });
});
