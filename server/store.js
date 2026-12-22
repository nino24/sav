/**
 * Journal d'audit et compteurs.
 *
 * Tout passe par un fichier JSONL en append : une ligne par decision, jamais
 * modifiee. C'est ce fichier qui permet de repondre a « pourquoi ce message
 * est-il parti tout seul ? » trois semaines plus tard, et de mesurer ou part
 * le temps de l'equipe.
 *
 * L'etat des fils (nombre de reponses automatiques, reprise humaine) est
 * reconstruit depuis le journal au demarrage, puis maintenu en memoire. Pas de
 * base de donnees : a moins de 50 demandes par jour, un fichier suffit et reste
 * lisible avec `grep`.
 */

import { appendFile, readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const AUDIT_PATH = path.join(DATA_DIR, 'audit.jsonl');

/** @type {Map<string, {autoRepliesSent: number, lastAutoAtMs: number, humanRepliedAfterLastAuto: boolean, escalated: boolean}>} */
const threads = new Map();

/** @type {{hourKey: string, autoSent: number}} */
let hourly = { hourKey: '', autoSent: 0 };

/** @type {Map<string, object>} decisions en attente de confirmation d'envoi */
const pending = new Map();

function hourKey(ms) {
  return new Date(ms).toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

export function threadState(threadId) {
  return (
    threads.get(threadId) || {
      autoRepliesSent: 0,
      lastAutoAtMs: 0,
      humanRepliedAfterLastAuto: false,
      escalated: false,
    }
  );
}

export function counters(nowMs) {
  const key = hourKey(nowMs);
  if (hourly.hourKey !== key) hourly = { hourKey: key, autoSent: 0 };
  return { autoSentThisHour: hourly.autoSent };
}

/** Marque un fil comme escalade (persiste dans le journal via `record`). */
export function markEscalated(threadId) {
  const state = threadState(threadId);
  threads.set(threadId, { ...state, escalated: true });
}

/** Un salarie a repondu manuellement : on suspend l'automatique sur ce fil. */
export function markHumanReply(threadId) {
  const state = threadState(threadId);
  threads.set(threadId, { ...state, humanRepliedAfterLastAuto: true });
}

/**
 * Ecrit une ligne d'audit.
 * @param {object} entry
 */
export async function record(entry) {
  await mkdir(DATA_DIR, { recursive: true });
  await appendFile(AUDIT_PATH, `${JSON.stringify(entry)}\n`, 'utf8');
  applyThreadState(entry);
  if (isAutoSend(entry)) bumpHourly(Date.parse(entry.at) || Date.now());
}

function isAutoSend(entry) {
  return entry.type === 'outcome' && entry.status === 'sent' && entry.action === 'auto_send';
}

/**
 * Applique une ligne d'audit a l'etat des fils. Idempotent par nature de
 * l'operation escalade / reprise humaine, mais PAS pour le compteur de reponses
 * automatiques : cette fonction n'est donc appelee qu'une fois par ligne, soit a
 * l'ecriture, soit pendant `hydrate` — jamais les deux.
 */
function applyThreadState(entry) {
  if (!entry.threadId) return;
  if (entry.type === 'decision' && entry.action === 'escalate') {
    markEscalated(entry.threadId);
  }
  if (entry.type === 'outcome') {
    if (isAutoSend(entry)) {
      const state = threadState(entry.threadId);
      threads.set(entry.threadId, {
        ...state,
        autoRepliesSent: state.autoRepliesSent + 1,
        lastAutoAtMs: Date.parse(entry.at) || 0,
        humanRepliedAfterLastAuto: false,
      });
    }
    if (entry.status === 'sent_by_human') markHumanReply(entry.threadId);
  }
}

function bumpHourly(ms) {
  const key = hourKey(ms);
  if (hourly.hourKey !== key) {
    // Un envoi horodate dans une heure passee ne remplit pas le quota courant.
    if (key < hourly.hourKey) return;
    hourly = { hourKey: key, autoSent: 0 };
  }
  hourly.autoSent += 1;
}

/**
 * Reconstruit l'etat en memoire depuis le journal.
 *
 * Remet l'etat a zero avant de rejouer : appeler `hydrate` deux fois doit donner
 * le meme resultat qu'une fois, sinon les compteurs derivent et le garde-fou
 * anti-boucle laisse passer une seconde reponse automatique.
 */
/**
 * Met un ancien journal en conformite avec la regle « aucune donnee acheteur
 * dans les fichiers ». Les premieres versions y ecrivaient l'identifiant de
 * conversation tel que lu dans la page ; sur une messagerie sans identifiant
 * dans l'adresse, c'est « name:<pseudo> ». Chaque identifiant devient une
 * empreinte, et les textes sont nettoyes du pseudo et du prenom.
 *
 * @param {(threadId: string) => string} keyOf  empreinte d'un identifiant
 * @param {(text: string, pseudo: string) => string} scrub nettoyage d'un texte
 * @returns {Promise<{rewritten: number}>} nombre de lignes corrigees
 */
export async function pseudonymizeJournal(keyOf, scrub) {
  if (!existsSync(AUDIT_PATH)) return { rewritten: 0 };
  const content = await readFile(AUDIT_PATH, 'utf8');
  let rewritten = 0;
  const lines = content.split('\n').map((line) => {
    if (!line.trim()) return line;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return line;
    }
    if (!entry.threadId || /^[0-9a-f]{24}$/.test(entry.threadId)) return line;
    const pseudo = /^name:/.test(entry.threadId) ? entry.threadId.slice(5) : '';
    for (const field of ['lastCustomerMessage', 'replyText', 'sentText']) {
      if (typeof entry[field] === 'string') entry[field] = scrub(entry[field], pseudo);
    }
    entry.threadId = keyOf(entry.threadId);
    rewritten += 1;
    return JSON.stringify(entry);
  });
  if (rewritten > 0) {
    const tmp = `${AUDIT_PATH}.tmp`;
    await writeFile(tmp, lines.join('\n'), 'utf8');
    await rename(tmp, AUDIT_PATH);
  }
  return { rewritten };
}

export async function hydrate() {
  threads.clear();
  const nowHour = hourKey(Date.now());
  hourly = { hourKey: nowHour, autoSent: 0 };

  if (!existsSync(AUDIT_PATH)) return { lines: 0 };

  let lines = 0;
  const rl = createInterface({
    input: createReadStream(AUDIT_PATH, 'utf8'),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // Ligne corrompue : on l'ignore plutot que d'empecher le demarrage.
      continue;
    }
    applyThreadState(entry);
    if (isAutoSend(entry) && hourKey(Date.parse(entry.at) || 0) === nowHour) {
      hourly.autoSent += 1;
    }
    lines += 1;
  }
  return { lines };
}

/** Memorise une decision en attente de confirmation d'envoi. */
export function stashPending(decisionId, payload) {
  pending.set(decisionId, { ...payload, stashedAtMs: Date.now() });
  // Purge simple : on ne garde pas plus de 500 decisions en vol.
  if (pending.size > 500) {
    const oldest = [...pending.entries()].sort((a, b) => a[1].stashedAtMs - b[1].stashedAtMs)[0];
    if (oldest) pending.delete(oldest[0]);
  }
}

export function takePending(decisionId) {
  const value = pending.get(decisionId);
  pending.delete(decisionId);
  return value;
}

/** Dernieres lignes du journal, pour l'ecran d'audit. */
export async function tail(limit = 50) {
  if (!existsSync(AUDIT_PATH)) return [];
  const content = await readFile(AUDIT_PATH, 'utf8');
  const lines = content.split('\n').filter((l) => l.trim());
  return lines
    .slice(-limit)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .reverse();
}

/** Statistiques agregees : ou part le temps de l'equipe. */
export async function stats() {
  const entries = await tail(100000);
  const byIntent = {};
  const byAction = { auto_send: 0, draft: 0, escalate: 0 };
  const blockedBy = {};
  let sent = 0;
  let cancelled = 0;
  let edited = 0;
  const byReply = {};

  for (const e of entries) {
    if (e.type === 'decision') {
      byAction[e.action] = (byAction[e.action] || 0) + 1;
      byIntent[e.intent] = byIntent[e.intent] || { total: 0, auto: 0 };
      byIntent[e.intent].total += 1;
      if (e.action === 'auto_send') byIntent[e.intent].auto += 1;
      for (const id of e.blockedBy || []) blockedBy[id] = (blockedBy[id] || 0) + 1;
    }
    if (e.type === 'outcome') {
      if (e.status === 'sent') sent += 1;
      if (e.status === 'cancelled') cancelled += 1;
      if (e.status === 'sent_edited') edited += 1;
      // Usage de la bibliotheque : envoyee telle quelle, ou retouchee avant.
      if (e.replyId && (e.status === 'sent' || e.status === 'sent_edited')) {
        byReply[e.replyId] = byReply[e.replyId] || { sent: 0, edited: 0 };
        byReply[e.replyId][e.status === 'sent' ? 'sent' : 'edited'] += 1;
      }
    }
  }

  const total = Object.values(byAction).reduce((a, b) => a + b, 0);
  return {
    total,
    byAction,
    autoRate: total ? +(byAction.auto_send / total).toFixed(3) : 0,
    byIntent,
    topBlockers: Object.entries(blockedBy)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([id, count]) => ({ id, count })),
    outcomes: { sent, cancelled, edited },
    // Une reponse souvent retouchee avant envoi est un texte a revoir.
    topReplies: Object.entries(byReply)
      .map(([id, n]) => ({ id, count: n.sent + n.edited, edited: n.edited }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10),
  };
}

export { AUDIT_PATH };
