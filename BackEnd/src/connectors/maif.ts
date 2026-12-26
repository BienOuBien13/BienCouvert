// =============================================================================
// Connecteur MAIF (MAI01) — pilote
// -----------------------------------------------------------------------------
// Sources (vérifiées le 26/12/2026) :
// - Connexion : maif.fr → « Mon compte » / « Espace personnel » (haut droite).
//   Identifiant : adresse e-mail OU numéro de sociétaire (7 chiffres + 1 lettre,
//   sur l'avis d'échéance). Mot de passe / « code personnel ».
//   FAQ officielle : https://www.maif.fr/annexes/questions-reponses-technique/espace-personnel
// - Contrats : « Mes contrats » (auto, habitation, santé, prévoyance, RC…).
// - Documents : attestations par contrat (carte verte auto, attestation
//   habitation, attestation scolaire), « Mes documents » (relevé
//   d'informations auto…).
// - 2FA : la MAIF parle de « code personnel » et d'« appareils de confiance »
//   ; aucune 2FA SMS systématique documentée → 'unknown', à confirmer au pilote.
//
// Les parsers ci-dessous sont « best-effort » (voir connectors/html.ts) : ils
// lisent le HTML des pages « Mes contrats » / « Mes documents » que
// l'utilisateur fournit. Ils ne se connectent jamais à maif.fr et ne
// contournent aucune protection.
// =============================================================================

import { detectProductType } from './productTypes';
import { extractAnchors, findFirstDateFr, resolveUrl, splitIntoBlocks, stripTags, toIsoDate } from './html';
import type { DetectedContract, DetectedDocument, InsurerConnectorConfig } from './types';

/** Numéro de sociétaire MAIF : 7 chiffres + 1 lettre. */
const MAIF_MEMBER_RE = /\b(\d{7}[A-Z])\b/;
/** Libellé générique « N° de contrat : XXX ». */
const CONTRACT_NO_RE = /(?:n°|nº|numéro|numero)\s*(?:de\s+)?contrat\s*:?\s*([A-Z0-9][A-Z0-9\- /.]{4,24})/i;
/** « Formule : X » / « Formule souscrite : X ». */
const FORMULA_RE = /formule(?:\s+souscrite|\s+choisie)?\s*:?\s*([A-Za-zÀ-ÿ0-9][^\n\r,;]{2,60})/i;
/** Dates « du JJ/MM/AAAA au JJ/MM/AAAA ». */
const DATE_RANGE_RE = /du\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\s+au\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/i;

function findContractNumber(text: string): string | null {
  const labeled = text.match(CONTRACT_NO_RE);
  if (labeled) return labeled[1].trim().replace(/\s+/g, ' ');
  const member = text.match(MAIF_MEMBER_RE);
  return member ? member[1] : null;
}

function parseContractBlock(blockHtml: string, baseUrl?: string): DetectedContract | null {
  const text = stripTags(blockHtml);
  if (text.length < 10) return null;
  const product = detectProductType(text);
  const contractNumber = findContractNumber(text);
  // Sans type ni numéro, ce bloc n'est probablement pas un contrat.
  if (!product && !contractNumber) return null;

  const formulaMatch = text.match(FORMULA_RE);
  const range = text.match(DATE_RANGE_RE);
  const startDate = range ? toIsoDate(range[1], range[2], range[3]) : findFirstDateFr(text);
  const endDate = range ? toIsoDate(range[4], range[5], range[6]) : null;
  const anchors = extractAnchors(blockHtml);
  const sourceUrl = anchors.length > 0 ? resolveUrl(anchors[0].href, baseUrl) : null;
  // Nom du produit : première phrase / premier segment significatif.
  const productName = (product?.labelFr ?? text.split(/[-–—|]/)[0]?.trim() ?? '').slice(0, 120) || null;

  return {
    insurerCode: 'MAI01',
    insuranceTypeCode: product?.code ?? null,
    insuranceTypeLabel: product?.labelFr ?? null,
    contractNumber,
    productName,
    formula: formulaMatch ? formulaMatch[1].trim() : null,
    startDate,
    endDate,
    status: endDate && endDate < new Date().toISOString().slice(0, 10) ? 'expired' : 'active',
    sourceUrl,
    rawLabel: text.slice(0, 300),
  };
}

