// =============================================================================
// Tests — extension navigateur v0.1 (appariement, token d'appareil, déduplication)
// -----------------------------------------------------------------------------
// SIMULÉS : aucune connexion réelle, aucun vrai identifiant. La DB est un mock
// (query injectée) : on prouve le cycle code → token → vérification →
// révocation, le rejet des codes invalides/expirés, et la déduplication par
// hash SHA-256 à l'import (un PDF déjà importé n'est jamais ré-ingéré).
// =============================================================================

import crypto from 'crypto';
import {
  createPairingCode,
  redeemPairingCode,
  verifyDeviceToken,
  listDevices,
  revokeDevice,
  extensionAuthMiddleware,
} from '../../connectors/extensionDevices';
import type { QueryFn } from '../../connectors/extensionDevices';
import { importConnectorDocuments } from '../../connectors/sessionImport';
import type { ImportDeps } from '../../connectors/sessionImport';

const MAIF_CP_TEXT = `
MAIF — Conditions particulières — Assurance Auto
N° de contrat : 1234567A
Formule : Tous Risques
Prise d'effet : 01/01/2026 — Échéance : 01/01/2027
`;

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

describe('codes d’appariement', () => {
  it('crée un code à 6 chiffres, stocké hashé, TTL 10 minutes', async () => {
    const calls: any[] = [];
    const query: QueryFn = jest.fn(async (text: string, params?: any[]) => {
      calls.push({ text, params });
      return { rows: [] };
    });
    const result = await createPairingCode(query, 42, 'MAI01');
    expect(result.code).toMatch(/^\d{6}$/);
    expect(result.expiresInSeconds).toBe(600);
    const insert = calls.find((c) => c.text.includes('INSERT INTO extension_pairing_codes'));
    expect(insert).toBeDefined();
    // Le hash stocké correspond au code retourné (jamais en clair en base).
    expect(insert.params[2]).toBe(sha256Hex(result.code));
    expect(insert.params[1]).toBe('MAI01');
    // Les anciens codes non utilisés sont invalidés.
    expect(calls.some((c) => c.text.includes('DELETE FROM extension_pairing_codes'))).toBe(true);
  });

  it('échange un code valide contre un token opaque (64 hex), jamais réutilisable', async () => {
    let pairingUsed = false;
    const query: QueryFn = jest.fn(async (text: string, params?: any[]) => {
      if (text.includes('FROM extension_pairing_codes')) {
        if (pairingUsed) return { rows: [] };
        return { rows: [{ id: 5, user_id: 42, email: 'test@example.com' }] };
      }
      if (text.includes('UPDATE extension_pairing_codes')) {
        pairingUsed = true;
        return { rows: [] };
      }
      if (text.includes('INSERT INTO extension_devices')) {
        return { rows: [{ id: 7 }] };
      }
      return { rows: [] };
    });
    const first = await redeemPairingCode(query, '123456', 'Chrome — PC Rémi');
    expect(first.token).toMatch(/^[0-9a-f]{64}$/);
    expect(first.deviceId).toBe(7);
    expect(first.userId).toBe(42);
    expect(first.userEmail).toBe('test@example.com');
    // Le token stocké est le hash, pas le token en clair.
    const insert = (query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO extension_devices')
    );
    expect(insert[1][2]).toBe(sha256Hex(first.token));
    // Deuxième échange du même code : rejeté.
    await expect(redeemPairingCode(query, '123456')).rejects.toThrow('INVALID_OR_EXPIRED_CODE');
  });

  it('rejette un code mal formé et un code inconnu', async () => {
    const query: QueryFn = jest.fn(async () => ({ rows: [] }));
    await expect(redeemPairingCode(query, 'abc')).rejects.toThrow('INVALID_CODE');
    await expect(redeemPairingCode(query, '999999')).rejects.toThrow('INVALID_OR_EXPIRED_CODE');
  });
});

describe('token d’appareil', () => {
  function makeQuery(deviceRow: any | null): QueryFn {
    return jest.fn(async (text: string) => {
      if (text.includes('FROM extension_devices')) {
        return { rows: deviceRow ? [deviceRow] : [] };
      }
      return { rows: [] };
    });
  }

  const deviceRow = { device_id: 7, user_id: 42, device_name: 'Chrome — PC Rémi', email: 'test@example.com' };

  it('vérifie un token actif et expose le contexte utilisateur', async () => {
    const ctx = await verifyDeviceToken(makeQuery(deviceRow), 'a'.repeat(64));
    expect(ctx).toEqual({ deviceId: 7, userId: 42, userEmail: 'test@example.com', deviceName: 'Chrome — PC Rémi' });
  });

  it('rejette un token inconnu, trop court ou révoqué', async () => {
    expect(await verifyDeviceToken(makeQuery(null), 'b'.repeat(64))).toBeNull();
    expect(await verifyDeviceToken(makeQuery(deviceRow), 'court')).toBeNull();
    expect(await verifyDeviceToken(makeQuery(deviceRow), '')).toBeNull();
  });

  it('liste et révoque les appareils de l’utilisateur', async () => {
    const query: QueryFn = jest.fn(async (text: string) => {
      if (text.includes('FROM extension_devices')) {
        return { rows: [{ id: 7, userId: 42, deviceName: 'Chrome', status: 'active', createdAt: '', lastUsedAt: null, expiresAt: '', revokedAt: null }] };
      }
      if (text.includes('UPDATE extension_devices')) return { rows: [{ id: 7 }] };
      return { rows: [] };
    });
    const devices = await listDevices(query, 42);
    expect(devices).toHaveLength(1);
    expect(devices[0].status).toBe('active');
    expect(await revokeDevice(query, 42, 7)).toBe(true);
  });
});

