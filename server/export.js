/**
 * Exports CSV : ce que la boutique a reellement recu et repondu, dans un
 * format lisible par un tableur et transmissible pour analyse.
 *
 * Deux fichiers :
 *   - conversations : une ligne par message de l'historique collecte ;
 *   - reponses      : une ligne par demande traitee avec l'outil (journal
 *                     d'audit) — ce que l'IA proposait, ce qui est parti.
 *
 * Regle de la boutique : aucune donnee acheteur. Les conversations sont deja
 * nettoyees a la collecte ; les extraits du journal le sont ici. Une
 * conversation est designee par une empreinte courte, la meme dans les deux
 * fichiers : on peut rapprocher une decision de son fil sans savoir de qui
 * il s'agit.
 */

import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { scrubMessage } from '../core/history.js';
import { threadStatus } from '../core/followup.js';
import { redact } from '../core/redact.js';
import { isLiveShare } from '../core/playbook.js';

const SEP = ';';

/** Champ CSV : guillemets doubles, et neutralisation des formules de tableur. */
function cell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  // Un texte commencant par = + - @ serait execute comme une formule.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""').replace(/\r\n?/g, '\n')}"`;
}

/** Assemble un CSV (BOM pour Excel, separateur point-virgule). */
export function toCsv(header, rows) {
  const lines = [header, ...rows].map((row) => row.map(cell).join(SEP));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

const STATUS_LABELS = {
  awaiting_shop: 'en attente de la boutique',
  awaiting_customer: 'en attente du client',
  answered: 'répondu, sans retour du client',
  to_check: 'répondu, à vérifier (client relancé ou même texte envoyé deux fois)',
  closed: 'clos',
};
const LEVEL_LABELS = { recent: 'moins d\'un jour', late: '1 à 7 jours', cold: 'plus de 7 jours', unknown: 'date inconnue', closed: '' };

export const statusLabel = (status) => STATUS_LABELS[status] || status;
export const levelLabel = (level) => LEVEL_LABELS[level] ?? level;

/** Empreinte courte d'une conversation, commune aux deux exports. */
export const shortId = (key) => String(key || '').slice(0, 8);

/**
 * Une ligne par message.
 * @param {{threadKey: string, harvestedAt?: string, messages: object[]}[]} threads
 * @param {number} nowMs
 */
export function conversationsCsv(threads, nowMs) {
  const header = [
    'conversation', 'n', 'date', 'auteur', 'texte', 'statut_conversation', 'anciennete', 'jours_attente', 'collecte_le',
    // Ajoutees en fin de ligne pour ne pas deplacer les colonnes existantes.
    'date_approx', 'nature',
  ];
  const rows = [];
  const ordered = [...threads].sort((a, b) => lastDate(b).localeCompare(lastDate(a)));
  for (const thread of ordered) {
    const state = threadStatus(thread.messages, nowMs);
    thread.messages.forEach((message, index) => {
      rows.push([
        shortId(thread.threadKey),
        index + 1,
        message.at ? message.at.slice(0, 10) : '',
        message.author === 'shop' ? 'boutique' : 'client',
        message.text,
        statusLabel(state.check ? 'to_check' : state.status),
        levelLabel(state.level),
        state.level === 'closed' || state.ageDays === null ? '' : state.ageDays,
        (thread.harvestedAt || '').slice(0, 10),
        message.approx ? 'oui' : '',
        isLiveShare(message.text) ? 'partage de live' : '',
      ]);
    });
  }
  return toCsv(header, rows);
}

function lastDate(thread) {
  return thread.messages.reduce((best, m) => (m.at && m.at > best ? m.at : best), '');
}

const OUTCOME_LABELS = {
  sent: 'envoyée telle quelle',
  sent_edited: 'envoyée après modification',
  sent_by_human: 'réponse écrite par un salarié',
  cancelled: 'annulée',
  failed: 'envoi échoué',
};
const ACTION_LABELS = { auto_send: 'envoi automatique', draft: 'brouillon', escalate: 'transmis à un humain', ignore: 'aucune réponse' };

const clean = (text) => scrubMessage(String(text || ''), '', (t) => redact(t).text, { author: 'customer' });

/**
 * Une ligne par demande traitee avec l'outil.
 * @param {object[]} entries lignes du journal d'audit, dans l'ordre
 */
export function repliesCsv(entries) {
  const header = [
    'date', 'conversation', 'type_demande', 'confiance', 'proposition_ia', 'resultat', 'reponse_enregistree',
    'motifs_blocage', 'message_client', 'texte_propose', 'texte_envoye',
  ];
  const outcomes = new Map();
  for (const entry of entries) {
    if (entry.type === 'outcome' && entry.decisionId) outcomes.set(entry.decisionId, entry);
  }
  const rows = entries
    .filter((entry) => entry.type === 'decision')
    .map((decision) => {
      const outcome = outcomes.get(decision.decisionId);
      return [
        (decision.at || '').slice(0, 16).replace('T', ' '),
        shortId(decision.threadId),
        decision.intent || '',
        decision.classification?.confidence ?? decision.confidence ?? '',
        ACTION_LABELS[decision.action] || decision.action || '',
        outcome ? OUTCOME_LABELS[outcome.status] || outcome.status : 'sans suite enregistrée',
        outcome?.replyId || '',
        [].concat(decision.blockedBy || []).join(', '),
        clean(decision.lastCustomerMessage),
        decision.replyText ? scrubMessage(decision.replyText, '', (t) => redact(t).text, { author: 'shop' }) : '',
        outcome?.sentText ? scrubMessage(outcome.sentText, '', (t) => redact(t).text, { author: 'shop' }) : '',
      ];
    });
  return toCsv(header, rows);
}

/** Lit tout le journal d'audit. */
export async function readJournal(file) {
  const entries = [];
  if (!existsSync(file)) return entries;
  const rl = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // Ligne tronquee : ignoree.
    }
  }
  return entries;
}
