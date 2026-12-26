// =============================================================================
// Service API — extension navigateur (appariement + appareils)
// -----------------------------------------------------------------------------
// Appelle les routes /api/connectors/extension/* côté appli web (cookie +
// CSRF, comme connectorService.ts). Le token d'appareil lui-même ne transite
// jamais ici : il est échangé directement entre l'extension et l'API via le
// code d'appariement, et stocké uniquement dans chrome.storage.local.
// =============================================================================

import { API_URL } from './apiUrl';

export interface ExtensionDevice {
  id: number;
  userId: number;
  deviceName: string;
  status: 'active' | 'revoked';
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
}

export interface PairingCode {
  code: string;
  expiresAt: string;
  expiresInSeconds: number;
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

export async function createPairingCode(insurerCode?: string): Promise<PairingCode> {
  const csrfToken = await getCsrfToken();
  const res = await fetch(`${API_URL}/api/connectors/extension/pairing-code`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify({ insurerCode: insurerCode ?? 'MAI01' }),
  });
  return handleResponse(res);
}

export async function listExtensionDevices(): Promise<{ devices: ExtensionDevice[] }> {
  const res = await fetch(`${API_URL}/api/connectors/extension/devices`, {
    credentials: 'include',
  });
  return handleResponse(res);
}

export async function revokeExtensionDevice(deviceId: number): Promise<{ success: boolean }> {
  const csrfToken = await getCsrfToken();
  const res = await fetch(`${API_URL}/api/connectors/extension/devices/${deviceId}`, {
    method: 'DELETE',
    credentials: 'include',
    headers: { 'X-CSRF-Token': csrfToken },
  });
  return handleResponse(res);
}
