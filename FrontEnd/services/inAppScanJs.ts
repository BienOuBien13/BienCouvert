// =============================================================================
// Script de scan du navigateur intégré (pilote MAIF) — SOURCE UNIQUE.
// -----------------------------------------------------------------------------
// Ce script est exécuté DANS la WebView du navigateur intégré
// (evaluateJavascript, via le plugin natif InAppBrowserPlugin) sur chaque
// page maif.fr visitée. Il ne fait que LIRE la page : type de page,
// présence d'une session, liens de documents. Il ne lit JAMAIS les champs
// de connexion : le seul test sur le mot de passe est la PRÉSENCE d'un
// champ input[type="password"] (détection de page de connexion) — sa valeur
// n'est jamais lue. Il ne modifie rien sur la page (aucun clic, aucune
// saisie).
//
// Le même contenu existe en copie dans android/InAppBrowserScan.js (pour
// lecture/relecture hors du bundle web) — ce fichier fait foi : en cas de
// divergence, recopier celui-ci vers InAppBrowserScan.js.
//
// Détection provisoire (v1) : mêmes marqueurs que l'extension
// (BackEnd/src/connectors/extensionSelectors.ts, v1 + pageKindMarkers v2).
// La cartographie des vraies pages MAIF fixera les sélecteurs v3 côté
// serveur — le front récupérera alors la config via
// GET /api/connectors/extension/selectors et reconstruira ce script.
// =============================================================================

export const INAPP_SCAN_JS = `(function () {
  'use strict';
  var CFG = {
    linkSelectors: ['a[href$=".pdf"]', 'a[href*=".pdf"]', 'a[download]', 'a[href*="telecharger"]', 'a[href*="download"]'],
    excludeUrlPatterns: ['deconnexion', 'logout', 'aide', 'faq', 'mentions-legales', 'conditions-generales-du-site', 'accessibilite', 'plan-du-site'],
    excludeTextPatterns: ['déconnexion', 'se déconnecter', 'aide', 'faq', 'mentions légales'],
    titleKeywords: {
      CP: ['conditions particulières'],
      CG: ['conditions générales'],
      ATTESTATION: ['attestation', 'carte verte'],
      AVIS_ECHEANCE: ["avis d'échéance", 'avis echeance', 'appel de cotisation'],
      RELEVE_INFORMATION: ["relevé d'informations", "relevé d'information"]
    },
    loggedInMarkers: ['déconnexion', 'mon compte', 'mes contrats', 'mes documents'],
    loginMarkers: ['se connecter', 'connexion', 'mot de passe', 'code personnel'],
    pageKindMarkers: {
      documents: ['mes documents', 'télécharger', 'attestation'],
      contracts: ['mes contrats', 'mes assurances']
    },
    // Signaux de blocage de la WebView par le site (à confirmer au test).
    blockedMarkers: [
      'navigateur non pris en charge',
      'navigateur n’est pas pris en charge',
      'ce navigateur n’est pas pris en charge',
      'disallowed_useragent',
      'this browser or app may not be secure',
      'navigateur non supporté'
    ]
  };
  function lower(s) { return (s || '').toLowerCase(); }
  function pageText() {
    return document.body ? document.body.innerText.toLowerCase() : '';
  }
  function hasAny(text, list) {
    for (var i = 0; i < (list || []).length; i++) {
      if (text.indexOf(String(list[i]).toLowerCase()) !== -1) return true;
    }
    return false;
  }
  function classifyTitle(title) {
    var t = lower(title);
    var keys = Object.keys(CFG.titleKeywords);
    for (var i = 0; i < keys.length; i++) {
      if (hasAny(t, CFG.titleKeywords[keys[i]])) return keys[i];
    }
    return 'AUTRE';
  }
  function isExcluded(href, text) {
    var h = lower(href);
    var t = lower(text);
    if (hasAny(h, CFG.excludeUrlPatterns)) return true;
    if (hasAny(t, CFG.excludeTextPatterns)) return true;
    return false;
  }
  function normalizeUrl(u) {
    try {
      var url = new URL(u);
      var keys = [];
      url.searchParams.forEach(function (_v, k) { keys.push(k); });
      for (var i = 0; i < keys.length; i++) {
        if (/^(utm_|fbclid|gclid|mc_)/i.test(keys[i])) url.searchParams.delete(keys[i]);
      }
      return url.toString();
    } catch (e) {
      return u;
    }
  }
  function detectPageKind(text) {
    if (document.querySelector('input[type="password"]') || hasAny(text, CFG.loginMarkers)) return 'login';
    if (hasAny(text, CFG.pageKindMarkers.documents)) return 'documents';
    if (hasAny(text, CFG.pageKindMarkers.contracts)) return 'contracts';
    return 'other';
  }
  function scanDocuments() {
    var seen = {};
    var documents = [];
    var selectorList = CFG.linkSelectors.join(',');
    var anchors = document.querySelectorAll(selectorList);
    for (var i = 0; i < anchors.length; i++) {
      try {
        var a = anchors[i];
        var href = a.getAttribute('href');
        if (!href) continue;
        var url = normalizeUrl(new URL(href, location.href).toString());
        if (!/^https?:/.test(url)) continue;
        if (seen[url]) continue;
        var text = (a.textContent || '').trim().replace(/\\s+/g, ' ');
        if (isExcluded(url, text)) continue;
        seen[url] = true;
        var fileName = null;
        if (/\\.pdf(\\?|#|$)/i.test(url)) {
          fileName = decodeURIComponent(url.split('/').pop().split('?')[0].split('#')[0]);
        }
        documents.push({
          title: text || fileName || 'Document',
          url: url,
          documentType: classifyTitle(text || fileName || ''),
          contractNumber: null, // extrait côté serveur, depuis le texte du PDF
          fileName: fileName
        });
      } catch (e) { /* lien invalide : ignoré */ }
    }
    return documents;
  }
  var text = pageText();
  var blockedReason = null;
  for (var b = 0; b < CFG.blockedMarkers.length; b++) {
    if (text.indexOf(CFG.blockedMarkers[b]) !== -1) { blockedReason = CFG.blockedMarkers[b]; break; }
  }
  var loggedIn = hasAny(text, CFG.loggedInMarkers);
  var loginPage = !!document.querySelector('input[type="password"]') || hasAny(text, CFG.loginMarkers);
  return JSON.stringify({
    url: location.href,
    loggedIn: loggedIn,
    loginPage: loginPage,
    pageKind: detectPageKind(text),
    blocked: blockedReason !== null,
    blockedReason: blockedReason,
    documents: loggedIn ? scanDocuments() : [],
    selectorVersion: 1
  });
})();`;
