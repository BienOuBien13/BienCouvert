// =============================================================================
// Connecteur AXA (AXA01)
// -----------------------------------------------------------------------------
// Sources (vérifiées le 26/12/2026) :
// - Connexion : axa.fr → « Espace client » (haut droite), ou directement
//   https://espaceclient.axa.fr/ . Identifiant : adresse e-mail ou numéro de
//   client ; mot de passe (clavier virtuel sur certaines pages).
// - 2FA : après la saisie des identifiants, un code à usage unique est envoyé
//   par SMS ou e-mail (vérification renouvelée périodiquement). C'est le point
//   dur de l'automatisation : sans ce code, fourni par l'utilisateur au moment
//   de la connexion, aucune session ne peut s'ouvrir.
// - Contrats : tableau de bord unifié (auto, habitation, santé, prévoyance,
//   épargne). Première activation : numéro de contrat + e-mail.
// - Documents : rubrique « Mes documents » (attestations, conditions
//   particulières, avis d'échéance) ; relevé de situation auto via
//   « Mon assurance auto » → « Mes documents » ; carte de tiers payant via
//   « Mon assurance santé ».
// - Les parsers sont « best-effort » (voir connectors/html.ts) et ne se
//   connectent jamais à axa.fr.
// =============================================================================

import { detectProductType } from './productTypes';
import { extractAnchors, findFirstDateFr, resolveUrl, splitIntoBlocks, stripTags, toIsoDate } from './html';
import type { DetectedContract, DetectedDocument, InsurerConnectorConfig } from './types';

/** Libellé générique « N° de contrat : XXX ». */
const CONTRACT_NO_RE = /(?:n°|nº|numéro|numero)\s*(?:de\s+)?contrat\s*:?\s*([A-Z0-9][A-Z0-9\- /.]{4,24})/i;
/** « Formule : X » / « Formule souscrite : X ». */
const FORMULA_RE = /formule(?:\s+souscrite|\s+choisie)?\s*:?\s*([A-Za-zÀ-ÿ0-9][^\n\r,;]{2,60})/i;
/** Dates « du JJ/MM/AAAA au JJ/MM/AAAA ». */
const DATE_RANGE_RE = /du\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\s+au\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/i;

function findContractNumber(text: string): string | null {
  const labeled = text.match(CONTRACT_NO_RE);
  return labeled ? labeled[1].trim().replace(/\s+/g, ' ') : null;
}