export function parseMaifContractsPage(html: string, baseUrl = 'https://www.maif.fr/'): DetectedContract[] {
  const seen = new Set<string>();
  const contracts: DetectedContract[] = [];
  for (const block of splitIntoBlocks(html)) {
    const parsed = parseContractBlock(block, baseUrl);
    if (!parsed) continue;
    const key = `${parsed.insuranceTypeCode ?? '?'}|${parsed.contractNumber ?? parsed.productName ?? parsed.rawLabel.slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    contracts.push(parsed);
  }
  return contracts;
}

function classifyMaifDocumentTitle(title: string): DetectedDocument['documentType'] {
  const t = title.toLowerCase();
  if (t.includes('conditions particulières')) return 'CP';
  if (t.includes('conditions générales')) return 'CG';
  if (t.includes('attestation') || t.includes('carte verte')) return 'ATTESTATION';
  if (t.includes("avis d'échéance") || t.includes('avis echeance') || t.includes('appel de cotisation')) return 'AVIS_ECHEANCE';
  if (t.includes("relevé d'informations") || t.includes('releve d’informations') || t.includes("relevé d'information")) return 'RELEVE_INFORMATION';
  return 'AUTRE';
}

export function parseMaifDocumentsPage(html: string, baseUrl = 'https://www.maif.fr/'): DetectedDocument[] {
  const docs: DetectedDocument[] = [];
  const seen = new Set<string>();
  for (const anchor of extractAnchors(html)) {
    const href = anchor.href;
    const isPdf = /\.pdf(\?|#|$)/i.test(href) || /télécharger|telecharger|download/i.test(href);
    if (!isPdf) continue;
    const title = anchor.text || href.split('/').pop() || 'Document';
    const url = resolveUrl(href, baseUrl);
    if (seen.has(url)) continue;
    seen.add(url);
    const product = detectProductType(title);
    docs.push({
      title: title.slice(0, 200),
      url,
      documentType: classifyMaifDocumentTitle(title),
      contractNumber: findContractNumber(title),
      insuranceTypeCode: product?.code ?? null,
      fileName: /\.pdf(\?|#|$)/i.test(href) ? decodeURIComponent(href.split('/').pop()!.split('?')[0].split('#')[0]) : null,
    });
  }
  return docs;
}

export const maifConnector: InsurerConnectorConfig = {
  code: 'MAI01',
  name: 'MAIF',
  loginUrl: 'https://www.maif.fr/',
  homeUrl: 'https://www.maif.fr/',
  authMethod: 'e-mail ou numéro de sociétaire (7 chiffres + 1 lettre) + mot de passe / code personnel',
  twoFactor: 'unknown',
  steps: [
    {
      order: 1,
      title: 'Ouvrez votre espace MAIF',
      detail: 'Cliquez sur le bouton ci-dessous : il ouvre maif.fr dans un nouvel onglet. Cliquez ensuite sur « Mon compte » en haut à droite.',
    },
    {
      order: 2,
      title: 'Connectez-vous avec vos identifiants MAIF',
      detail: 'Saisissez votre adresse e-mail ou votre numéro de sociétaire (7 chiffres + 1 lettre, sur votre avis d’échéance), puis votre mot de passe / code personnel. BienCouvert ne voit jamais ces identifiants : vous les tapez uniquement sur le site de la MAIF.',
    },
    {
      order: 3,
      title: 'Retrouvez vos contrats',
      detail: 'Dans « Mes contrats », ouvrez chaque contrat (auto, habitation, santé…) : vous y trouverez vos attestations et vos documents contractuels.',
    },
    {
      order: 4,
      title: 'Téléchargez vos documents',
      detail: 'Téléchargez vos conditions particulières et vos attestations au format PDF (rubrique « Mes documents » pour le relevé d’informations auto).',
    },
    {
      order: 5,
      title: 'Déposez-les ici',
      detail: 'Glissez vos PDF dans la zone ci-dessous : BienCouvert détecte automatiquement l’assureur, le type de contrat et la formule, puis les charge dans votre portefeuille.',
    },
  ],
  contractsPageHint: 'Rubrique « Mes contrats » de l’espace personnel.',
  documentsPageHint: 'Par contrat (« Mes contrats » → contrat → documents) et rubrique « Mes documents » pour le relevé d’informations.',
  supportedDocumentTypes: ['CP', 'CG', 'ATTESTATION', 'AVIS_ECHEANCE', 'RELEVE_INFORMATION'],
  notes: [
    'La MAIF parle de « code personnel » et d’« appareils de confiance » : une vérification supplémentaire peut être demandée sur un nouvel appareil.',
    'L’application mobile « MAIF & Moi » donne accès aux mêmes documents.',
    'Les parsers HTML sont en version 1 : leur fiabilité sur les vraies pages MAIF doit être validée pendant le pilote.',
  ],
  parserVersion: 1,
  parseContractsPage: (html: string) => parseMaifContractsPage(html),
  parseDocumentsPage: (html: string, baseUrl?: string) => parseMaifDocumentsPage(html, baseUrl),
};
