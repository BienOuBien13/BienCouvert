/* =============================================================================
 * BienCouvert — Import MAIF (v2 « automatique ») — popup
 * Toute la logique métier vit dans background.js ; la popup ne fait
 * qu'afficher l'état et relayer les clics de l'utilisateur.
 *
 * v2 : consentement à l'envoi automatique (case horodatée, révocable),
 * réglages (envoi auto, demander avant d'envoyer, types de documents),
 * file d'attente des documents à valider, journal d'activité, bouton
 * « Vérifier maintenant ». Le parcours manuel v0.1 (Analyser / Envoyer)
 * est conservé comme repli.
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
let currentState = null;

function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleString('fr-FR');
  } catch (e) {
    return '';
  }
}

async function refresh() {
  showError(null);
  const state = await send({ type: 'BC_GET_STATE' });
  currentState = state;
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
    (state.lastSync ? `<br>Dernière synchronisation : ${escapeHtml(fmtDate(state.lastSync))}` : '') +
    (state.lastAutoScanAt ? `<br>Dernière vérification : ${escapeHtml(fmtDate(state.lastAutoScanAt))}` : '');

  // Consentement + réglages
  const consent = state.consent || { granted: false };
  $('consent-auto').checked = consent.granted === true;
  $('consent-date').textContent = consent.granted && consent.grantedAt
    ? `Consentement accordé le ${fmtDate(consent.grantedAt)}.`
    : 'Envoi automatique coupé : aucun document n’est envoyé sans votre accord.';
  $('settings').classList.toggle('hidden', consent.granted !== true);
  const settings = state.settings || {};
  $('set-autosend').checked = settings.autoSend !== false;
  $('set-ask').checked = settings.askBeforeSend === true;
  renderDocTypes(settings.docTypes || {});

  // Statut de l'envoi automatique
  const status = $('auto-status');
  const todayKey = (() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  if (consent.granted !== true) {
    status.innerHTML = '<span class="warn">Envoi automatique : coupé (consentement non accordé).</span>';
  } else if (state.quotaDay === todayKey) {
    status.innerHTML = '<span class="warn">Envoi automatique : quota du jour atteint — les nouveaux documents seront repris demain à 9h.</span>';
  } else if (settings.autoSend === false) {
    status.innerHTML = '<span class="warn">Envoi automatique : en pause (réglage désactivé).</span>';
  } else if (state.backoffUntil && new Date(state.backoffUntil).getTime() > Date.now()) {
    status.innerHTML = `<span class="warn">Envoi automatique : en pause temporaire (erreur récente, reprise vers ${escapeHtml(fmtDate(state.backoffUntil))}).</span>`;
  } else {
    status.innerHTML = '<span class="ok">Envoi automatique : actif — vérification à chaque page MAIF visitée (au plus 1 fois par heure et par page) et toutes les 5 min.</span>';
  }

  renderPending(state.pending || []);
  renderActivity(state.activity || []);

  if (state.recentImports && state.recentImports.length > 0) {
    $('recent').innerHTML =
      '<strong>Derniers imports :</strong><br>' +
      state.recentImports.map((d) => `• ${escapeHtml(d.fileName)}`).join('<br>');
  } else {
    $('recent').innerHTML = '';
  }
  if (state.lastError) showError(state.lastError);
}

function renderDocTypes(docTypes) {
  $('doc-types').innerHTML = Object.keys(DOC_TYPE_LABELS)
    .map(
      (t) =>
        `<label class="check-row small"><input type="checkbox" data-doctype="${t}" ` +
        `${docTypes[t] !== false ? 'checked' : ''}>` +
        `<span>${escapeHtml(DOC_TYPE_LABELS[t])}</span></label>`
    )
    .join('');
}

function renderPending(pending) {
  const wrap = $('pending-wrap');
  if (!pending.length) {
    wrap.classList.add('hidden');
    $('pending').innerHTML = '';
    return;
  }
  wrap.classList.remove('hidden');
  $('pending').innerHTML = pending
    .map(
      (d) =>
        `<label class="doc pending-doc"><input type="checkbox" data-pending-url="${escapeHtml(d.url)}" checked>` +
        `<span class="title">${escapeHtml(d.title)}</span>` +
        `<span class="type">${escapeHtml(DOC_TYPE_LABELS[d.documentType] || d.documentType)}</span></label>`
    )
    .join('');
}

function renderActivity(activity) {
  const box = $('activity');
  if (!activity.length) {
    box.innerHTML = '';
    return;
  }
  box.innerHTML =
    '<strong>Activité récente :</strong><br>' +
    activity
      .slice(0, 8)
      .map((a) => `• ${escapeHtml(fmtDate(a.at))} — ${escapeHtml(a.text)}`)
      .join('<br>');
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

function selectedPendingUrls() {
  return [...document.querySelectorAll('input[data-pending-url]:checked')].map((el) =>
    el.getAttribute('data-pending-url')
  );
}

async function pushSettings() {
  const docTypes = {};
  document.querySelectorAll('input[data-doctype]').forEach((el) => {
    docTypes[el.getAttribute('data-doctype')] = el.checked;
  });
  await send({
    type: 'BC_SET_SETTINGS',
    settings: {
      autoSend: $('set-autosend').checked,
      askBeforeSend: $('set-ask').checked,
      docTypes,
    },
  });
  await refresh();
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

  $('consent-auto').addEventListener('change', async () => {
    showError(null);
    const res = await send({ type: 'BC_SET_CONSENT', granted: $('consent-auto').checked });
    if (!res.ok) showError(res.message || 'Impossible de modifier le consentement.');
    await refresh();
  });

  $('set-autosend').addEventListener('change', pushSettings);
  $('set-ask').addEventListener('change', pushSettings);
  $('doc-types').addEventListener('change', pushSettings);

  $('btn-open-maif').addEventListener('click', () => {
    chrome.tabs.create({ url: 'https://www.maif.fr/' });
  });

  $('btn-autoscan').addEventListener('click', async () => {
    showError(null);
    $('btn-autoscan').disabled = true;
    $('btn-autoscan').textContent = 'Vérification…';
    const res = await send({ type: 'BC_AUTO_SCAN' });
    $('btn-autoscan').disabled = false;
    $('btn-autoscan').textContent = 'Vérifier maintenant';
    if (!res.ok) showError(res.message || 'Vérification impossible.');
    await refresh();
  });

  $('btn-approve').addEventListener('click', async () => {
    const urls = selectedPendingUrls();
    if (!urls.length) {
      showError('Sélectionnez au moins un document à envoyer.');
      return;
    }
    showError(null);
    $('btn-approve').disabled = true;
    const res = await send({ type: 'BC_APPROVE_PENDING', urls });
    $('btn-approve').disabled = false;
    if (!res.ok) {
      showError(res.message || 'Envoi impossible.');
      return;
    }
    renderResult(res);
    await refresh();
  });

  $('btn-dismiss').addEventListener('click', async () => {
    const urls = selectedPendingUrls();
    if (!urls.length) {
      showError('Sélectionnez au moins un document à ignorer.');
      return;
    }
    await send({ type: 'BC_DISMISS_PENDING', urls });
    await refresh();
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
    if (!window.confirm('Dissocier cette extension de votre compte BienCouvert ? L’envoi automatique sera coupé.')) return;
    await send({ type: 'BC_UNPAIR' });
    scannedDocs = [];
    $('docs').innerHTML = '';
    $('result').innerHTML = '';
    await refresh();
  });
});
