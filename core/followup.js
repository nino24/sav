/**
 * Suivi des conversations : qui attend qui, et depuis quand.
 *
 * A partir de l'historique collecte, chaque conversation recoit un etat :
 *   - `awaiting_shop`     le client a ecrit en dernier : la boutique doit repondre ;
 *   - `awaiting_customer` la boutique a demande quelque chose (bordereau, photo,
 *                         precision) et le client n'a pas repondu ;
 *   - `closed`            rien n'est attendu (reponse donnee, ou simple « merci »).
 * et une anciennete : `recent` (moins d'un jour), `late` (un a sept jours),
 * `cold` (plus de sept jours — le dossier oublie).
 *
 * Module pur : pas d'I/O, l'instant present est fourni. Les dates de
 * l'historique sont au jour pres : l'anciennete aussi.
 */

const DAY = 86400000;

const unaccent = (text) =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

/**
 * Vocabulaire d'un dernier mot de politesse (« ok merci, bonne journee »).
 * Un message fait uniquement de ces mots n'attend pas de reponse.
 */
const CLOSING_WORDS = new Set(
  ('merci mercii beaucoup bcp bien ok okay oki d accord dac dacc super parfait top nickel genial cool recu c est bon bonne ' +
    'note ca marche entendu impeccable pas de souci soucis probleme problemes journee soiree fin semaine weekend week end ' +
    'a bientot au revoir thanks thank you great perfect bisous je vous te remercie tres oui pour votre ta reponse retour ' +
    'aide tout et encore infiniment la le l rapidite reactivite egalement aussi excellente toi meme equipe bonjour bonsoir ' +
    'cordialement compris vu ah oh').split(' '),
);

/** La boutique attend quelque chose du client. */
const REQUEST = /\?|pouvez[- ]vous|pourriez[- ]vous|merci de (nous )?(envoyer|transmettre|preciser|confirmer|indiquer|fournir|joindre)|envoyez[- ]nous|faites[- ]nous|dites[- ]nous|tenez[- ]nous|revenez vers nous|nous (envoyer|transmettre|faire parvenir|communiquer)|avez[- ]vous|auriez[- ]vous|une photo|le bordereau|could you|can you|please (send|confirm|provide)/;

/** Un message de cloture : court, sans question, fait de mots de politesse (ou d'emojis). */
export function isClosing(text) {
  const raw = String(text ?? '');
  if (raw.includes('?') || raw.length > 100) return false;
  const words = unaccent(raw).replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  return words.every((word) => CLOSING_WORDS.has(word));
}

/** La boutique a-t-elle demande quelque chose dans ce message ? */
export function asksSomething(text) {
  return REQUEST.test(unaccent(text));
}

function ageDays(iso, nowMs) {
  const ms = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(ms)) return null;
  return Math.max(0, Math.floor((nowMs - ms) / DAY));
}

function levelOf(days, staleDays) {
  if (days === null) return 'unknown';
  if (days < 1) return 'recent';
  return days > staleDays ? 'cold' : 'late';
}

/**
 * Etat d'une conversation.
 * @param {{author: string, text: string, at: string|null}[]} messages
 * @param {number} nowMs
 * @param {{staleDays?: number}} [options]
 */
export function threadStatus(messages = [], nowMs, { staleDays = 7 } = {}) {
  const last = messages[messages.length - 1];
  if (!last) return { status: 'closed', level: 'unknown', ageDays: null, since: null };

  // Derniere salve : les messages consecutifs du dernier auteur.
  let start = messages.length - 1;
  while (start > 0 && messages[start - 1].author === last.author) start -= 1;
  const run = messages.slice(start);
  const since = run.find((m) => m.at)?.at || last.at || null;
  const days = ageDays(since, nowMs);

  let status;
  if (last.author === 'customer') {
    const answeredBefore = start > 0;
    status = answeredBefore && run.every((m) => isClosing(m.text)) ? 'closed' : 'awaiting_shop';
  } else {
    status = run.some((m) => asksSomething(m.text)) ? 'awaiting_customer' : 'closed';
  }
  return {
    status,
    level: status === 'closed' ? 'closed' : levelOf(days, staleDays),
    ageDays: days,
    since,
  };
}

const excerpt = (text, max) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * Tableau de suivi de tout l'historique.
 * @param {{threadKey: string, messages: object[]}[]} threads
 * @param {number} nowMs
 * @param {{staleDays?: number, months?: number, maxCases?: number}} [options]
 *   `months` : on ne remonte pas au-dela (un dossier de l'an dernier n'est plus un dossier)
 */
export function followUp(threads = [], nowMs, { staleDays = 7, months = 6, maxCases = 200 } = {}) {
  const horizon = nowMs - months * 30.44 * DAY;
  const counts = {
    awaiting_shop: { recent: 0, late: 0, cold: 0, unknown: 0 },
    awaiting_customer: { recent: 0, late: 0, cold: 0, unknown: 0 },
    closed: 0,
    tooOld: 0,
  };
  const cases = [];
  for (const thread of threads) {
    const messages = thread.messages || [];
    const state = threadStatus(messages, nowMs, { staleDays });
    if (state.status === 'closed') {
      counts.closed += 1;
      continue;
    }
    if (state.since && Date.parse(state.since) < horizon) {
      counts.tooOld += 1;
      continue;
    }
    counts[state.status][state.level] += 1;
    const lastCustomer = [...messages].reverse().find((m) => m.author === 'customer');
    const lastShop = [...messages].reverse().find((m) => m.author === 'shop');
    cases.push({
      id: String(thread.threadKey || '').slice(0, 8),
      ...state,
      messages: messages.length,
      shopReplies: messages.filter((m) => m.author === 'shop').length,
      lastCustomer: excerpt(lastCustomer?.text, 220),
      lastShop: excerpt(lastShop?.text, 160),
    });
  }
  // Les plus anciens dossiers en attente de la boutique d'abord.
  const rank = { awaiting_shop: 0, awaiting_customer: 1 };
  cases.sort((a, b) => rank[a.status] - rank[b.status] || (b.ageDays ?? -1) - (a.ageDays ?? -1));
  return { generatedAt: new Date(nowMs).toISOString(), staleDays, months, threads: threads.length, counts, cases: cases.slice(0, maxCases), truncated: cases.length > maxCases };
}
