// =============================================================================
// Tests — classification automatique des documents déposés
// =============================================================================

import { classifyDocumentText } from '../../connectors/documentClassifier';

const MAIF_CP_AUTO = `
MAIF — Mutuelle d'Assurance des Instituteurs de France
CONDITIONS PARTICULIÈRES — Assurance Auto
N° de contrat : 1234567A
Formule : Tous Risques
Véhicule assuré : Renault Clio
Prise d'effet : 01/01/2026 — Échéance : 01/01/2027
Cotisation annuelle : 432,10 €
`;

const AXA_ATTESTATION_HABITATION = `
AXA France
ATTESTATION D'ASSURANCE HABITATION
N° de contrat : 9876543210
Assurance habitation — Logement situé 12 rue de la Paix, 75002 Paris
Période de garantie du 15/03/2026 au 15/03/2027
`;

const MAAF_CP_AUTO = `
MAAF Assurances
Conditions particulières — Assurance Auto
N° de contrat : 7654321Z
Formule : Tiers Essentiel
`;

describe('classifyDocumentText', () => {
  it('classifie une CP auto MAIF (assureur, type, nature, contrat, formule, dates, prime)', () => {
    const c = classifyDocumentText(MAIF_CP_AUTO, 'cp-auto-maif.pdf');
    expect(c.insurerCode).toBe('MAI01');
    expect(c.insurerName).toBe('MAIF');
    expect(c.insuranceTypeCode).toBe('AUT01');
    expect(c.documentType).toBe('CP');
    expect(c.contractNumber).toBe('1234567A');
    expect(c.formula).toBe('Tous Risques');
    expect(c.startDate).toBe('2026-01-01');
    expect(c.endDate).toBe('2027-01-01');
    expect(c.premium).toContain('432,10');
    expect(c.confidence).toBeGreaterThanOrEqual(0.5);
  });

  it("classifie une attestation habitation AXA", () => {
    const c = classifyDocumentText(AXA_ATTESTATION_HABITATION, 'attestation-habitation.pdf');
    expect(c.insurerCode).toBe('AXA01');
    expect(c.insuranceTypeCode).toBe('HAB01');
    expect(c.documentType).toBe('ATTESTATION');
    expect(c.contractNumber).toBe('9876543210');
    expect(c.confidence).toBeGreaterThanOrEqual(0.5);
  });

  it('classifie une CP auto MAAF (autre assureur du référentiel)', () => {
    const c = classifyDocumentText(MAAF_CP_AUTO, 'cp.pdf');
    expect(c.insurerCode).toBe('MAA01');
    expect(c.insuranceTypeCode).toBe('AUT01');
    expect(c.documentType).toBe('CP');
    expect(c.formula).toBe('Tiers Essentiel');
  });

  it('retourne une confiance basse sur un texte non reconnu', () => {
    const c = classifyDocumentText('Bonjour, ceci est un document quelconque sans aucune mention utile.', 'doc.pdf');
    expect(c.insurerCode).toBeNull();
    expect(c.insuranceTypeCode).toBeNull();
    expect(c.documentType).toBe('AUTRE');
    expect(c.confidence).toBeLessThan(0.5);
    expect(c.reasons.length).toBeGreaterThan(0);
  });

  it('ne confond pas « Formule de calcul » avec une formule d’assurance', () => {
    const c = classifyDocumentText(
      'MAIF — Attestation\nFormule de calcul du bonus : voir annexe.\nN° de contrat : 1234567A',
      'attestation.pdf'
    );
    expect(c.formula).toBeNull();
  });
});
