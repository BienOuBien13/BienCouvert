// =============================================================================
// Connecteurs assureurs — détection du type de produit (mots-clés FR)
// -----------------------------------------------------------------------------
// Table de correspondance libellé → code référentiel (insurance_types).
// Utilisée à la fois par les parsers HTML des espaces clients et par le
// classifieur de documents déposés. L'ordre compte : on teste les motifs les
// plus spécifiques d'abord (ex. « carte bancaire » avant « voyage »).
// =============================================================================

export interface ProductTypeMatch {
  code: string;
  labelFr: string;
}

const PRODUCT_KEYWORDS: { code: string; labelFr: string; patterns: RegExp[] }[] = [
  {
    code: 'CAR01',
    labelFr: 'Carte Bancaire',
    patterns: [/carte bancaire/i, /\bvisa\b/i, /mastercard/i, /\bamex\b/i, /american express/i],
  },
  {
    code: 'EMP01',
    labelFr: 'Emprunteur / Crédit',
    patterns: [/emprunteur/i, /crédit immobilier/i, /credit immobilier/i, /prêt immobilier/i, /pret immobilier/i, /assurance emprunteur/i],
  },
  {
    code: 'ANI01',
    labelFr: 'Animaux',
    patterns: [/animaux/i, /\bchien\b/i, /\bchat\b/i, /animal de compagnie/i, /assurance animaux/i],
  },
  {
    code: 'APP01',
    labelFr: 'Appareils Électroniques',
    patterns: [/appareils? électroniques?/i, /smartphone/i, /téléphone mobile/i, /telephone mobile/i, /multimédia/i, /electroménager/i, /électroménager/i],
  },
  {
    code: 'JUR01',
    labelFr: 'Juridique',
    patterns: [/protection juridique/i, /juridique/i, /défense recours/i, /defense recours/i],
  },
  {
    code: 'VOY01',
    labelFr: 'Voyage',
    patterns: [/voyage/i, /annulation voyage/i, /assistance voyage/i, /rapatriement/i],
  },
  {
    code: 'PRE01',
    labelFr: 'Prévoyance',
    patterns: [/prévoyance/i, /prevoyance/i, /invalidité/i, /invalidite/i, /incapacité/i, /arrêt de travail/i, /arret de travail/i, /indemnités journalières/i],
  },
  {
    code: 'DEC01',
    labelFr: 'Décès / Vie',
    patterns: [/décès/i, /deces/i, /capital décès/i, /assurance vie/i, /assurance-vie/i, /\bvie\b/i],
  },
  {
    code: 'PRO01',
    labelFr: 'Professionnelle',
    patterns: [/professionnelle/i, /rc pro/i, /responsabilité civile professionnelle/i, /multirisque pro/i, /professionnel/i],
  },
  {
    code: 'SAN01',
    labelFr: 'Santé',
    // « mutuelle » seul n'est PAS un signal santé : c'est le statut juridique
    // de beaucoup d'assureurs (ex. « Mutuelle d'Assurance des Instituteurs
    // de France » dans l'en-tête MAIF). On exige « mutuelle santé ».
    patterns: [/santé/i, /sante/i, /mutuelle santé/i, /complémentaire santé/i, /tiers payant/i, /hospitalisation/i],
  },
  {
    code: 'HAB01',
    labelFr: 'Habitation',
    patterns: [/habitation/i, /logement/i, /multirisque habitation/i, /\bmrh\b/i, /assurance habitation/i, /propriétaire/i, /locataire/i],
  },
  {
    code: 'AUT01',
    labelFr: 'Auto',
    patterns: [/\bauto\b/i, /automobile/i, /véhicule/i, /vehicule/i, /carte verte/i, /\bmoto\b/i, /bonus-malus/i, /bonus malus/i, /conducteur/i],
  },
];

/** Détecte le type de produit d'après un libellé (nom de contrat, titre…). */
export function detectProductType(text: string): ProductTypeMatch | null {
  if (!text) return null;
  for (const entry of PRODUCT_KEYWORDS) {
    for (const pattern of entry.patterns) {
      if (pattern.test(text)) return { code: entry.code, labelFr: entry.labelFr };
    }
  }
  return null;
}

/** Libellé français d'un code type (null si inconnu). */
export function productTypeLabel(code: string): string | null {
  const entry = PRODUCT_KEYWORDS.find((e) => e.code === code);
  return entry ? entry.labelFr : null;
}
