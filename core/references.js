/**
 * Reperage des references de commande dans un message client.
 *
 * Deux formes existent cote Whatnot :
 *  - l'identifiant numerique de l'API        1700000001
 *  - l'identifiant opaque des URLs dashboard Aa1Bb2Cc3Dd4Ee5Ff6Gg7H
 *
 * On extrait des CANDIDATS, sans rien affirmer : c'est le catalogue qui dit si
 * la reference existe. Un numero de telephone ou de suivi peut ressembler a un
 * identifiant ; il sera simplement introuvable.
 */

// Les identifiants Whatnot ne commencent jamais par 0 (motif ^[1-9][0-9]{0,18}$
// du schema de l API), ce qui ecarte d office les numeros de telephone francais.
const NUMERIC_ID = /(?<![\d.,])[1-9]\d{7,18}(?![\d.,]\d)/g;
const URL_SLUG = /whatnot\.com\/(?:dashboard\/)?orders?\/([A-Za-z0-9_-]{8,40})/gi;
// Identifiant opaque cite seul : melange de majuscules, minuscules et chiffres.
const BARE_SLUG = /\b(?=[A-Za-z0-9]*[A-Z])(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{18,26}\b/g;

/**
 * @param {string} text
 * @returns {string[]} candidats dedoublonnes, dans l'ordre d'apparition
 */
export function extractReferences(text) {
  if (!text) return [];
  const found = [];
  const source = String(text);

  for (const match of source.matchAll(URL_SLUG)) found.push(match[1]);
  for (const match of source.matchAll(NUMERIC_ID)) found.push(match[0]);
  for (const match of source.matchAll(BARE_SLUG)) found.push(match[0]);

  return [...new Set(found)];
}

/** Normalise un texte pour la comparaison de titres d'articles. */
export function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const STOPWORDS = new Set([
  'le', 'la', 'les', 'un', 'une', 'des', 'de', 'du', 'et', 'ou', 'a', 'au', 'aux', 'en', 'pour',
  'mon', 'ma', 'mes', 'ce', 'cette', 'ces', 'the', 'an', 'of', 'and', 'my', 'for', 'lot', 'x',
]);

/** Mots porteurs de sens d'un titre ou d'un message. */
export function significantTokens(text) {
  return normalizeText(text)
    .split(' ')
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

/**
 * Part des mots du titre retrouves dans le message (0 a 1).
 * Sert uniquement a PROPOSER des commandes au salarie, jamais a en choisir une.
 */
export function titleMatchScore(title, message) {
  const titleTokens = significantTokens(title);
  if (!titleTokens.length) return 0;
  const messageTokens = new Set(significantTokens(message));
  const hits = titleTokens.filter((t) => messageTokens.has(t)).length;
  return hits / titleTokens.length;
}
