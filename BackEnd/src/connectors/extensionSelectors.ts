// =============================================================================
// Extension navigateur — configuration des sélecteurs, versionnée (v3)
// -----------------------------------------------------------------------------
// La détection des documents sur maif.fr repose sur ces sélecteurs.
// Versionnés et servis par l'API (GET /extension/selectors) pour corriger la
// détection sans republier l'extension. L'extension embarque une copie de
// secours (Extension/selectors-maif-v3.json) utilisée si l'API est injoignable.
//
// v3 (26/12/2026, ~22h) — première correction à partir de la CARTOGRAPHIE
// RÉELLE (cartographie-maif-accueil-2026-12-26.md : accueil public observé
// 20h51–21h23, pages connectées observées 21h52, compte MAIF d'Hélène) :
//   - NOUVEAU champ `pageUrlPatterns` : détection du type de page par URL
//     (fiable), avant les marqueurs de texte. Motifs observés :
//       login     : connect.maif.fr, /connect/oic/login
//                   (page « Connexion », champ « E-mail ou n° sociétaire ou
//                   n° adhérent », bouton « Valider »)
//       home      : /mon-espace/accueil (« Bienvenue Helene »,
//                   « Vous êtes bien connecté(e) ») ; '/mon-espace/' en
//                   repli (toute autre page de l'espace connecté)
//       documents : /mon-espace/mes-documents (page « Documents et
//                   attestations », sections « Ma situation » et
//                   « Attestations et justificatifs »)
//       contracts : /mon-espace/mes-contrats — DEVINÉ par analogie avec
//                   /mon-espace/mes-documents, NON VÉRIFIÉ (la page
//                   « Mes contrats » n'a jamais été observée)
//       releve    : pas d'URL observée (le relevé d'information est une
//                   rubrique DE LA PAGE documents) → détection par texte
//                   uniquement, en dernier recours
//   - `pageKindMarkers` renforcés avec les titres de sections observés
//     (« documents et attestations », « attestations et justificatifs »,
//     « ma situation ») ; nouveaux kinds `home` et `releve`.
//   - `loginMarkers` : + « e-mail ou n° sociétaire » (libellé de champ
//     observé) et « activez votre espace personnel » (lien observé).
//   - `loggedInMarkers` : + « vous êtes bien connecté(e) » (bandeau observé
//     sur l'accueil connecté — prouve la session, pas la page : il figure
//     probablement sur toutes les pages connectées).
//   - `titleKeywords.RELEVE_INFORMATION` : + « relevé de sinistres »
//     (alias observé sur la page documents).
//   - Champs v1 INCHANGÉS (linkSelectors, exclude*, titleKeywords hors
//     RELEVE_INFORMATION) : la forme réelle des liens de téléchargement sur
//     la page documents (href .pdf directs ? liens JS ? boutons ?) n'a pas
//     été observée — aucun sélecteur CSS inventé, les génériques restent
//     le repli. C'est la principale incertitude restante de la v3.
//
// Compatibilité : les extensions v0.1/v2 ignorent les champs inconnus
// (pageUrlPatterns, kinds home/releve) ; la v2 avec content.js v3 les lit.
// Le type de page (`pageKind`) reste INFORMATIF côté extension v2 :
// background.js ne l'utilise pas pour décider l'envoi (la décision repose
// sur `loggedIn` + documents trouvés) — la v3 rend la détection exacte pour
// le journal d'activité et les règles futures.
// =============================================================================

import { ConnectorError } from './types';

export const EXTENSION_SELECTOR_VERSION = 3;

export interface ExtensionSelectorConfig {
  version: number;
  insurerCode: string;
  parserVersion: number;
  /** Sélecteurs CSS des liens candidats « documents ». */
  linkSelectors: string[];
  /** Motifs d'URL à exclure (déconnexion, aide, mentions légales…). */
  excludeUrlPatterns: string[];
  /** Motifs de texte de lien à exclure. */
  excludeTextPatterns: string[];
  /** Mots-clés de titre → type de document (même logique que maif.ts). */
  titleKeywords: Record<string, string[]>;
  /** Marqueurs de page connectée (présence = session active). */
  loggedInMarkers: string[];
  /** Marqueurs de page de connexion (présence = session expirée). */
  loginMarkers: string[];
  /**
   * Marqueurs de type de page (v2, renforcés en v3) : 'documents' |
   * 'contracts' | 'login' | 'home' | 'releve'. Repli textuel quand l'URL
   * n'est pas reconnue. Priorité dans le content script : URL d'abord,
   * puis ces marqueurs.
   */
  pageKindMarkers?: Record<string, string[]>;
  /**
   * Motifs d'URL par type de page (NOUVEAU v3). Sous-chaînes insensibles à
   * la casse, testées sur location.href. Priorité dans le content script :
   * login (champ mot de passe ou URL) → documents → contracts → home →
   * releve (texte seul) → marqueurs de texte → 'other'.
   * 'contracts' est DEVINÉ (non vérifié) ; 'releve' n'a pas d'URL observée.
   */
  pageUrlPatterns?: Record<string, string[]>;
  /** Réglages d'envoi automatique suggérés par défaut (v2, inchangé). */
  autoSendDefaults?: { enabled: boolean; askBeforeSend: boolean };
}