describe('extensionAuthMiddleware', () => {
  const OLD_ENV = process.env.CONNECTORS_ENABLED;
  beforeEach(() => {
    process.env.CONNECTORS_ENABLED = 'true';
  });
  afterEach(() => {
    if (OLD_ENV === undefined) delete process.env.CONNECTORS_ENABLED;
    else process.env.CONNECTORS_ENABLED = OLD_ENV;
  });

  function mockRes() {
    const res: any = { statusCode: 0, body: null };
    res.status = jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    });
    res.json = jest.fn((body: any) => {
      res.body = body;
      return res;
    });
    return res;
  }

  it('laisse passer un token valide et injecte req.device + req.user', async () => {
    const query: QueryFn = jest.fn(async (text: string) => {
      if (text.includes('FROM extension_devices')) {
        return { rows: [{ device_id: 7, user_id: 42, device_name: 'Chrome', email: 'test@example.com' }] };
      }
      return { rows: [] };
    });
    const req: any = { headers: { authorization: `Bearer ${'c'.repeat(64)}` } };
    const res = mockRes();
    const next = jest.fn();
    await extensionAuthMiddleware(query)(req, res, next);
    expect(next).toHaveBeenCalled();
    expect(req.device.userId).toBe(42);
    expect(req.user.email).toBe('test@example.com');
  });

  it('rejette sans token (401) et avec un token inconnu (401)', async () => {
    const query: QueryFn = jest.fn(async () => ({ rows: [] }));
    const next = jest.fn();
    const reqNoToken: any = { headers: {} };
    const res1 = mockRes();
    await extensionAuthMiddleware(query)(reqNoToken, res1, next);
    expect(res1.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();

    const reqBad: any = { headers: { authorization: `Bearer ${'d'.repeat(64)}` } };
    const res2 = mockRes();
    await extensionAuthMiddleware(query)(reqBad, res2, next);
    expect(res2.statusCode).toBe(401);
    expect(res2.body.error).toBe('INVALID_DEVICE_TOKEN');
  });

  it('répond 403 CONNECTORS_DISABLED quand le flag est off', async () => {
    process.env.CONNECTORS_ENABLED = 'false';
    const query: QueryFn = jest.fn(async () => ({ rows: [] }));
    const req: any = { headers: { authorization: `Bearer ${'e'.repeat(64)}` } };
    const res = mockRes();
    const next = jest.fn();
    await extensionAuthMiddleware(query)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toBe('CONNECTORS_DISABLED');
    expect(next).not.toHaveBeenCalled();
  });
});

describe('déduplication par hash à l’import', () => {
  const pdfFile = (name: string) => ({
    buffer: Buffer.from('%PDF-1.4 fake-maif-cp'),
    originalname: name,
    mimetype: 'application/pdf',
  });

  function makeDeps(dupId: number | null): { deps: ImportDeps; calls: any[] } {
    const calls: any[] = [];
    let nextId = 100;
    const deps: ImportDeps = {
      query: jest.fn(async (text: string, params?: any[]) => {
        calls.push({ text: text.slice(0, 60), params });
        if (text.includes("metadata->>'sha256'")) {
          return { rows: dupId ? [{ id: dupId }] : [] };
        }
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
    };
    return { deps, calls };
  }

  it('ignore un PDF déjà importé (doublon) sans lancer le pipeline', async () => {
    const { deps } = makeDeps(55);
    const result = await importConnectorDocuments(deps, {
      userId: 42,
      userEmail: 'test@example.com',
      insurerCode: 'MAI01',
      files: [pdfFile('cp-auto.pdf')],
      source: 'extension:mai01',
    });
    expect(result.imported).toHaveLength(0);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].reason).toMatch(/^Doublon/);
    expect(deps.runPipeline).not.toHaveBeenCalled();
  });

  it('importe un PDF nouveau et trace le hash + la source extension', async () => {
    const { deps } = makeDeps(null);
    const result = await importConnectorDocuments(deps, {
      userId: 42,
      userEmail: 'test@example.com',
      insurerCode: 'MAI01',
      files: [pdfFile('cp-auto.pdf')],
      source: 'extension:mai01',
    });
    expect(result.imported).toHaveLength(1);
    expect(result.skipped).toHaveLength(0);
    const insertCall = (deps.query as jest.Mock).mock.calls.find((c: any[]) =>
      c[0].includes('INSERT INTO user_cg')
    );
    const metadata = JSON.parse(insertCall[1][11]);
    expect(metadata.source).toBe('extension:mai01');
    expect(metadata.sha256).toBe(sha256Hex('%PDF-1.4 fake-maif-cp'));
    expect(deps.runPipeline).toHaveBeenCalledTimes(1);
  });
});
