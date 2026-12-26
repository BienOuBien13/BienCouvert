/* =============================================================================
 * BienCouvert — Import MAIF (v0.1) — service worker (Manifest V3)
 * -----------------------------------------------------------------------------
 * Rôle : file d'envoi, appels API, état. Aucun secret embarqué : le seul
 * credential est le token d'appareil opaque, stocké en chrome.storage.local
 * (jamais sync), obtenu par code d'appariement à usage unique.
 * Aucun identifiant MAIF n'est lu, stocké ou transmis, jamais.
 * ============================================================================= */

const API_BASE = 'https://api.biencouvert.fr';
const INSURER = 'MAI01';
const API = {
  pair: `${API_BASE}/api/connectors/extension/pair`,
  import: `${API_BASE}/api/connectors/extension/import`,
  selectors: `${API_BASE}/api/connectors/extension/selectors?insurer=${INSURER}`,
  revokeMe: `${API_BASE}/api/connectors/extension/devices/me`,
};

async function getStored() {
  return chrome.storage.local.get(['bc_device', 'bc_lastSync', 'bc_recentImports', 'bc_lastError']);
}

async function setStored(patch) {
  await chrome.storage.local.set(patch);
}

async function apiJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || data.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.error;
    throw err;
  }
  return data;
}

async function getSelectors(token) {
  try {
    return await apiJson(API.selectors, { headers: { Authorization: `Bearer ${token}` } });
  } catch (e) {
    // API injoignable : copie embarquée (sélecteurs v1).
    const res = await fetch(chrome.runtime.getURL('selectors-maif-v1.json'));
    return await res.json();
  }
}

async function findMaifTab() {
  const tabs = await chrome.tabs.query({ url: 'https://*.maif.fr/*' });
  return tabs.find((t) => t.id !== undefined) || null;
}

async function sendToTab(tabId, msg) {
  return chrome.tabs.sendMessage(tabId, msg);
}

async function handleScan() {
  const { bc_device } = await getStored();
  if (!bc_device || !bc_device.token) {
    return { ok: false, error: 'NOT_PAIRED', message: 'Extension non associée — saisissez votre code d’appariement.' };
  }
  const tab = await findMaifTab();
  if (!tab) {
    return {
      ok: false,
      error: 'NO_MAIF_TAB',
      message: 'Ouvrez maif.fr dans un onglet et connectez-vous à votre espace personnel.',
    };
  }
  let selectors = null;
  try {
    selectors = await getSelectors(bc_device.token);
  } catch (e) {
    selectors = null;
  }
  let scan;
  try {
    scan = await sendToTab(tab.id, { type: 'BC_SCAN', selectors });
  } catch (e) {
    return {
      ok: false,
      error: 'CONTENT_SCRIPT_MISSING',
      message: 'Rechargez la page maif.fr puis réessayez (l’extension vient d’être installée).',
    };
  }
  if (!scan || !scan.ok) {
    return { ok: false, error: scan?.error || 'SCAN_FAILED', message: scan?.message || 'Analyse de la page impossible.' };
  }
  if (!scan.loggedIn) {
    return {
      ok: false,
      error: 'SESSION_EXPIRED',
      message: 'Votre session MAIF a expiré — reconnectez-vous sur maif.fr, puis relancez l’analyse.',
      tabId: tab.id,
    };
  }
  if (scan.documents.length === 0) {
    return {
      ok: false,
      error: 'NO_DOCUMENTS',
      message:
        'Aucun document détecté sur cette page — MAIF a peut-être modifié sa page. Utilisez le dépôt manuel dans BienCouvert.',
      tabId: tab.id,
      pageUrl: scan.pageUrl,
    };
  }
  return { ok: true, tabId: tab.id, documents: scan.documents, selectorVersion: scan.selectorVersion };
}

