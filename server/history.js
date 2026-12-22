/**
 * Historique des conversations collecte par l'extension.
 *
 * Un fichier JSONL, une conversation par ligne, en ajout seul : une collecte
 * interrompue ne perd rien, et reprendre ne fait que rajouter des lignes. A la
 * relecture, on garde pour chaque conversation la version la plus complete.
 *
 * Regle de la boutique : aucune donnee acheteur dans les fichiers. Une
 * conversation est donc enregistree SANS pseudo ni nom : elle est designee par
 * une empreinte, et le texte des messages est nettoye avant ecriture (prenom
 * apres la salutation, pseudo, e-mail, telephone, moyens de paiement). Le
 * fichier reste dans data/, hors du depot, et ne sert qu'a l'analyse locale.
 */

import { appendFile, readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { datedMessages, parseAge, parseDateHint, dateShape, lastMessageAt, summarize, scrubMessage, stableListKey } from '../core/history.js';
import { threadStatus } from '../core/followup.js';
import { redact } from '../core/redact.js';
import { identityKey } from './identity.js';

export class HistoryStore {
  /** @param {{dataDir: string, now?: () => number}} options */
  constructor({ dataDir, now = Date.now }) {
    this.file = path.join(dataDir, 'history.jsonl');
    this.dataDir = dataDir;
    this.now = now;
    /** @type {Map<string, object>} */
    this.threads = new Map();
    this.lines = 0;
  }

  async load() {
    this.threads.clear();
    this.lines = 0;
    if (!existsSync(this.file)) return;
    const content = await readFile(this.file, 'utf8');
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      this.lines += 1;
      try {
        this.keepBest(JSON.parse(line));
      } catch {
        // Ligne tronquee par un arret brutal : on l'ignore.
      }
    }
    // Apres plusieurs collectes, le fichier porte des doublons : on le reecrit
    // avec une seule ligne par conversation.
    if (this.lines > this.threads.size * 2 + 20) await this.compact();
  }

  /** Garde, pour une conversation, la version qui contient le plus de messages. */
  keepBest(record) {
    if (!record?.threadKey || !Array.isArray(record.messages)) return false;
    const known = this.threads.get(record.threadKey);
    const better =
      !known ||
      record.messages.length > known.messages.length ||
      (record.messages.length === known.messages.length &&
        (record.harvestedAt || '') >= (known.harvestedAt || ''));
    if (better) this.threads.set(record.threadKey, record);
    return better;
  }

  async compact() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, [...this.threads.values()].map((t) => JSON.stringify(t)).join('\n') + '\n');
    await rename(tmp, this.file);
    this.lines = this.threads.size;
  }

  /**
   * Enregistre une conversation lue dans la page.
   * @param {object} input { threadId, customerName, url, listKey, rows, harvestedAt }
   *   `rows` : lignes brutes {author, text, dateHint} dans l'ordre d'affichage.
   */
  async save(input) {
    const threadId = String(input.threadId || '').trim();
    if (!threadId) throw new Error('threadId requis');
    const harvestedAtMs = Date.parse(input.harvestedAt) || this.now();
    const customerName = String(input.customerName || '');
    // Le pseudo sert a nettoyer les messages, puis disparait : il n'est ecrit
    // nulle part.
    const dating = this.dating(input, harvestedAtMs);
    const messages = datedMessages(input.rows || [], harvestedAtMs, dating).map((message) => ({
      ...message,
      text: scrubMessage(message.text, customerName, (t) => redact(t).text, { author: message.author }),
    }));
    const unparsedDates = [...new Set(dating.unparsed)].slice(0, 8);
    if (messages.length === 0) return { saved: false, reason: 'aucun message lisible', messages: 0, unparsedDates };

    const record = {
      // Empreintes : « la meme conversation », jamais « la conversation de X ».
      threadKey: identityKey(threadId, this.dataDir),
      // Empreinte de la ligne dans la liste des conversations : si elle n'a pas
      // change a la collecte suivante, il n'y a pas de nouveau message.
      listKey: this.listKeyOf(input.listKey),
      harvestedAt: new Date(harvestedAtMs).toISOString(),
      messages,
    };
    const kept = this.keepBest(record);
    if (kept) {
      await mkdir(path.dirname(this.file), { recursive: true });
      await appendFile(this.file, `${JSON.stringify(record)}\n`, 'utf8');
      this.lines += 1;
    }
    const last = lastMessageAt(messages);
    return {
      saved: kept,
      messages: messages.length,
      dated: messages.filter((m) => m.at).length,
      lastAt: last === null ? null : new Date(last).toISOString(),
      total: this.threads.size,
      unparsedDates,
    };
  }

  /**
   * Ce que la liste des conversations dit de l'anciennete du fil, et de quoi
   * recueillir la forme des dates non reconnues (diagnostic).
   */
  dating(input, nowMs) {
    const unparsed = [];
    const raw = String(input.listAge || '').trim().slice(0, 40);
    let listAgeMs = raw ? parseAge(raw) : null;
    if (raw && listAgeMs === null) {
      // Au-dela de quelques semaines, la liste affiche parfois une date.
      const asDate = parseDateHint(raw, nowMs);
      if (asDate !== null) listAgeMs = Math.max(0, nowMs - asDate);
      else unparsed.push(`liste : ${dateShape(raw)}`);
    }
    return { listAgeMs, unparsed };
  }

  listKeyOf(raw) {
    const stable = stableListKey(raw);
    return stable ? identityKey(`liste:${stable}`, this.dataDir) : '';
  }

  /**
   * Lit une conversation sans rien enregistrer : sert a verifier, avant de
   * lancer une collecte, que la page est bien comprise (auteurs, dates).
   */
  preview(input) {
    const nowMs = Date.parse(input.harvestedAt) || this.now();
    const dating = this.dating(input, nowMs);
    const messages = datedMessages(input.rows || [], nowMs, dating);
    return { ...summarize([{ messages }]), unparsedDates: [...new Set(dating.unparsed)].slice(0, 8) };
  }

  /**
   * Pour chaque ligne de la liste des conversations, dit si elle a deja ete
   * collectee dans cet etat : c'est ce qui permet de reprendre une collecte
   * sans tout relire.
   * @param {string[]} listKeys textes bruts des lignes (non conserves)
   * @returns {boolean[]}
   */
  known(listKeys = []) {
    return this.lookup(listKeys).known;
  }

  /**
   * Comme `known`, avec la date du dernier message des conversations connues :
   * le collecteur sait ainsi qu'il sort de la periode demandee meme quand il
   * saute des conversations deja lues.
   * @returns {{known: boolean[], lastAt: (string|null)[]}}
   */
  lookup(listKeys = []) {
    const byKey = new Map();
    for (const thread of this.all()) if (thread.listKey) byKey.set(thread.listKey, thread);
    const known = [];
    const lastAt = [];
    for (const raw of listKeys) {
      const thread = byKey.get(this.listKeyOf(raw));
      known.push(Boolean(thread));
      const last = thread ? lastMessageAt(thread.messages) : null;
      lastAt.push(last === null ? null : new Date(last).toISOString());
    }
    return { known, lastAt };
  }

  /**
   * Etat des dossiers pour des lignes de la liste des conversations, lues en
   * direct dans la page. Le nom ne sert qu'a retrouver l'empreinte : il n'est
   * ni enregistre ni journalise.
   * @param {{name?: string, key?: string, age?: string}[]} rows
   * @param {number} nowMs
   * @returns {{known: boolean, unchanged: boolean, status: string|null, level: string|null, ageDays: number|null, listDays: number|null}[]}
   *   `unchanged` : la ligne est telle qu'a la collecte — l'etat est a jour ;
   *   `listDays` : anciennete du dernier message d'apres la liste
   */
  followLookup(rows = [], nowMs = this.now()) {
    const byList = new Map();
    for (const thread of this.all()) if (thread.listKey) byList.set(thread.listKey, thread);
    return rows.map((row) => {
      const ageMs = parseAge(String(row.age || '').slice(0, 40));
      const listDays = ageMs === null ? null : Math.floor(ageMs / 86400000);
      const listKey = this.listKeyOf(row.key);
      const name = String(row.name || '').trim().toLowerCase();
      const thread = (name && this.threads.get(identityKey(`name:${name}`, this.dataDir))) || byList.get(listKey);
      // Empreinte derivee du nom seul : elle sert a retrouver ce que l'equipe a
      // marque, meme pour une conversation jamais collectee.
      const nameKey = name ? identityKey(`name:${name}`, this.dataDir) : '';
      if (!thread) return { known: false, unchanged: false, status: null, level: null, ageDays: null, listDays, threadKey: nameKey, listKey };
      const state = threadStatus(thread.messages, nowMs);
      return {
        known: true,
        threadKey: thread.threadKey,
        listKey,
        check: state.check,
        unchanged: Boolean(listKey) && thread.listKey === listKey,
        status: state.status,
        level: state.level,
        ageDays: state.ageDays,
        listDays,
      };
    });
  }

  /**
   * Efface tout l'historique collecte (une collecte faite sur une page mal lue
   * ne vaut rien : mieux vaut repartir de zero). Ne touche a rien d'autre.
   * @returns {Promise<number>} nombre de conversations effacees
   */
  async clear() {
    const count = this.threads.size;
    this.threads.clear();
    this.lines = 0;
    await rm(this.file, { force: true });
    return count;
  }

  all() {
    return [...this.threads.values()];
  }

  status() {
    return summarize(this.all());
  }
}
