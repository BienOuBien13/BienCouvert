// =============================================================================
// Connecteurs assureurs — aides au parsing HTML (fonctions pures, sans réseau)
// -----------------------------------------------------------------------------
// Les espaces clients des assureurs sont des applications web (souvent SPA) :
// leur DOM exact change sans prévenir. Ces aides sont donc volontairement
// génériques et tolérantes : on cherche des ancres et des motifs textuels,
// jamais un sélecteur CSS fragile. Elles ne contournent aucune protection :
// elles ne font que lire du HTML que l'utilisateur a lui-même fourni
// (page copiée depuis son espace client, ou — plus tard — extension
// navigateur). Aucun identifiant, aucun cookie, aucun contournement anti-bot.
// =============================================================================

export interface Anchor {
  href: string;
  text: string;
}

/** Décode les entités HTML les plus courantes + supprime les balises.
 * Les fins de blocs (</p>, </div>, </li>…) deviennent des sauts de ligne :
 * sans eux, tout le texte tient sur une seule ligne et les regex de type
 * « N° de contrat : … » ou « Formule : … » débordent sur le champ suivant. */
export function stripTags(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|h1|h2|h3|h4|h5|h6|li|tr|article|section|br|hr)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

/** Extrait toutes les ancres <a href="...">texte</a> d'une page HTML. */
export function extractAnchors(html: string): Anchor[] {
  const anchors: Anchor[] = [];
  const re = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const text = stripTags(m[2]);
    if (!text && !m[1]) continue;
    anchors.push({ href: m[1].trim(), text });
  }
  return anchors;
}

/** Résout une URL relative contre une base (sans lever d'exception). */
export function resolveUrl(href: string, baseUrl?: string): string {
  if (/^https?:\/\//i.test(href)) return href;
  if (!baseUrl) return href;
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

/** Convertit JJ/MM/AAAA en AAAA-MM-JJ (null si invalide). */
export function toIsoDate(day: string, month: string, year: string): string | null {
  const d = parseInt(day, 10);
  const m = parseInt(month, 10);
  const y = parseInt(year, 10);
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${y}-${pad(m)}-${pad(d)}`;
}

/** Cherche la première date JJ/MM/AAAA dans un texte. */
export function findFirstDateFr(text: string): string | null {
  const m = text.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? toIsoDate(m[1], m[2], m[3]) : null;
}

/**
 * Découpe une page HTML en « blocs » (cartes/lignes de contrat) : on découpe
 * sur les balises article / li / tr et sur les div dont la classe évoque une
 * carte de contrat. Chaque bloc est ensuite analysé indépendamment.
 */
export function splitIntoBlocks(html: string): string[] {
  const markerRe =
    /<(?:article|li|tr)\b[^>]*>|<div\b[^>]*\bclass\s*=\s*"[^"]*(?:card|contrat|contract)[^"]*"[^>]*>/gi;
  const indices: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(html)) !== null) indices.push(m.index);
  if (indices.length === 0) return [html];
  const blocks: string[] = [];
  for (let i = 0; i < indices.length; i++) {
    const chunk = html.slice(indices[i], indices[i + 1] ?? html.length);
    if (stripTags(chunk).length > 20) blocks.push(chunk);
  }
  // Si le découpage n'a rien donné d'utile, la page entière est un seul bloc.
  return blocks.length > 0 ? blocks : [html];
}