async function handleSend(documents) {
  const { bc_device } = await getStored();
  if (!bc_device || !bc_device.token) {
    return { ok: false, error: 'NOT_PAIRED', message: 'Extension non associée — saisissez votre code d’appariement.' };
  }
  const tab = await findMaifTab();
  if (!tab) {
    return { ok: false, error: 'NO_MAIF_TAB', message: 'Ouvrez maif.fr dans un onglet et connectez-vous.' };
  }
  const form = new FormData();
  const metaDocs = [];
  const failed = [];
  for (const doc of documents) {
    try {
      const res = await sendToTab(tab.id, { type: 'BC_FETCH_PDF', url: doc.url });
      if (!res || !res.ok) {
        failed.push({
          title: doc.title,
          reason:
            res?.error === 'NOT_A_PDF'
              ? 'Le lien ne donne pas directement un PDF (document à générer sur maif.fr) — déposez-le manuellement.'
              : 'Téléchargement impossible depuis maif.fr.',
        });
        continue;
      }
      const blob = new Blob([res.buffer], { type: 'application/pdf' });
      const fileName = doc.fileName || 'document.pdf';
      form.append('files', blob, fileName);
      metaDocs.push({
        fileName,
        title: doc.title,
        documentType: doc.documentType,
        contractNumber: doc.contractNumber,
      });
    } catch (e) {
      failed.push({ title: doc.title, reason: 'Téléchargement impossible depuis maif.fr.' });
    }
  }
  if (metaDocs.length === 0) {
    return { ok: false, error: 'NO_PDF', message: 'Aucun PDF n’a pu être récupéré sur maif.fr.', failed };
  }
  form.append('insurerCode', INSURER);
  form.append('metadata', JSON.stringify({ insurerCode: INSURER, documents: metaDocs }));
  let result;
  try {
    const res = await fetch(API.import, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bc_device.token}` },
      body: form,
    });
    result = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(result.message || result.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.code = result.error;
      throw err;
    }
  } catch (e) {
    if (e.status === 401 || e.code === 'INVALID_DEVICE_TOKEN' || e.code === 'MISSING_DEVICE_TOKEN') {
      await setStored({ bc_device: null });
      return {
        ok: false,
        error: 'NEEDS_PAIRING',
        message: 'Association expirée ou révoquée — générez un nouveau code dans BienCouvert.',
      };
    }
    if (e.code === 'CONNECTORS_DISABLED') {
      return {
        ok: false,
        error: 'CONNECTORS_DISABLED',
        message: 'La fonction est désactivée côté BienCouvert (validation juridique en cours).',
      };
    }
    return { ok: false, error: 'UPLOAD_FAILED', message: `Envoi impossible (${e.message}). Réessayez.`, failed };
  }
  const summary = {
    ok: true,
    imported: result.imported || [],
    skipped: [...(result.skipped || []), ...failed.map((f) => ({ fileName: f.title, reason: f.reason }))],
    duplicates: result.duplicates || 0,
  };
  await setStored({
    bc_lastSync: new Date().toISOString(),
    bc_recentImports: summary.imported.map((d) => ({
      fileName: d.fileName,
      userCgId: d.userCgId,
      at: new Date().toISOString(),
    })),
    bc_lastError: null,
  });
  return summary;
}

async function handlePair(code, deviceName) {
  const result = await apiJson(API.pair, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, deviceName }),
  });
  await setStored({
    bc_device: {
      token: result.token,
      deviceId: result.deviceId,
      userEmail: result.userEmail,
      expiresAt: result.expiresAt,
      deviceName: deviceName || 'Extension navigateur',
    },
    bc_lastError: null,
  });
  return { ok: true, userEmail: result.userEmail };
}

async function handleUnpair() {
  const { bc_device } = await getStored();
  if (bc_device && bc_device.token) {
    try {
      await fetch(API.revokeMe, { method: 'DELETE', headers: { Authorization: `Bearer ${bc_device.token}` } });
    } catch (e) {
      /* Révocation best-effort : le token est effacé localement dans tous les cas. */
    }
  }
  await setStored({ bc_device: null, bc_lastSync: null, bc_recentImports: [] });
  return { ok: true };
}

async function handleState() {
  const data = await getStored();
  return {
    paired: !!(data.bc_device && data.bc_device.token),
    device: data.bc_device
      ? {
          deviceName: data.bc_device.deviceName,
          userEmail: data.bc_device.userEmail,
          expiresAt: data.bc_device.expiresAt,
        }
      : null,
    lastSync: data.bc_lastSync || null,
    recentImports: data.bc_recentImports || [],
    lastError: data.bc_lastError || null,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === 'BC_GET_STATE') sendResponse(await handleState());
      else if (msg.type === 'BC_PAIR') sendResponse(await handlePair(msg.code, msg.deviceName));
      else if (msg.type === 'BC_UNPAIR') sendResponse(await handleUnpair());
      else if (msg.type === 'BC_SCAN') sendResponse(await handleScan());
      else if (msg.type === 'BC_SEND') sendResponse(await handleSend(msg.documents || []));
      else sendResponse({ ok: false, error: 'UNKNOWN_MESSAGE' });
    } catch (e) {
      sendResponse({ ok: false, error: e.code || 'ERROR', message: e.message || 'Erreur inattendue.' });
    }
  })();
  return true; // réponse asynchrone
});