function parseContractBlock(blockHtml: string, baseUrl?: string): DetectedContract | null {
  const text = stripTags(blockHtml);
  if (text.length < 10) return null;
  const product = detectProductType(text);
  const contractNumber = findContractNumber(text);
  if (!product && !contractNumber) return null;

  const formulaMatch = text.match(FORMULA_RE);
  const range = text.match(DATE_RANGE_RE);
  const startDate = range ? toIsoDate(range[1], range[2], range[3]) : findFirstDateFr(text);
  const endDate = range ? toIsoDate(range[4], range[5], range[6]) : null;
  const anchors = extractAnchors(blockHtml);
  const sourceUrl = anchors.length > 0 ? resolveUrl(anchors[0].href, baseUrl) : null;
  const productName = (product?.labelFr ?? text.split(/[-–—|]/)[0]?.trim() ?? '').slice(0, 120) || null;

  return {
    insurerCode: 'AXA01',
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

export function parseAxaContractsPage(html: string, baseUrl = 'https://espaceclient.axa.fr/'): DetectedContract[] {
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

function classifyAxaDocumentTitle(title: string): DetectedDocument['documentType'] {
  const t = title.toLowerCase();
  if (t.includes('conditions particulières')) return 'CP';
  if (t.includes('conditions générales')) return 'CG';
  if (t.includes('attestation') || t.includes('carte de tiers payant') || t.includes('carte verte')) return 'ATTESTATION';
  if (t.includes("avis d'échéance") || t.includes('avis echeance') || t.includes('appel de cotisation') || t.includes('appel de cotisations')) return 'AVIS_ECHEANCE';
  if (t.includes("relevé de situation") || t.includes('relevé de situation') || t.includes("relevé d'informations") || t.includes("relevé d'information")) return 'RELEVE_INFORMATION';
  return 'AUTRE';
}

export function parseAxaDocumentsPage(html: string, baseUrl = 'https://espaceclient.axa.fr/'): DetectedDocument[] {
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
      documentType: classifyAxaDocumentTitle(title),
      contractNumber: findContractNumber(title),
      insuranceTypeCode: product?.code ?? null,
      fileName: /\.pdf(\?|#|$)/i.test(href) ? decodeURIComponent(href.split('/').pop()!.split('?')[0].split('#')[0]) : null,
    });
  }
  return docs;
}

export const axaConnector: InsurerConnectorConfig = {
  code: 'AXA01',
  name: 'AXA',
  loginUrl: 'https://espaceclient.axa.fr/',
  homeUrl: 'https://www.axa.fr/',
  authMethod: 'e-mail ou numéro de client + mot de passe (clavier virtuel possible)',
  twoFactor: 'sms',
  steps: [
    {
      order: 1,
      title: 'Ouvrez votre espace AXA',
      detail: 'Cliquez sur le bouton ci-dessous : il ouvre l’espace client AXA (espaceclient.axa.fr) dans un nouvel onglet. Vous pouvez aussi y aller depuis axa.fr → « Espace client ».',
    },
    {
      order: 2,
      title: 'Connectez-vous avec vos identifiants AXA',
      detail: 'Saisissez votre adresse e-mail ou votre numéro de client, puis votre mot de passe. BienCouvert ne voit jamais ces identifiants : vous les tapez uniquement sur le site d’AXA.',
    },
    {
      order: 3,
      title: 'Validez le code reçu par SMS ou e-mail',
      detail: 'AXA envoie un code à usage unique sur votre mobile ou votre e-mail après la saisie du mot de passe. Saisissez-le sur la page AXA : c’est la double authentification d’AXA, indispensable pour ouvrir la session.',
    },
    {
      order: 4,
      title: 'Retrouvez vos contrats',
      detail: 'Votre tableau de bord réunit tous vos contrats AXA (auto, habitation, santé, prévoyance, épargne). Ouvrez chaque contrat pour voir ses garanties et ses documents.',
    },
    {
      order: 5,
      title: 'Téléchargez vos documents',
      detail: 'Rubrique « Mes documents » : attestations, conditions particulières, avis d’échéance. Le relevé de situation auto est dans « Mon assurance auto » → « Mes documents ».',
    },
    {
      order: 6,
      title: 'Déposez-les ici',
      detail: 'Glissez vos PDF dans la zone ci-dessous : BienCouvert détecte automatiquement l’assureur, le type de contrat et la formule, puis les charge dans votre portefeuille.',
    },
  ],
  contractsPageHint: 'Tableau de bord de l’espace client (tous les contrats y sont réunis).',
  documentsPageHint: 'Rubrique « Mes documents » ; relevé de situation auto dans « Mon assurance auto » → « Mes documents ».',
  supportedDocumentTypes: ['CP', 'CG', 'ATTESTATION', 'AVIS_ECHEANCE', 'RELEVE_INFORMATION'],
  notes: [
    'Double authentification systématique (code SMS/e-mail) : une session automatisée ne peut pas s’ouvrir sans l’intervention de l’utilisateur au moment de la connexion.',
    'La première activation de l’espace client demande le numéro de contrat + l’e-mail ; ensuite, e-mail ou numéro de client suffisent.',
    'L’application mobile « Mon AXA » donne accès aux mêmes documents.',
    'Les parsers HTML sont en version 1 : leur fiabilité sur les vraies pages AXA doit être validée pendant le pilote.',
  ],
  parserVersion: 1,
  parseContractsPage: (html: string) => parseAxaContractsPage(html),
  parseDocumentsPage: (html: string, baseUrl?: string) => parseAxaDocumentsPage(html, baseUrl),
};