export const MAIF_SELECTORS_V1: ExtensionSelectorConfig = {
  version: 1,
  insurerCode: 'MAI01',
  parserVersion: 1,
  linkSelectors: [
    'a[href$=".pdf"]',
    'a[href*=".pdf"]',
    'a[download]',
    'a[href*="telecharger"]',
    'a[href*="download"]',
  ],
  excludeUrlPatterns: [
    'deconnexion',
    'logout',
    'aide',
    'faq',
    'mentions-legales',
    'conditions-generales-du-site',
    'accessibilite',
    'plan-du-site',
  ],
  excludeTextPatterns: ['déconnexion', 'se déconnecter', 'aide', 'faq', 'mentions légales'],
  titleKeywords: {
    CP: ['conditions particulières'],
    CG: ['conditions générales'],
    ATTESTATION: ['attestation', 'carte verte'],
    AVIS_ECHEANCE: ["avis d'échéance", 'avis echeance', 'appel de cotisation'],
    RELEVE_INFORMATION: ["relevé d'informations", "relevé d'information"],
  },
  loggedInMarkers: ['déconnexion', 'mon compte', 'mes contrats', 'mes documents'],
  loginMarkers: ['se connecter', 'connexion', 'mot de passe', 'code personnel'],
};

/**
 * v2 : détection strictement identique à la v1 + marqueurs de type de page
 * et réglages par défaut de l'envoi automatique. Conservée pour référence.
 */
export const MAIF_SELECTORS_V2: ExtensionSelectorConfig = {
  ...MAIF_SELECTORS_V1,
  version: 2,
  pageKindMarkers: {
    documents: ['mes documents', 'vos documents'],
    contracts: ['mes contrats', 'vos contrats'],
    login: ['se connecter', 'mot de passe', 'code personnel'],
  },
  autoSendDefaults: { enabled: true, askBeforeSend: false },
};

/**
 * v3 : première version ancrée sur la cartographie réelle (26/12/2026).
 * Voir l'en-tête du fichier pour le détail observé vs deviné.
 * À remplacer par la v4 quand les pages « Mes contrats » et les liens de
 * téléchargement effectifs auront été observés.
 */
export const MAIF_SELECTORS_V3: ExtensionSelectorConfig = {
  ...MAIF_SELECTORS_V2,
  version: 3,
  titleKeywords: {
    ...MAIF_SELECTORS_V2.titleKeywords,
    RELEVE_INFORMATION: ["relevé d'informations", "relevé d'information", 'relevé de sinistres'],
  },
  loggedInMarkers: [...MAIF_SELECTORS_V2.loggedInMarkers, 'vous êtes bien connecté(e)'],
  loginMarkers: [
    ...MAIF_SELECTORS_V2.loginMarkers,
    'e-mail ou n° sociétaire',
    'activez votre espace personnel',
  ],
  pageKindMarkers: {
    login: ['se connecter', 'mot de passe', 'code personnel', 'e-mail ou n° sociétaire', 'activez votre espace personnel'],
    home: ['vous êtes bien connecté(e)'],
    documents: ['documents et attestations', 'attestations et justificatifs', 'ma situation', 'mes documents', 'vos documents'],
    contracts: ['mes contrats', 'vos contrats'],
    releve: ["relevé d'information", 'relevé de sinistres'],
  },
  pageUrlPatterns: {
    login: ['connect.maif.fr', '/connect/oic/login'],
    home: ['/mon-espace/accueil', '/mon-espace/'],
    documents: ['/mon-espace/mes-documents', '/mes-documents'],
    contracts: ['/mon-espace/mes-contrats', '/mes-contrats'],
    releve: [],
  },
  autoSendDefaults: { enabled: true, askBeforeSend: false },
};

export function getExtensionSelectors(insurerCode: string): ExtensionSelectorConfig {
  const normalized = (insurerCode || '').trim().toUpperCase();
  if (normalized === 'MAI01') return MAIF_SELECTORS_V3;
  throw new ConnectorError('UNKNOWN_INSURER', `Assureur non pris en charge par l’extension : ${insurerCode}`);
}
