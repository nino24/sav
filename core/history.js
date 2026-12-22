/**
 * Historique des conversations : lecture, appariement, regroupement.
 *
 * L'objectif est de fonder la typologie du SAV sur ce que la boutique a
 * REELLEMENT recu et repondu, pas sur une liste imaginee. Trois operations,
 * toutes pures :
 *
 *  1. dater les messages a partir d'indices lus dans la page (« Hier »,
 *     « 12 oct. », un attribut datetime…) ;
 *  2. apparier chaque demande client avec la reponse que la boutique y a faite ;
 *  3. regrouper les reponses quasi identiques : une reponse envoyee quarante
 *     fois a un mot pres EST une reponse enregistree qui s'ignore.
 */

// ------------------------------------------------------------------ dates

const MONTHS = {
  janvier: 0, janv: 0, jan: 0, january: 0,
  fevrier: 1, fevr: 1, fev: 1, feb: 1, february: 1,
  mars: 2, mar: 2, march: 2,
  avril: 3, avr: 3, apr: 3, april: 3,
  mai: 4, may: 4,
  juin: 5, jun: 5, june: 5,
  juillet: 6, juil: 6, jul: 6, july: 6,
  aout: 7, aug: 7, august: 7,
  septembre: 8, sept: 8, sep: 8, september: 8,
  octobre: 9, oct: 9, october: 9,
  novembre: 10, nov: 10, november: 10,
  decembre: 11, dec: 11, december: 11,
};

const WEEKDAYS = {
  dimanche: 0, dim: 0, sunday: 0, sun: 0,
  lundi: 1, lun: 1, monday: 1, mon: 1,
  mardi: 2, tuesday: 2, tue: 2,
  mercredi: 3, mer: 3, wednesday: 3, wed: 3,
  jeudi: 4, jeu: 4, thursday: 4, thu: 4,
  vendredi: 5, ven: 5, friday: 5, fri: 5,
  samedi: 6, sam: 6, saturday: 6, sat: 6,
};

const DAY = 86400000;

