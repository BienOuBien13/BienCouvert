// =============================================================================
// Tests — import d'une session (documents déposés → user_cg + pipeline)
// -----------------------------------------------------------------------------
// Test de bout en bout SIMULÉ : aucune connexion réelle, aucun vrai identifiant.
// Les dépendances (DB, pipeline, extraction texte) sont injectées en mocks :
// on prouve détection + insertion + lancement du pipeline + garde-fou
// « mauvais assureur » + rejet des non-PDF.
// =============================================================================

import { importConnectorDocuments } from '../../connectors/sessionImport';
import type { ImportDeps } from '../../connectors/sessionImport';

const MAIF_CP_TEXT = `
MAIF — Conditions particulières — Assurance Auto
N° de contrat : 1234567A
Formule : Tous Risques
Prise d'effet : 01/01/2026 — Échéance : 01/01/2027
`;

const AXA_CP_TEXT = `
AXA France — Conditions particulières — Assurance Habitation
N° de contrat : 9876543210
`;

function makeDeps(overrides: Partial<ImportDeps> = {}): { deps: ImportDeps; calls: any[] } {
  const calls: any[] = [];
  let nextId = 100;
  const deps: ImportDeps = {
    query: jest.fn(async (text: string, params?: any[]) => {
      calls.push({ text: text.slice(0, 60), params });
      if (text.includes('INSERT INTO user_cg')) {
        return { rows: [{ id: nextId++ }] };
      }
      if (text.includes('FROM insurer_connections')) {
        return { rows: [] };
      }
      return { rows: [] };
    }),
    runPipeline: jest.fn(async () => {}),
    extractText: jest.fn(async () => MAIF_CP_TEXT),
    ...overrides,
  };
  return { deps, calls };
}

const pdfFile = (name: string) => ({
  buffer: Buffer.from('%PDF-1.4 fake'),
  originalname: name,
  mimetype: 'application/pdf',
});

describe('importConnectorDocuments (simulé)', () => {
  it('importe 2 PDF MAIF : classification + insertion user_cg + pipeline lancée', async () => {
    const { deps } = makeDeps();
    const result = await importConnectorDocuments(deps, {
      userId: 42,
      userEmail: 'test@example.com',
      insurerCode: 'MAI01',
      files: [pdfFile('cp-auto.pdf'), pdfFile('attestation.pdf')],
    });

    expect(result.imported).toHaveLength(2);
    expect(result.skipped).toHaveLength(0);
    expect(result.imported[0].userCgId).toBe(100);
    expect(result.imported[1].userCgId).toBe(101);
    expect(result.imported[0].classification.insurerCode).toBe('MAI01');
    expect(result.imported[0].classification.insuranceTypeCode).toBe('AUT01');
    expect(result.imported[0].classification.contractNumber).toBe('1234567A');
    expect(result.imported[0].classification.formula).toBe('Tous Risques');
    expect(deps.runPipeline).toHaveBeenCalledTimes(2);
    expect(deps.runPipeline).toHaveBeenCalledWith(100, expect.any(String), 'Auto', 42);
    // La source connecteur est tracée dans les métadonnées.
    const insertCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO user_cg')
    );
    expect(JSON.stringify(insertCall[1])).toContain('connector:mai01');
    // La connexion est enregistrée (sans identifiant).
    const connCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO insurer_connections')
    );
    expect(connCall).toBeDefined();
  });

  it('ignore un document détecté comme un autre assureur (garde-fou)', async () => {
    const { deps } = makeDeps({ extractText: jest.fn(async () => AXA_CP_TEXT) });
    const result = await importConnectorDocuments(deps, {
      userId: 42,
      userEmail: 'test@example.com',
      insurerCode: 'MAI01',
      files: [pdfFile('cp-axa.pdf')],
    });
    expect(result.imported).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].reason).toMatch(/AXA/);
    expect(deps.runPipeline).not.toHaveBeenCalled();
  });

  it('ignore les fichiers non-PDF', async () => {
    const { deps } = makeDeps();
    const result = await importConnectorDocuments(deps, {
      userId: 42,
      userEmail: 'test@example.com',
      insurerCode: 'MAI01',
      files: [{ buffer: Buffer.from('hello'), originalname: 'notes.txt', mimetype: 'text/plain' }],
    });
    expect(result.imported).toHaveLength(0);
    expect(result.skipped[0].reason).toMatch(/PDF/);
  });

  it('rejette un import sans fichier', async () => {
    const { deps } = makeDeps();
    await expect(
      importConnectorDocuments(deps, { userId: 42, userEmail: 't@example.com', insurerCode: 'MAI01', files: [] })
    ).rejects.toThrow(/Aucun document/);
  });

  it('continue sans enregistrer la connexion si la table est absente (migration 016)', async () => {
    const { deps } = makeDeps({
      query: jest.fn(async (text: string) => {
        if (text.includes('INSERT INTO user_cg')) return { rows: [{ id: 100 }] };
        if (text.includes('insurer_connections')) {
          const err: any = new Error('relation "insurer_connections" does not exist');
          err.code = '42P01';
          throw err;
        }
        return { rows: [] };
      }),
    });
    const result = await importConnectorDocuments(deps, {
      userId: 42,
      userEmail: 'test@example.com',
      insurerCode: 'MAI01',
      files: [pdfFile('cp-auto.pdf')],
    });
    expect(result.imported).toHaveLength(1);
  });
});
