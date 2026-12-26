/* =============================================================================
 * BienCouvert — Import MAIF (v2 « automatique ») — content script
 * Injecté uniquement sur https://*.maif.fr/*
 * -----------------------------------------------------------------------------
 * v2 vs v0.1 :
 *  - Détecte le TYPE de page (documents / contrats / connexion / autre) via
 *    les marqueurs optionnels `pageKindMarkers` de la config (v2) — la v1,
 *    qui n'a pas ces marqueurs, continue de fonctionner (pageKind = 'other').
 *  - Normalise les URL de documents (supprime les paramètres de suivi
 *    utm_*, fbclid, gclid) pour une déduplication fiable côté extension.
 *  - Le reste est inchangé : scan des liens PDF + téléchargement via la
 *    session de l'utilisateur.
 * v3 (26/12/2026) : détection du type de page par URL d'abord
 *  (`pageUrlPatterns` de la config v3, ancrés sur la cartographie réelle :
 *  /mon-espace/mes-documents, /mon-espace/accueil, connect.maif.fr),
 *  puis marqueurs de texte en repli ; nouveaux kinds `home` (accueil de
 *  l'espace connecté) et `releve` (relevé d'information, texte seul —
 *  ses libellés apparaissent aussi sur la page documents, d'où sa
 *  priorité basse). La copie de secours embarquée passe en v3
 *  (selectors-maif-v3.json).
 *
 * Ne lit JAMAIS les champs de connexion ni les mots de passe : seuls les
 * liens de documents (href + texte visible) sont lus, dans la page de
 * l'utilisateur, avec sa session. Le seul test sur le mot de passe est la
 * PRÉSENCE d'un champ input[type="password"] (détection de page de
 * connexion) — sa valeur n'est jamais lue. Aucune donnée n'est envoyée
 * ailleurs que vers l'API BienCouvert.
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

  /**
   * Type de page : 'documents' | 'contracts' | 'login' | 'home' | 'releve' | 'other'.
   * v3 : l'URL décide d'abord (motifs `pageUrlPatterns`, fiables), les
   * marqueurs de texte ne servent qu'en repli. Ordre voulu :
   *   1. connexion : champ mot de passe présent, ou URL de connexion ;
   *   2. URL connues : documents, puis contrats, puis accueil — dans cet
   *      ordre, car '/mon-espace/' (repli accueil) subsume les autres ;
   *   3. relevé d'information (texte seul) — après les URL, car ses libellés
   *      apparaissent aussi comme liens sur la page documents ;
   *   4. marqueurs de texte (v2) : documents, contrats, accueil.
   * Le kind reste informatif côté extension v2 (background.js ne l'utilise
   * pas pour décider l'envoi) ; il sert au journal et aux règles futures.
   */
  function detectPageKind(cfg) {
    const markers = cfg.pageKindMarkers || {};
    const urlPatterns = cfg.pageUrlPatterns || {};
    const text = document.body ? document.body.innerText.toLowerCase() : '';
    const href = location.href.toLowerCase();
    const has = (list) => (list || []).some((m) => text.includes(String(m).toLowerCase()));
    const urlHas = (list) => (list || []).some((p) => href.includes(String(p).toLowerCase()));
    if (document.querySelector('input[type="password"]') || urlHas(urlPatterns.login)) return 'login';
    if (urlHas(urlPatterns.documents)) return 'documents';
    if (urlHas(urlPatterns.contracts)) return 'contracts';
    if (urlHas(urlPatterns.home)) return 'home';
    if (has(markers.releve)) return 'releve';
    if (has(markers.login)) return 'login';
    if (has(markers.documents)) return 'documents';
    if (has(markers.contracts)) return 'contracts';
    if (has(markers.home)) return 'home';
    return 'other';
  }

  /** Supprime les paramètres de suivi pour une clé de déduplication stable. */
  function normalizeUrl(u) {
    try {
      const url = new URL(u);
      [...url.searchParams.keys()].forEach((k) => {
        if (/^(utm_|fbclid|gclid|mc_)/i.test(k)) url.searchParams.delete(k);
      });
      return url.toString();
    } catch (e) {
      return u;
    }
  }

  function scanDocuments(cfg) {
    const seen = new Set();
    const documents = [];
    const selectorList = (cfg.linkSelectors || ['a[href$=".pdf"]']).join(',');
    document.querySelectorAll(selectorList).forEach((a) => {
      try {
        const href = a.getAttribute('href');
        if (!href) return;
        const url = normalizeUrl(new URL(href, location.href).toString());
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
      const res = await fetch(chrome.runtime.getURL('selectors-maif-v3.json'));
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
        const pageKind = detectPageKind(cfg);
        const documents = loggedIn ? scanDocuments(cfg) : [];
        sendResponse({
          ok: true,
          loggedIn,
          loginPage,
          pageKind,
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
