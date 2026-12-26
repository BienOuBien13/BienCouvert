// =============================================================================
// Connecteurs assureurs — classification automatique d'un document déposé
// -----------------------------------------------------------------------------
// Quand l'utilisateur dépose un PDF téléchargé depuis son espace client
// (conditions particulières, attestation, avis d'échéance…), ce module devine
// l'assureur, le type de contrat, la nature du document, le n° de contrat, la
// formule et les dates — à partir du texte extrait, sans appel LLM (rapide,
// gratuit, déterministe). Le résultat alimente l'import (user_cg) et
// l'interface (« on a détecté : … ») ; une confiance < 0,5 invite
// l'utilisateur à vérifier / corriger.
// =============================================================================

import { detectProductType } from './productTypes';
import { toIsoDate } from './html';
import type { DocumentClassification, InsuranceDocumentType } from './types';

/** Assureurs reconnus par mots-clés (code référentiel → motifs). */
const INSURER_KEYWORDS: { code: string; name: string; patterns: RegExp[] }[] = [
  { code: 'MAI01', name: 'MAIF', patterns: [/\bmaif\b/i, /mutuelle d'assurance des instituteurs/i] },
  { code: 'AXA01', name: 'AXA', patterns: [/\baxa\b/i, /axa france/i, /axa assurances/i] },
  { code: 'MAA01', name: 'MAAF', patterns: [/\bmaaf\b/i] },
  { code: 'MAT01', name: 'Matmut', patterns: [/\bmatmut\b/i] },
  { code: 'MAC01', name: 'Macif', patterns: [/\bmacif\b/i] },
  { code: 'GRO01', name: 'Groupama', patterns: [/\bgroupama\b/i] },
  { code: 'DIR01', name: 'Direct Assurance', patterns: [/direct assurance/i] },
  { code: 'APR01', name: 'April', patterns: [/\bapril\b/i] },
  { code: 'ABE01', name: 'Abeille Assurances', patterns: [/\babeille\b/i] },
];

function detectDocType(text: string): { type: InsuranceDocumentType; reason: string | null } {
  const t = text.toLowerCase();
  if (t.includes('conditions particulières')) return { type: 'CP', reason: 'Mention « Conditions particulières »' };
  if (t.includes('conditions générales')) return { type: 'CG', reason: 'Mention « Conditions générales »' };
  if (t.includes('attestation')) return { type: 'ATTESTATION', reason: 'Mention « Attestation »' };
  if (t.includes("avis d'échéance") || t.includes('avis echeance') || t.includes('appel de cotisation')) {
    return { type: 'AVIS_ECHEANCE', reason: 'Mention « Avis d’échéance / appel de cotisation »' };
  }
  if (t.includes("relevé d'informations") || t.includes("relevé d'information") || t.includes('relevé de situation')) {
    return { type: 'RELEVE_INFORMATION', reason: 'Mention « Relevé d’informations / de situation »' };
  }
  return { type: 'AUTRE', reason: null };
}

function findContractNumber(text: string): string | null {
  const patterns = [
    /(?:n°|nº|numéro|numero)\s*(?:de\s+)?(?:contrat|sociétaire|client|police)\s*:?\s*([A-Z0-9][A-Z0-9\- /.]{4,24})/i,
    /\b(\d{7}[A-Z])\b/, // n° de sociétaire MAIF
    /\bcontrat\s+([A-Z]{2,4}\d{6,12})\b/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) return m[1].trim().replace(/\s+/g, ' ');
  }
  return null;
}

function findFormula(text: string): string | null {
  const m = text.match(/formule(?:\s+souscrite|\s+choisie)?\s*:?\s*([A-Za-zÀ-ÿ0-9][^\n\r,;]{2,60})/i);
  if (m) {
    const value = m[1].trim().replace(/\s+/g, ' ');
    // Évite les faux positifs du type « Formule de calcul… ».
    if (/calcul|mathématique|taux/i.test(value)) return null;
    return value;
  }
  return null;
}

function findDates(text: string): { startDate: string | null; endDate: string | null } {
  const range = text.match(/du\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\s+au\s+(\d{1,2})\/(\d{1,2})\/(\d{4})/i);
  if (range) {
    return {
      startDate: toIsoDate(range[1], range[2], range[3]),
      endDate: toIsoDate(range[4], range[5], range[6]),
    };
  }
  const effet = text.match(/(?:prise d'effet|effet|début de garantie)[^\d]{0,20}(\d{1,2})\/(\d{1,2})\/(\d{4})/i);
  const echeance = text.match(/(?:échéance|echeance)[^\d]{0,20}(\d{1,2})\/(\d{1,2})\/(\d{4})/i);
  return {
    startDate: effet ? toIsoDate(effet[1], effet[2], effet[3]) : null,
    endDate: echeance ? toIsoDate(echeance[1], echeance[2], echeance[3]) : null,
  };
}

function findPremium(text: string): string | null {
  const m = text.match(/(?:cotisation|prime)\s*(?:annuelle|totale|TTC)?\s*:?\s*([\d\s]+[.,]\d{2})\s*€/i);
  return m ? `${m[1].trim().replace(/\s+/g, ' ')} €` : null;
}

/**
 * Classifie un document à partir de son texte extrait (et, à défaut, de son
 * nom de fichier). Ne lève jamais d'exception : en cas de doute, la confiance
 * est basse et l'utilisateur est invité à vérifier.
 */
export function classifyDocumentText(text: string, fileName = ''): DocumentClassification {
  const haystack = `${fileName}\n${text || ''}`;
  const reasons: string[] = [];
  let confidence = 0;

  // 1. Assureur
  let insurerCode: string | null = null;
  let insurerName: string | null = null;
  for (const entry of INSURER_KEYWORDS) {
    if (entry.patterns.some((re) => re.test(haystack))) {
      insurerCode = entry.code;
      insurerName = entry.name;
      confidence += 0.25;
      reasons.push(`Assureur détecté : ${entry.name}`);
      break;
    }
  }

  // 2. Type de produit
  const product = detectProductType(haystack);
  if (product) {
    confidence += 0.25;
    reasons.push(`Type détecté : ${product.labelFr}`);
  }

  // 3. Nature du document
  const docType = detectDocType(haystack);
  if (docType.reason) {
    confidence += 0.2;
    reasons.push(docType.reason);
  }

  // 4. N° de contrat
  const contractNumber = findContractNumber(haystack);
  if (contractNumber) {
    confidence += 0.15;
    reasons.push(`N° de contrat : ${contractNumber}`);
  }

  // 5. Formule / dates / prime
  const formula = findFormula(text);
  const { startDate, endDate } = findDates(text);
  const premium = findPremium(text);
  if (formula) {
    confidence += 0.05;
    reasons.push(`Formule : ${formula}`);
  }
  if (startDate || endDate) {
    confidence += 0.05;
    reasons.push('Dates détectées');
  }
  if (premium) reasons.push(`Prime : ${premium}`);

  if (reasons.length === 0) {
    reasons.push('Aucun signal reconnu — vérification manuelle nécessaire');
  }

  return {
    insurerCode,
    insurerName,
    insuranceTypeCode: product?.code ?? null,
    insuranceTypeLabel: product?.labelFr ?? null,
    documentType: docType.type,
    contractNumber,
    formula,
    startDate,
    endDate,
    premium,
    confidence: Math.min(0.95, confidence),
    reasons,
  };
}
