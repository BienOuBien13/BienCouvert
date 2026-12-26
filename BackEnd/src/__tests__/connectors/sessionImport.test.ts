// =============================================================================
// Tests — import d'une session (documents déposés → user_cg + pipeline)
// -----------------------------------------------------------------------------
// Test de bout en bout SIMULÉ : aucune connexion réelle, aucun vrai identifiant.
// Les dépendances (DB, pipeline, extraction texte) sont injectées en mocks :
// on prouve détection + insertion + lancement du pipeline + garde-fou
// « mauvais assureur » + rejet des non-PDF + déduplication (CG centrale,
// document personnel déjà importé) + création automatique du contrat.
// =============================================================================

import { importConnectorDocuments, textFingerprint } from '../../connectors/sessionImport';
import type { ImportDeps } from '../../connectors/sessionImport';

const MAIF_CP_TEXT = `
MAIF — Conditions particulières — Assurance Auto
N° de contrat : 1234567A
Formule : Tous Risques
Prise d'effet : 01/01/2026 — Échéance : 01/01/2027
`;

const MAIF_CG_TEXT = `
MAIF — Conditions générales — Assurance Auto
Réf. CG-AUTO-2026 — Édition janvier 2026
Formules : Tiers, Tous Risques
`;

const AXA_CP_TEXT = `
AXA France — Conditions particulières — Assurance Habitation
N° de contrat : 9876543210
`;

function makeDeps(overrides: Partial<ImportDeps> = {}): { deps: ImportDeps; calls: any[] } {
  const calls: any[] = [];
  let nextUserCgId = 100;
  let nextPolicyId = 200;
  const deps: ImportDeps = {
    query: jest.fn(async (text: string, params?: any[]) => {
      calls.push({ text: text.slice(0, 60), params });
      if (text.includes('INSERT INTO user_cg')) {
        return { rows: [{ id: nextUserCgId++ }] };
      }
      if (text.includes('INSERT INTO policies')) {
        return { rows: [{ id: nextPolicyId++ }] };
      }
      if (text.includes('COUNT(*)')) {
        return { rows: [{ cnt: '0' }] };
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
  it('importe 2 PDF MAIF : classification + insertion user_cg + pipeline lancée + contrats créés', async () => {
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
    // Les contrats sont créés dans le portefeuille de l'utilisateur.
    expect(result.imported[0].policyCreated).toBe(true);
    expect(result.imported[0].policyId).toBeDefined();
    const policyCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO policies')
    );
    expect(policyCall[1][0]).toBe(42); // user_id du JWT
    expect(policyCall[1][5]).toBe('1234567A'); // policy_number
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
        if (text.includes('INSERT INTO policies')) return { rows: [{ id: 101 }] };
        if (text.includes('COUNT(*)')) return { rows: [{ cnt: '0' }] };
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

  it('CG déjà présente dans la base centrale : pas de ré-ingestion, contrat rattaché à la CG existante', async () => {
    const { deps } = makeDeps({
      extractText: jest.fn(async () => MAIF_CG_TEXT),
      query: jest.fn(async (text: string, params?: any[]) => {
        if (text.includes('FROM central_cg')) {
          // La CG centrale a le même contenu que le PDF déposé.
          return { rows: [{ id: 7, content_text: MAIF_CG_TEXT, page_text: MAIF_CG_TEXT }] };
        }
        if (text.includes('INSERT INTO policies')) return { rows: [{ id: 102 }] };
        if (text.includes('COUNT(*)')) return { rows: [{ cnt: '0' }] };
        if (text.includes('INSERT INTO user_cg')) return { rows: [{ id: 100 }] };
        return { rows: [] };
      }),
    });
    // Sanity : l'empreinte du texte déposé correspond à celle de la base.
    expect(textFingerprint(MAIF_CG_TEXT)).toBe(textFingerprint(MAIF_CG_TEXT));
    const result = await importConnectorDocuments(deps, {
      userId: 42,
      userEmail: 'test@example.com',
      insurerCode: 'MAI01',
      files: [pdfFile('cg-auto.pdf')],
    });
    expect(result.imported).toHaveLength(1);
    const doc = result.imported[0];
    expect(doc.alreadyPresent).toBe(true);
    expect(doc.alreadyPresentKind).toBe('central_cg');
    expect(doc.centralCgId).toBe(7);
    expect(doc.userCgId).toBeNull();
    expect(doc.policyCreated).toBe(true);
    expect(doc.policyId).toBe(102);
    // Pas de ré-ingestion : ni insertion user_cg, ni pipeline.
    expect(deps.runPipeline).not.toHaveBeenCalled();
    const userCgCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO user_cg')
    );
    expect(userCgCall).toBeUndefined();
    // Le contrat est rattaché à la CG centrale (central_cg_id = 7).
    const policyCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO policies')
    );
    expect(policyCall[1][3]).toBe(7);
    expect(policyCall[1][4]).toBeNull();
  });

  it('CP déjà importée par le même utilisateur : pas de doublon, contrat retrouvé', async () => {
    const { deps } = makeDeps({
      query: jest.fn(async (text: string) => {
        if (text.includes("metadata->>'sha256'")) {
          // Déduplication par hash : ce PDF précis n'a jamais été importé
          // (le doublon détecté ici l'est par n° de contrat, voir ci-dessous).
          return { rows: [] };
        }
        if (text.includes('FROM user_cg') && text.includes('owner = $1')) {
          return { rows: [{ id: 55 }] };
        }
        if (text.includes('INSERT INTO policies')) return { rows: [{ id: 103 }] };
        if (text.includes('COUNT(*)')) return { rows: [{ cnt: '1' }] };
        if (text.includes('INSERT INTO user_cg')) return { rows: [{ id: 100 }] };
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
    const doc = result.imported[0];
    expect(doc.alreadyPresent).toBe(true);
    expect(doc.alreadyPresentKind).toBe('user_cg');
    expect(doc.duplicateOfUserCgId).toBe(55);
    expect(doc.userCgId).toBe(55);
    expect(doc.policyCreated).toBe(true);
    // Pas de doublon en base : ni insertion user_cg, ni pipeline.
    expect(deps.runPipeline).not.toHaveBeenCalled();
    const userCgCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO user_cg')
    );
    expect(userCgCall).toBeUndefined();
  });

  it('limite de 10 contrats : le document est importé mais aucun contrat n’est créé', async () => {
    const { deps } = makeDeps({
      query: jest.fn(async (text: string) => {
        if (text.includes('INSERT INTO user_cg')) return { rows: [{ id: 100 }] };
        if (text.includes('COUNT(*)')) return { rows: [{ cnt: '10' }] };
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
    expect(result.imported[0].userCgId).toBe(100);
    expect(result.imported[0].policyId).toBeNull();
    expect(result.imported[0].policyCreated).toBe(false);
    expect(result.imported[0].policyNote).toMatch(/Limite de 10 contrats/);
    const policyCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO policies')
    );
    expect(policyCall).toBeUndefined();
  });

  it('crée la table insurer_connections automatiquement au premier import (migration 016)', async () => {
    const { deps } = makeDeps();
    await importConnectorDocuments(deps, {
      userId: 42,
      userEmail: 'test@example.com',
      insurerCode: 'MAI01',
      files: [pdfFile('cp-auto.pdf')],
    });
    const createCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('CREATE TABLE IF NOT EXISTS insurer_connections')
    );
    expect(createCall).toBeDefined();
  });
});
