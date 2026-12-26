// =============================================================================
// Extension navigateur — configuration des sélecteurs, versionnée (v1)
// -----------------------------------------------------------------------------
// La détection des documents sur maif.fr repose sur ces sélecteurs.
// Versionnés et servis par l'API (GET /extension/selectors) pour corriger la
// détection sans republier l'extension. L'extension embarque une copie de
// secours (Extension/selectors-maif-v1.json) utilisée si l'API est injoignable.
//
// Honnêteté v0.1 : ces sélecteurs sont GÉNÉRIQUES (liens PDF de la page +
// classification par mots-clés du titre, même logique que maif.ts). Ils n'ont
// pas encore été validés sur les vraies pages MAIF — c'est le test pilote
// avec un vrai compte qui fixera les sélecteurs v2 (voir NOTICE d'installation).
// =============================================================================

import { ConnectorError } from './types';

export const EXTENSION_SELECTOR_VERSION = 1;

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

export function getExtensionSelectors(insurerCode: string): ExtensionSelectorConfig {
  const normalized = (insurerCode || '').trim().toUpperCase();
  if (normalized === 'MAI01') return MAIF_SELECTORS_V1;
  throw new ConnectorError('UNKNOWN_INSURER', `Assureur non pris en charge par l’extension : ${insurerCode}`);
}
