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

import { isNoise, isReceiptThanks } from './playbook.js';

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

/** Debut de l'apercu, dans la liste Whatnot, quand le dernier message est le votre. */
const SHOP_PREFIX = /^(moi|vous|you|me)\s*:/i;

/**
 * Ce que l'apercu d'une ligne de la liste des conversations dit du dernier
 * message, sans ouvrir la conversation :
 *   - `shop`     la boutique a ecrit en dernier (« Moi : … ») ;
 *   - `closing`  le client a ecrit en dernier, un simple « merci » ou un
 *                partage de live : rien a repondre ;
 *   - `customer` le client a ecrit en dernier, et ce n'est pas un mot de la fin ;
 *   - ``         apercu vide : on ne sait pas.
 * Dans le doute (apercu coupe), c'est `customer` : mieux vaut montrer un
 * dossier de trop que d'en laisser un sans reponse.
 */
export function previewHint(preview) {
  const text = String(preview ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (SHOP_PREFIX.test(text)) return 'shop';
  // Un apercu coupe ne dit pas tout : « Merci, mais il manque… ».
  const cut = /(…|\.\.\.)$/.test(text) || text.length > 60;
  if (!cut && (isNoise({ text }) || isClosing(text) || isReceiptThanks(text))) return 'closing';
  return 'customer';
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

/** Deux fois le meme long message de la boutique dans le fil. */
function repeatedReply(messages) {
  const seen = new Set();
  for (const message of messages) {
    if (message.author !== 'shop') continue;
    const flat = unaccent(message.text).replace(/[^a-z]+/g, ' ').trim();
    if (flat.length < 80) continue;
    // Le debut suffit : la salutation et les variables changent, pas le corps.
    const key = flat.split(' ').slice(2, 16).join(' ');
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

/**
 * Etat d'une conversation.
 *
 * Les partages de live et les messages vides ne comptent pas : ils ne sont ni
 * une demande ni une reponse.
 *
 *  - `awaiting_shop`     le client a ecrit en dernier, et ce n'est pas un merci ;
 *  - `awaiting_customer` la boutique lui a demande quelque chose ;
 *  - `answered`          la boutique a repondu, le client n'a rien ajoute ;
 *  - `closed`            le client a remercie ou confirme la reception.
 *
 * `check` signale un dossier « repondu » qui n'est peut-etre pas regle : le
 * client a relance plusieurs fois, ou la boutique lui a envoye deux fois le
 * meme texte.
 *
 * @param {{author: string, text: string, at: string|null}[]} messages
 * @param {number} nowMs
 * @param {{staleDays?: number}} [options]
 */
export function threadStatus(messages = [], nowMs, { staleDays = 7 } = {}) {
  const useful = messages.filter((m) => !isNoise(m));
  const last = useful[useful.length - 1];
  if (!last) return { status: 'closed', level: 'closed', ageDays: null, since: null, check: false, relances: 0 };

  // Derniere salve : les messages consecutifs du dernier auteur.
  let start = useful.length - 1;
  while (start > 0 && useful[start - 1].author === last.author) start -= 1;
  const run = useful.slice(start);
  const since = run.find((m) => m.at)?.at || last.at || null;
  const days = ageDays(since, nowMs);

  // Nombre de fois ou le client a repris la parole apres une reponse.
  let relances = 0;
  for (let i = 1; i < useful.length; i += 1) {
    if (useful[i].author === 'customer' && useful[i - 1].author === 'shop' && !isClosing(useful[i].text) && !isReceiptThanks(useful[i].text)) relances += 1;
  }

  let status;
  if (last.author === 'customer') {
    const answeredBefore = start > 0;
    const thanks = run.every((m) => isClosing(m.text) || isReceiptThanks(m.text));
    status = answeredBefore && thanks ? 'closed' : 'awaiting_shop';
  } else {
    status = run.some((m) => asksSomething(m.text)) ? 'awaiting_customer' : 'answered';
  }
  const open = status === 'awaiting_shop' || status === 'awaiting_customer';
  return {
    status,
    level: open ? levelOf(days, staleDays) : 'closed',
    ageDays: days,
    since,
    check: status === 'answered' && (relances >= 2 || repeatedReply(useful)),
    relances,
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
    // Repondu sans retour du client ; « to_check » : repondu, mais le client
    // avait relance plusieurs fois ou recu deux fois le meme texte.
    answered: 0,
    to_check: 0,
    closed: 0,
    tooOld: 0,
  };
  const cases = [];
  for (const thread of threads) {
    const messages = thread.messages || [];
    const state = threadStatus(messages, nowMs, { staleDays });
    if (state.status === 'closed' || (state.status === 'answered' && !state.check)) {
      counts[state.status] += 1;
      continue;
    }
    if (state.since && Date.parse(state.since) < horizon) {
      counts.tooOld += 1;
      continue;
    }
    if (state.check) {
      state.status = 'to_check';
      counts.to_check += 1;
    } else counts[state.status][state.level] += 1;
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
  const rank = { awaiting_shop: 0, to_check: 1, awaiting_customer: 2 };
  cases.sort((a, b) => rank[a.status] - rank[b.status] || (b.ageDays ?? -1) - (a.ageDays ?? -1));
  return { generatedAt: new Date(nowMs).toISOString(), staleDays, months, threads: threads.length, counts, cases: cases.slice(0, maxCases), truncated: cases.length > maxCases };
}
