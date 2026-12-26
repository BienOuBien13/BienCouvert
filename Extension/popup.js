/* =============================================================================
 * BienCouvert — Import MAIF (v0.1) — popup
 * Toute la logique métier vit dans background.js ; la popup ne fait
 * qu'afficher l'état et relayer les clics de l'utilisateur.
 * ============================================================================= */

const $ = (id) => document.getElementById(id);

function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (res) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: 'EXTENSION_ERROR', message: chrome.runtime.lastError.message });
      } else {
        resolve(res || { ok: false, error: 'NO_RESPONSE', message: 'Aucune réponse du service worker.' });
      }
    });
  });
}

function showError(message) {
  const el = $('error');
  if (!message) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = message;
  el.classList.remove('hidden');
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const DOC_TYPE_LABELS = {
  CP: 'Conditions particulières',
  CG: 'Conditions générales',
  ATTESTATION: 'Attestation',
  AVIS_ECHEANCE: 'Avis d’échéance',
  RELEVE_INFORMATION: 'Relevé d’infos',
  AUTRE: 'Document',
};

let scannedDocs = [];

async function refresh() {
  showError(null);
  const state = await send({ type: 'BC_GET_STATE' });
  if (!state.paired) {
    $('view-pair').classList.remove('hidden');
    $('view-main').classList.add('hidden');
    return;
  }
  $('view-pair').classList.add('hidden');
  $('view-main').classList.remove('hidden');
  const device = state.device || {};
  $('device-info').innerHTML =
    `Associée au compte <strong>${escapeHtml(device.userEmail || '')}</strong>` +
    (device.expiresAt ? `<br>Association valable jusqu’au ${escapeHtml(new Date(device.expiresAt).toLocaleDateString('fr-FR'))}` : '') +
    (state.lastSync ? `<br>Dernière synchronisation : ${escapeHtml(new Date(state.lastSync).toLocaleString('fr-FR'))}` : '');
  if (state.recentImports && state.recentImports.length > 0) {
    $('recent').innerHTML =
      '<strong>Derniers imports :</strong><br>' +
      state.recentImports.map((d) => `• ${escapeHtml(d.fileName)}`).join('<br>');
  } else {
    $('recent').innerHTML = '';
  }
  if (state.lastError) showError(state.lastError);
}

function renderDocs(docs) {
  scannedDocs = docs;
  const box = $('docs');
  box.innerHTML = docs
    .map(
      (d) =>
        `<div class="doc"><span class="title">${escapeHtml(d.title)}</span>` +
        `<span class="type">${escapeHtml(DOC_TYPE_LABELS[d.documentType] || d.documentType)}</span></div>`
    )
    .join('');
  const btnSend = $('btn-send');
  btnSend.classList.remove('hidden');
  btnSend.textContent = `Envoyer ${docs.length} document${docs.length > 1 ? 's' : ''} à BienCouvert`;
  $('result').innerHTML = '';
}

function renderResult(summary) {
  const parts = [];
  if (summary.imported.length > 0) {
    parts.push(
      `<p class="ok">✓ ${summary.imported.length} document(s) importé(s) — retrouvez-les dans votre portefeuille BienCouvert.</p>`
    );
  }
  if (summary.duplicates > 0) {
    parts.push(`<p class="warn">${summary.duplicates} doublon(s) déjà présent(s) — non ré-importé(s).</p>`);
  }
  if (summary.skipped.length > 0) {
    parts.push(
      '<p class="warn">Non importés :</p><ul>' +
        summary.skipped.map((s) => `<li>${escapeHtml(s.fileName)} — ${escapeHtml(s.reason)}</li>`).join('') +
        '</ul>'
    );
  }
  if (summary.imported.length === 0 && summary.duplicates === 0 && summary.skipped.length === 0) {
    parts.push('<p class="warn">Aucun document importé.</p>');
  }
  $('result').innerHTML = parts.join('');
  $('btn-send').classList.add('hidden');
  scannedDocs = [];
}

document.addEventListener('DOMContentLoaded', () => {
  refresh();

  $('btn-get-code').addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://www.biencouvert.fr' });
  });

  $('btn-pair').addEventListener('click', async () => {
    showError(null);
    const code = $('pair-code').value.trim();
    if (!/^\d{6}$/.test(code)) {
      showError('Saisissez le code à 6 chiffres affiché dans BienCouvert.');
      return;
    }
    $('btn-pair').disabled = true;
    const res = await send({ type: 'BC_PAIR', code, deviceName: 'Chrome — extension MAIF' });
    $('btn-pair').disabled = false;
    if (!res.ok) {
      showError(res.message || 'Association impossible — vérifiez le code et réessayez.');
      return;
    }
    $('pair-code').value = '';
    await refresh();
  });

  $('btn-open-maif').addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://www.maif.fr/' });
  });

  $('btn-scan').addEventListener('click', async () => {
    showError(null);
    $('result').innerHTML = '';
    $('btn-scan').disabled = true;
    $('btn-scan').textContent = 'Analyse en cours…';
    const res = await send({ type: 'BC_SCAN' });
    $('btn-scan').disabled = false;
    $('btn-scan').textContent = 'Analyser mes documents MAIF';
    if (!res.ok) {
      showError(res.message || 'Analyse impossible.');
      if (res.error === 'NO_MAIF_TAB' || res.error === 'SESSION_EXPIRED') {
        chrome.tabs.create({ url: 'https://www.maif.fr/' });
      }
      if (res.error === 'NOT_PAIRED' || res.error === 'NEEDS_PAIRING') await refresh();
      return;
    }
    renderDocs(res.documents);
  });

  $('btn-send').addEventListener('click', async () => {
    showError(null);
    $('btn-send').disabled = true;
    $('btn-send').textContent = 'Envoi en cours…';
    const res = await send({ type: 'BC_SEND', documents: scannedDocs });
    $('btn-send').disabled = false;
    if (!res.ok) {
      showError(res.message || 'Envoi impossible.');
      $('btn-send').textContent = `Envoyer ${scannedDocs.length} document(s) à BienCouvert`;
      if (res.error === 'NOT_PAIRED' || res.error === 'NEEDS_PAIRING') await refresh();
      return;
    }
    renderResult(res);
    await refresh();
  });

  $('btn-open-app').addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://www.biencouvert.fr' });
  });

  $('btn-unpair').addEventListener('click', async () => {
    if (!window.confirm('Dissocier cette extension de votre compte BienCouvert ?')) return;
    await send({ type: 'BC_UNPAIR' });
    scannedDocs = [];
    $('docs').innerHTML = '';
    $('result').innerHTML = '';
    await refresh();
  });
});
