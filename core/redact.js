/**
 * Masquage des donnees sensibles avant tout envoi au modele.
 *
 * On ne masque pas tout : le classifieur a besoin du texte reel pour comprendre
 * la demande (une adresse, un numero de commande, un nom sont utiles). On retire
 * uniquement ce qui n'a aucune raison de circuler : moyens de paiement,
 * coordonnees bancaires, identifiants nationaux, mots de passe.
 */

const RULES = [
  // Cartes bancaires : 13 a 19 chiffres, eventuellement groupes.
  {
    name: 'card',
    re: /\b(?:\d[ -]?){13,19}\b/g,
    replace: '[CARTE_MASQUEE]',
    // Filtre Luhn pour ne pas masquer un numero de suivi de 14 chiffres.
    guard: (match) => luhn(match.replace(/\D/g, '')),
  },
  // Coordonnees personnelles : inutiles au triage, a ne jamais conserver.
  // Lettres accentuees comprises : « léa.martin@… » doit disparaitre en entier.
  { name: 'email', re: /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, replace: '[EMAIL_MASQUE]' },
  // Telephones francais (06 12 34 56 78, +33 6 12…). Le motif exige un debut de
  // mot : un numero de suivi comme 8J0157… n'est pas concerne.
  {
    name: 'phone',
    re: /(?<![\dA-Za-z])(?:(?:\+|00)33[ .-]?|0)[1-9](?:[ .-]?\d{2}){4}(?!\d)/g,
    replace: '[TELEPHONE_MASQUE]',
  },
  { name: 'cvv', re: /\bcvv\s*:?\s*\d{3,4}\b/gi, replace: '[CVV_MASQUE]' },
  // Un IBAN fait 15 a 34 caracteres et ne se decoupe pas toujours en groupes de
  // 4 : on accepte donc un espacement libre apres les 4 premiers caracteres.
  { name: 'iban', re: /\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]){11,30}\b/g, replace: '[IBAN_MASQUE]' },
  { name: 'bic', re: /\b[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}(?:[A-Z0-9]{3})?\b(?=\s*(?:bic|swift))/gi, replace: '[BIC_MASQUE]' },
  // Numero de securite sociale francais.
  { name: 'nir', re: /\b[12]\s?\d{2}\s?\d{2}\s?\d{2}\s?\d{3}\s?\d{3}(?:\s?\d{2})?\b/g, replace: '[NIR_MASQUE]' },
  { name: 'password', re: /\b(mot\s*de\s*passe|password|mdp)\s*:?\s*\S+/gi, replace: '$1: [MASQUE]' },
];

/** Algorithme de Luhn : evite de masquer des references numeriques quelconques. */
export function luhn(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * @param {string} text
 * @returns {{text: string, redacted: string[]}} texte masque + types retires
 */
export function redact(text) {
  if (!text) return { text: '', redacted: [] };
  const hits = new Set();
  let output = String(text);
  for (const rule of RULES) {
    output = output.replace(rule.re, (match, ...rest) => {
      if (rule.guard && !rule.guard(match)) return match;
      hits.add(rule.name);
      if (rule.replace.includes('$1')) return rule.replace.replace('$1', rest[0] ?? '');
      return rule.replace;
    });
  }
  return { text: output, redacted: [...hits] };
}

/**
 * Masque tous les messages d'un fil.
 * @param {{author: string, text: string, at?: string}[]} messages
 */
export function redactThread(messages = []) {
  const redacted = new Set();
  const out = messages.map((m) => {
    const r = redact(m.text);
    r.redacted.forEach((x) => redacted.add(x));
    return { ...m, text: r.text };
  });
  return { messages: out, redacted: [...redacted] };
}