/** Minuscules sans accents, ponctuation conservee. */
function unaccent(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

/** Forme de comparaison pour les libelles de date : « Aujourd'hui, » -> « aujourd hui ». */
function fold(text) {
  return unaccent(text)
    .replace(/[.,'’]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Midi du jour donne : evite les bascules de date dues au fuseau. */
function noon(year, month, day) {
  return Date.UTC(year, month, day, 12);
}

/**
 * Date la plus recente, non future, pour un jour et un mois sans annee.
 * « 12 oct. » lu en janvier designe octobre dernier, pas octobre prochain.
 */
function mostRecent(month, day, nowMs) {
  const now = new Date(nowMs);
  const thisYear = noon(now.getUTCFullYear(), month, day);
  return thisYear <= nowMs + DAY ? thisYear : noon(now.getUTCFullYear() - 1, month, day);
}

/**
 * Interprete un indice de date lu dans la page.
 * @param {string} hint texte ou attribut (« Hier », « 12 oct. 2026 », ISO…)
 * @param {number} nowMs moment de la collecte : les dates relatives en dependent
 * @returns {number|null} horodatage en ms, ou null si ce n'est pas une date
 */
export function parseDateHint(hint, nowMs) {
  if (hint === undefined || hint === null) return null;
  const raw = String(hint).trim();
  if (!raw || raw.length > 60) return null;

  // ISO (attribut datetime) : la source la plus fiable.
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }

  const text = fold(raw).replace(/\b(a|at|le|the)\b/g, ' ').replace(/\d{1,2}[:h]\d{2}(\s?(am|pm))?/g, ' ').replace(/\s+/g, ' ').trim();
  const now = new Date(nowMs);
  const today = noon(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

  // Une heure seule (« 14:32 ») ne dit pas de quel jour il s'agit : dans un
  // fil ancien, elle appartient au jour du separateur qui la precede.
  if (text === '') return null;
  if (/^(aujourd ?hui|today|ce jour)$/.test(text)) return today;
  if (/^(hier|yesterday)$/.test(text)) return today - DAY;
  if (/^(avant hier)$/.test(text)) return today - 2 * DAY;

  // « il y a 3 jours », « 3 days ago »
  let m = text.match(/^(?:il y (\d+) jours?|(\d+) days? ago|il y a (\d+) jours?)$/);
  if (m) return today - Number(m[1] || m[2] || m[3]) * DAY;

  // 12/10/2026, 12-10-26, 12/10
  m = text.match(/^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?$/);
  if (m) {
    const day = Number(m[1]);
    const month = Number(m[2]) - 1;
    if (day < 1 || day > 31 || month < 0 || month > 11) return null;
    if (!m[3]) return mostRecent(month, day, nowMs);
    const year = Number(m[3]) < 100 ? 2000 + Number(m[3]) : Number(m[3]);
    return noon(year, month, day);
  }

  // « 12 oct 2026 », « lundi 12 octobre », « 12 octobre »
  m = text.match(/^(?:[a-z]+ )?(\d{1,2})(?:er)? ([a-z]+)(?: (\d{4}))?$/);
  if (m && m[2] in MONTHS) {
    return m[3] ? noon(Number(m[3]), MONTHS[m[2]], Number(m[1])) : mostRecent(MONTHS[m[2]], Number(m[1]), nowMs);
  }

  // « Oct 12 2026 », « October 12 »
  m = text.match(/^(?:[a-z]+ )?([a-z]+) (\d{1,2})(?:st|nd|rd|th)?(?: (\d{4}))?$/);
  if (m && m[1] in MONTHS) {
    return m[3] ? noon(Number(m[3]), MONTHS[m[1]], Number(m[2])) : mostRecent(MONTHS[m[1]], Number(m[2]), nowMs);
  }

  // Jour de la semaine seul : le plus recent passe (messageries : « lundi »).
  if (text in WEEKDAYS) {
    const delta = (now.getUTCDay() - WEEKDAYS[text] + 7) % 7 || 7;
    return today - delta * DAY;
  }

  return null;
}

const TIME_ONLY = /^\d{1,2}\s?[:h]\s?\d{2}(\s?(am|pm))?$/i;

/**
 * Age affiche dans la liste des conversations (« 5 m », « 2 h », « 3 j »,
 * « 2 sem », « 4 mois ») : c'est l'anciennete du dernier message.
 * @returns {number|null} age en millisecondes, ou null si le texte n'en est pas un
 */
export function parseAge(raw) {
  const text = fold(String(raw ?? '')).replace(/^(il y a|depuis) /, '').replace(/ ago$/, '').trim();
  if (!text || text.length > 24) return null;
  if (/^(a l ?instant|maintenant|now|just now)$/.test(text)) return 0;
  if (/^(hier|yesterday)$/.test(text)) return DAY;
  const m = text.match(/^(\d{1,3}) ?([a-z]+)$/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2];
  if (/^(s|sec|secs|secondes?|seconds?)$/.test(unit)) return n * 1000;
  if (/^(m|min|mins|mn|minutes?)$/.test(unit)) return n * 60000;
  if (/^(h|hr|hrs|heures?|hours?)$/.test(unit)) return n * 3600000;
  if (/^(j|d|jours?|days?)$/.test(unit)) return n * DAY;
  if (/^(sem|sems|semaines?|w|wk|wks|weeks?)$/.test(unit)) return n * 7 * DAY;
  if (/^(mo|mos|mois|months?)$/.test(unit)) return n * 30.44 * DAY;
  if (/^(a|an|ans|annees?|y|yr|yrs|years?)$/.test(unit)) return n * 365.25 * DAY;
  return null;
}

const SHAPE_CLEAR = new Set(
  ('hier aujourd hui aujourdhui today yesterday now maintenant instant am pm ago il y a at le the min mins h j d sem w mo an ans ' +
    'jours jour days day semaines semaine weeks week mois months month').split(' '),
);

/**
 * Forme d'un texte de date non reconnu, pour le diagnostic : chiffres -> 9,
 * jours et mois -> leur categorie, tout autre mot -> x. Rien de lisible n'en
 * sort, meme si le texte n'etait pas une date.
 */
export function dateShape(raw) {
  return String(raw ?? '')
    .slice(0, 40)
    .split(/(\s+)/)
    .map((token) => {
      if (/^\s+$/.test(token)) return ' ';
      const bare = unaccent(token).replace(/[^a-z]/g, '');
      if (bare && !/\d/.test(token)) {
        if (SHAPE_CLEAR.has(bare)) return token;
        const rest = token.replace(/\p{L}/gu, '');
        if (bare in WEEKDAYS) return `‹jour›${rest}`;
        if (bare in MONTHS) return `‹mois›${rest}`;
      }
      return token.replace(/\p{L}/gu, (c) => (c !== c.toLowerCase() ? 'X' : 'x')).replace(/\d/g, '9');
    })
    .join('');
}

/**
 * Transforme les lignes brutes lues dans la page en messages dates.
 *
 * Une ligne dont tout le texte est une date est un separateur (« Hier ») : elle
 * disparait et date les messages qui la suivent. Une ligne portant son propre
 * indice (attribut datetime) est datee par lui.
 *
 * Une ligne `kind: 'date'` est un separateur reconnu comme tel dans la page
 * (Whatnot). S'il ne porte qu'une heure (« 14:32 »), il designe aujourd'hui —
 * c'est ainsi que les messageries abregent — sauf si la liste des
 * conversations dit que le dernier message a plus d'un jour : il prolonge
 * alors le jour du separateur precedent.
 *
 * @param {{author: string, text: string, dateHint?: string, kind?: string}[]} rows
 * @param {number} harvestedAtMs
 * @param {{listAgeMs?: number|null, unparsed?: string[]}} [options]
 *   `listAgeMs` : anciennete du dernier message d'apres la liste ;
 *   `unparsed` : recoit la forme des dates non reconnues
 * @returns {{author: string, text: string, at: string|null}[]}
 */
export function datedMessages(rows = [], harvestedAtMs = Date.now(), { listAgeMs = null, unparsed = [] } = {}) {
  const out = [];
  let current = null;
  const now = new Date(harvestedAtMs);
  const today = noon(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const knownAge = Number.isFinite(listAgeMs) && listAgeMs !== null;
  const lastAtFromList = knownAge ? harvestedAtMs - listAgeMs : null;

  // Dernier separateur portant un vrai jour : une heure seule placee avant
  // lui ne peut pas etre d'aujourd'hui.
  let lastFullDate = -1;
  rows.forEach((row, index) => {
    if (row.kind === 'date' && parseDateHint(row.text, harvestedAtMs) !== null) lastFullDate = index;
  });

  rows.forEach((row, index) => {
    const text = String(row.text ?? '').trim();

    if (row.kind === 'date') {
      const flat = text.replace(/\s+/g, ' ');
      const parsed = parseDateHint(flat, harvestedAtMs);
      if (parsed !== null) current = parsed;
      else if (TIME_ONLY.test(flat)) {
        if (index > lastFullDate && (!knownAge || listAgeMs < DAY)) current = today;
        else if (current === null && lastAtFromList !== null) current = lastAtFromList;
      } else if (flat) unparsed.push(dateShape(flat));
      return;
    }

    const own = parseDateHint(row.dateHint, harvestedAtMs);
    if (own !== null) current = own;

    const asDate = text.length <= 40 ? parseDateHint(text, harvestedAtMs) : null;
    if (asDate !== null && !/\n/.test(text)) {
      current = asDate;
      return; // separateur de date, pas un message
    }

    const cleaned = cleanMessageText(text);
    if (!cleaned) return;
    out.push({
      author: row.author === 'shop' ? 'shop' : 'customer',
      text: cleaned,
      at: current === null ? null : new Date(own ?? current).toISOString(),
    });
  });

  // La liste des conversations donne l'anciennete du dernier message : elle
  // date le fil quand aucun separateur n'a pu le faire.
  const last = out[out.length - 1];
  if (last && last.at === null && lastAtFromList !== null) last.at = new Date(lastAtFromList).toISOString();

  // Un message place avant le premier separateur lisible n'a pas de date a
  // lui : il est au plus tard du jour du message date qui le suit. On le lui
  // donne, marque « approx », plutot que de laisser un vide.
  let next = null;
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (out[i].at) next = out[i].at;
    else if (next) {
      out[i].at = next;
      out[i].approx = true;
    }
  }

  // Le meme message lu deux fois (liste redessinee pendant la lecture) : meme
  // auteur, meme texte, meme jour. Les photos, elles, se comptent.
  const seen = new Set();
  return out.filter((message) => {
    if (/^\[photo\]$/i.test(message.text)) return true;
    const key = `${message.author}|${(message.at || '').slice(0, 10)}|${message.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Retire heures et mentions d'etat collees au texte d'une bulle. */
export function cleanMessageText(raw) {
  return String(raw ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .filter((line) => !/^(vu|lu|seen|delivered|envoyé|envoye|sent|distribué|distribue)$/i.test(line))
    .filter((line) => !/^\d{1,2}[:h]\d{2}(\s?(am|pm))?$/i.test(line))
    .join('\n')
    .slice(0, 4000);
}

// ------------------------------------------------------------ anonymisation

const GREETING_NAME = /^([ \t]*(?:bonjour|bonsoir|hello|hi|salut|coucou|hey|cher|chère|dear))[ \t]+[^\s,!?.:]+(?=[ \t]*[,!.:\n]|[ \t]*$)/gim;

/** « je m'appelle Marie Dupont », « au nom de Karim B. » */
const SELF_NAMED = /\b(je m['’ ]?appelle|mon nom est|au nom de|my name is|nom\s*:)\s+[\p{Lu}][\p{L}'’.-]*(?:[ \t]+[\p{Lu}][\p{L}'’.-]*){0,2}/giu;

/** Adresse postale : numero et voie, puis code postal et ville. */
const STREET = /\b\d{1,4}(?:\s?(?:bis|ter))?,?\s+(?:rue|avenue|av\.?|boulevard|bd\.?|chemin|impasse|all[ée]e|place|route|quai|cours|square|lotissement|r[ée]sidence|voie|passage)\b[^\n,;.]*/giu;
const CITY = /(?<!(?:commande|colis|num[ée]ro|n°|#|suivi|r[ée]f[ée]rence|ref|order)[ \t]*:?[ \t]*)\b\d{5}[ \t]+[\p{Lu}][\p{L}'’-]+(?:[ -][\p{Lu}][\p{L}'’-]+){0,3}/gu;

/** Formule de fin suivie d'un nom, sur la meme ligne : « Cordialement, Marie Dupont ». */
const CLOSING_THEN_NAME = /((?:bien )?cordialement|bien [àa] vous|salutations|(?:best |kind )?regards|bonne journ[ée]e|bonne soir[ée]e|merci d['’]avance|merci beaucoup|merci)([ \t]*[,.!]*[ \t]+)[\p{Lu}][\p{L}'’-]+(?:[ \t]+[\p{Lu}][\p{L}'’.-]*)?[ \t]*$/giu;

/** Derniere ligne faite d'un a trois mots a majuscule : une signature. */
const NAME_LINE = /^[\p{Lu}][\p{L}'’-]+(?:[ \t]+[\p{Lu}][\p{L}'’.-]*){0,2}$/u;
const NOT_A_NAME = new Set([
  'merci', 'cordialement', 'bonjour', 'bonsoir', 'salutations', 'bisous', 'svp', 'ok', 'oui', 'non', 'top', 'super',
  'parfait', 'voila', 'urgent', 'help', 'thanks', 'regards', 'hello', 'bonne journee', 'bonne soiree', 'bonne reception',
  'bien cordialement', 'bien a vous', 'merci beaucoup', 'merci d avance', 'a bientot', 'au revoir', 'thank you',
  'best regards', 'kind regards', 'bon week end', 'bonnes fetes',
]);

/** Mots trop courants pour etre pris, seuls, pour un morceau de pseudo. */
const COMMON_WORDS = new Set([
  'les', 'des', 'une', 'mon', 'ton', 'son', 'mes', 'the', 'and', 'pas', 'sur', 'par', 'pour', 'avec', 'dans', 'est',
  'que', 'qui', 'colis', 'commande', 'shop', 'store', 'vente', 'ventes', 'live', 'lives', 'carte', 'cartes', 'card',
  'cards', 'fan', 'pro', 'team', 'officiel', 'official', 'mode', 'vintage', 'collection', 'collector', 'deal', 'deals',
  'france', 'paris', 'mister', 'miss', 'madame', 'monsieur', 'bonjour', 'merci', 'lot', 'lots', 'box', 'stock',
]);

const MARKS = '[\\u0300-\\u036f]*';

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Retire d'un message ce qui identifie le client, avant toute ecriture.
 *
 * Regle de la boutique : aucune donnee acheteur dans les fichiers. L'analyse
 * n'en a d'ailleurs aucun besoin — elle compte des types de demandes et des
 * textes de reponse, pas des personnes.
 *
 *  - e-mail, telephone, moyens de paiement : masques (`redact`) ;
 *  - prenom apres une salutation (« Bonjour Marie, ») : remplace ;
 *  - pseudo du client et ses morceaux, avec ou sans accents : remplaces ;
 *  - adresse postale (numero et voie, code postal et ville) : masquee ;
 *  - « je m'appelle … », et signature en fin de message du client : masquees.
 *
 * Limite assumee : un nom ecrit en toutes lettres au milieu d'une phrase, sans
 * rien qui l'annonce, n'est pas reconnaissable de facon fiable.
 *
 * @param {string} text
 * @param {string} customerName pseudo lu dans la page (jamais stocke)
 * @param {(text: string) => string} redactText masquage des coordonnees
 * @param {{author?: string}} options `author: 'customer'` active la recherche de signature
 */
export function scrubMessage(text, customerName = '', redactText = (t) => t, { author } = {}) {
  let out = redactText(String(text ?? '').normalize('NFC'));
  out = out.replace(GREETING_NAME, '$1 [PRENOM]');
  out = out.replace(SELF_NAMED, '$1 [NOM]');
  out = out.replace(STREET, '[ADRESSE_MASQUEE]').replace(CITY, '[VILLE_MASQUEE]');

  if (author === 'customer') {
    out = out.replace(CLOSING_THEN_NAME, (match, closing, gap) => {
      const name = fold(match.slice(closing.length + gap.length));
      // « Merci Beaucoup », « Cordialement Bonne journée » : pas des noms.
      return NOT_A_NAME.has(name) || name === 'beaucoup' || name === 'bien' ? match : `${closing}${gap}[SIGNATURE]`;
    });
    const lines = out.split('\n');
    const last = lines[lines.length - 1].trim();
    if (lines.length >= 2 && NAME_LINE.test(last) && !NOT_A_NAME.has(fold(last))) {
      lines[lines.length - 1] = '[SIGNATURE]';
      out = lines.join('\n');
    }
  }

  // Pseudo : compare sans accents (« lea_2 » dans la page, « léa_2 » dans le
  // message), d'ou le passage par la forme decomposee.
  const tokens = new Set();
  const pseudo = unaccent(String(customerName).trim().replace(/^@/, ''));
  if (pseudo.length >= 3) tokens.add(pseudo);
  // « marie_lecoq » : « marie » et « lecoq » peuvent apparaitre seuls.
  for (const part of pseudo.split(/[\s_.\-\d]+/)) {
    if (part.length >= 3 && !COMMON_WORDS.has(part)) tokens.add(part);
  }
  if (tokens.size) {
    let decomposed = out.normalize('NFD');
    // Les plus longs d'abord : le pseudo entier avant ses morceaux.
    for (const token of [...tokens].sort((a, b) => b.length - a.length)) {
      const pattern = [...token].map((char) => escapeRegExp(char) + MARKS).join('');
      decomposed = decomposed.replace(
        new RegExp(`(?<![\\p{L}\\p{M}\\d])@?${pattern}(?![\\p{L}\\p{M}\\d])`, 'giu'),
        '[CLIENT]',
      );
    }
    out = decomposed.normalize('NFC');
  }
  return out;
}

// ------------------------------------------------------------ appariement

/**
 * Decoupe une conversation en echanges « demande du client -> reponse de la
 * boutique ». Plusieurs messages consecutifs du meme auteur n'en font qu'un.
 * Un message de la boutique sans demande avant lui (prise de contact) est
 * ignore ; une demande restee sans reponse est gardee, `reply` vide : elle
 * compte dans la typologie des demandes.
 *
 * @returns {{customer: string, reply: string, at: string|null}[]}
 */
export function pairExchanges(messages = []) {
  const exchanges = [];
  let customer = [];
  let reply = [];
  let at = null;

  const flush = () => {
    if (customer.length) {
      exchanges.push({ customer: customer.join('\n'), reply: reply.join('\n'), at });
    }
    customer = [];
    reply = [];
    at = null;
  };

  for (const message of messages) {
    if (message.author === 'customer') {
      if (reply.length) flush();
      customer.push(message.text);
      at = at || message.at || null;
    } else if (customer.length) {
      reply.push(message.text);
      at = message.at || at;
    }
  }
  flush();
  return exchanges;
}

// ----------------------------------------------------------- regroupement

/**
 * Forme canonique d'une reponse, pour comparer deux envois du meme texte :
 * le prenom apres la salutation, les nombres et les liens ne comptent pas.
 */
export function normalizeReply(text) {
  return unaccent(text)
    .trim()
    .replace(/https?:\/\/\S+/g, ' url ')
    // Le prenom n'est retire que s'il est suivi d'une ponctuation ou d'un saut
    // de ligne : « Bonjour Marie, » oui, « Bonjour votre colis » non.
    .replace(/^(bonjour|bonsoir|hello|hi|salut|coucou|hey)[ \t]+[^\s,!?.]+(?=[ \t]*[,!.\n])/, '$1')
    .replace(/[a-z]*\d[a-z0-9]*/g, ' 0 ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function bigrams(normalized) {
  const words = normalized.split(' ').filter(Boolean);
  if (words.length < 2) return new Set(words);
  const set = new Set();
  for (let i = 0; i < words.length - 1; i += 1) set.add(`${words[i]} ${words[i + 1]}`);
  return set;
}

/** Ressemblance de deux textes normalises (0 a 1), sur les paires de mots. */
export function similarity(a, b) {
  const A = a instanceof Set ? a : bigrams(a);
  const B = b instanceof Set ? b : bigrams(b);
  if (!A.size || !B.size) return 0;
  let shared = 0;
  for (const item of A) if (B.has(item)) shared += 1;
  return shared / (A.size + B.size - shared);
}

/**
 * Regroupe les reponses quasi identiques.
 *
 * Deux passes : les textes strictement identiques une fois normalises (le cas
 * du copier-coller, de loin le plus frequent), puis un rapprochement par
 * ressemblance entre les groupes obtenus.
 *
 * @param {{text: string}[]} items  chaque item garde ses autres champs
 * @param {{threshold?: number}} options
 * @returns {{size: number, representative: string, members: object[]}[]} du plus gros au plus petit
 */
export function clusterReplies(items = [], { threshold = 0.6 } = {}) {
  const exact = new Map();
  for (const item of items) {
    const key = normalizeReply(item.text);
    if (!key) continue;
    if (!exact.has(key)) exact.set(key, []);
    exact.get(key).push(item);
  }

  // Les plus frequents d'abord : ils servent de noyau aux groupes.
  const groups = [...exact.entries()]
    .map(([key, members]) => ({ key, grams: bigrams(key), members }))
    .sort((a, b) => b.members.length - a.members.length);

  const clusters = [];
  for (const group of groups) {
    let home = null;
    // Les textes tres courts (« Merci ! ») ne se rapprochent que s'ils sont identiques.
    if (group.grams.size >= 4) {
      for (const cluster of clusters) {
        if (cluster.grams.size >= 4 && similarity(group.grams, cluster.grams) >= threshold) {
          home = cluster;
          break;
        }
      }
    }
    if (home) home.members.push(...group.members);
    else clusters.push({ grams: group.grams, members: [...group.members] });
  }

  return clusters
    .map((cluster) => ({
      size: cluster.members.length,
      representative: cluster.members[0].text,
      members: cluster.members,
    }))
    .sort((a, b) => b.size - a.size);
}

// ------------------------------------------------------------ liste
//
// Reprise d'une collecte : une ligne de la liste des conversations (« pseudo,
// debut du dernier message, il y a 2 j ») sert d'empreinte. Tant qu'elle n'a
// pas change, la conversation n'a pas de nouveau message et n'est pas relue.
// L'age affiche, lui, change tout seul d'un jour a l'autre : on le retire.

const AGE_WORDS =
  /\b(a l instant|maintenant|just now|now|aujourd ?hui|today|hier|yesterday|avant hier|lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche|lun|mar|mer|jeu|ven|sam|dim|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\b/g;

/** Forme stable d'une ligne de la liste des conversations. */
export function stableListKey(raw) {
  return fold(raw)
    .replace(/\b\d{1,2}[:h]\d{2}( ?(am|pm))?\b/g, ' ')
    .replace(/\b(il y a |depuis )?\d+ ?(s|sec|min|mn|m|h|j|d|jours?|days?|sem|semaines?|w|weeks?|mois|mo|months?|ans?|y|years?)( ago)?\b/g, ' ')
    .replace(/\b\d{1,2}[/-]\d{1,2}([/-]\d{2,4})?\b/g, ' ')
    .replace(AGE_WORDS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

// ------------------------------------------------------------------ fenetre

/** Horodatage du debut de la fenetre d'analyse. */
export function windowStart(months, nowMs) {
  const date = new Date(nowMs);
  date.setUTCMonth(date.getUTCMonth() - months);
  return date.getTime();
}

/** Date du dernier message date d'une conversation, ou null. */
export function lastMessageAt(messages = []) {
  let last = null;
  for (const message of messages) {
    const ms = message.at ? Date.parse(message.at) : NaN;
    if (Number.isFinite(ms) && (last === null || ms > last)) last = ms;
  }
  return last;
}

/**
 * Vue d'ensemble d'un historique collecte.
 * @param {{messages: object[]}[]} threads
 */
export function summarize(threads = []) {
  let messages = 0;
  let dated = 0;
  let first = null;
  let last = null;
  let fromCustomer = 0;
  for (const thread of threads) {
    for (const message of thread.messages || []) {
      messages += 1;
      if (message.author === 'customer') fromCustomer += 1;
      const ms = message.at ? Date.parse(message.at) : NaN;
      if (!Number.isFinite(ms)) continue;
      dated += 1;
      if (first === null || ms < first) first = ms;
      if (last === null || ms > last) last = ms;
    }
  }
  return {
    threads: threads.length,
    messages,
    fromCustomer,
    fromShop: messages - fromCustomer,
    datedShare: messages ? +(dated / messages).toFixed(2) : 0,
    firstAt: first === null ? null : new Date(first).toISOString(),
    lastAt: last === null ? null : new Date(last).toISOString(),
  };
}
