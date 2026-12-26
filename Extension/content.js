/* =============================================================================
 * BienCouvert — Import MAIF (v0.1) — content script
 * Injecté uniquement sur https://*.maif.fr/*
 * -----------------------------------------------------------------------------
 * Ne lit JAMAIS les champs de connexion ni les mots de passe : seuls les
 * liens de documents (href + texte visible) sont lus, dans la page de
 * l'utilisateur, avec sa session. Aucune donnée n'est envoyée ailleurs que
 * vers l'API BienCouvert, et seulement quand l'utilisateur clique « Envoyer ».
 * ============================================================================= */
(function () {
  'use strict';

  function classifyTitle(title, cfg) {
    const t = (title || '').toLowerCase();
    const keywords = cfg.titleKeywords || {};
    for (const type of Object.keys(keywords)) {
      if (keywords[type].some((kw) => t.includes(String(kw).toLowerCase()))) return type;
    }
    return 'AUTRE';
  }

  function isExcluded(href, text, cfg) {
    const h = (href || '').toLowerCase();
    const t = (text || '').toLowerCase();
    if ((cfg.excludeUrlPatterns || []).some((p) => h.includes(String(p).toLowerCase()))) return true;
    if ((cfg.excludeTextPatterns || []).some((p) => t.includes(String(p).toLowerCase()))) return true;
    return false;
  }

  function pageTextContains(markers) {
    const text = document.body ? document.body.innerText.toLowerCase() : '';
    return (markers || []).some((m) => text.includes(String(m).toLowerCase()));
  }

  function scanDocuments(cfg) {
    const seen = new Set();
    const documents = [];
    const selectorList = (cfg.linkSelectors || ['a[href$=".pdf"]']).join(',');
    document.querySelectorAll(selectorList).forEach((a) => {
      try {
        const href = a.getAttribute('href');
        if (!href) return;
        const url = new URL(href, location.href).toString();
        if (!/^https?:/.test(url)) return;
        if (seen.has(url)) return;
        const text = (a.textContent || '').trim().replace(/\s+/g, ' ');
        if (isExcluded(url, text, cfg)) return;
        seen.add(url);
        const fileName = /\.pdf(\?|#|$)/i.test(url)
          ? decodeURIComponent(url.split('/').pop().split('?')[0].split('#')[0])
          : null;
        documents.push({
          title: text || fileName || 'Document',
          url,
          documentType: classifyTitle(text || fileName || '', cfg),
          // Le n° de contrat est extrait côté serveur, depuis le texte du PDF.
          contractNumber: null,
          fileName,
        });
      } catch (e) {
        /* lien invalide : ignoré */
      }
    });
    return documents;
  }

  async function fetchPdfAsArrayBuffer(url) {
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const contentType = res.headers.get('content-type') || '';
    const buf = await res.arrayBuffer();
    // Un lien qui renvoie une page HTML n'est pas un PDF direct (document à
    // générer sur maif.fr) : on le signale au lieu d'envoyer du HTML.
    if (contentType.includes('text/html')) throw new Error('NOT_A_PDF');
    if (buf.byteLength === 0) throw new Error('EMPTY_FILE');
    return buf;
  }

  async function loadBundledSelectors() {
    try {
      const res = await fetch(chrome.runtime.getURL('selectors-maif-v1.json'));
      return await res.json();
    } catch (e) {
      return null;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'BC_SCAN') {
      (async () => {
        const cfg = msg.selectors || (await loadBundledSelectors());
        if (!cfg) {
          sendResponse({ ok: false, error: 'NO_SELECTORS', message: 'Configuration de détection introuvable.' });
          return;
        }
        const loggedIn = pageTextContains(cfg.loggedInMarkers);
        const loginPage =
          !!document.querySelector('input[type="password"]') || pageTextContains(cfg.loginMarkers);
        const documents = loggedIn ? scanDocuments(cfg) : [];
        sendResponse({
          ok: true,
          loggedIn,
          loginPage,
          pageUrl: location.href,
          documents,
          selectorVersion: cfg.version,
        });
      })();
      return true; // réponse asynchrone
    }
    if (msg.type === 'BC_FETCH_PDF') {
      (async () => {
        try {
          const buf = await fetchPdfAsArrayBuffer(msg.url);
          sendResponse({ ok: true, url: msg.url, buffer: buf });
        } catch (e) {
          sendResponse({ ok: false, url: msg.url, error: e.message || 'FETCH_FAILED' });
        }
      })();
      return true; // réponse asynchrone
    }
    return false;
  });
})();
