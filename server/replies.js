/**
 * Reponses enregistrees de la boutique.
 *
 * `data/replies.json` contient les textes ecrits ou modifies par la boutique.
 * Ils se combinent avec les reponses par defaut (core/replies.js) : les siens
 * passent d'abord, et une reponse de meme identifiant qu'une reponse par defaut
 * la remplace. Supprimer une reponse modifiee revient a retrouver le texte par
 * defaut ; les reponses par defaut elles-memes ne disparaissent jamais, pour
 * qu'un envoi automatique ait toujours un texte.
 *
 * Le fichier est lisible et modifiable a la main : c'est du JSON, une entree
 * par reponse.
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_REPLIES, mergeLibrary, validateReply } from '../core/replies.js';

export class ReplyStore {
  /** @param {{dataDir: string, now?: () => number}} options */
  constructor({ dataDir, now = Date.now }) {
    this.file = path.join(dataDir, 'replies.json');
    this.now = now;
    /** @type {object[]} reponses propres a la boutique */
    this.custom = [];
  }

  async load() {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      const entries = Array.isArray(saved) ? saved : saved.replies || [];
      // Un fichier edite a la main peut contenir une entree invalide : on
      // l'ecarte avec un avertissement plutot que de refuser de demarrer.
      this.custom = entries.filter((reply) => {
        const problems = validateReply(reply);
        if (problems.length || !reply.id) {
          console.warn(`[sav] réponse ignorée dans replies.json (${reply?.id || 'sans id'}) : ${problems.join(' ; ')}`);
          return false;
        }
        return true;
      });
    } catch {
      this.custom = [];
    }
  }

  async persist() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify({ replies: this.custom }, null, 2));
    await rename(tmp, this.file);
  }

  /** Bibliotheque effective, dans l'ordre de priorite. */
  library() {
    return mergeLibrary(this.custom);
  }

  /**
   * Cree ou met a jour une reponse.
   * @param {object} input { id?, title, intents?, when?, body: {fr, en?} }
   * @returns {Promise<object>} la reponse enregistree
   */
  async save(input) {
    const reply = {
      id: String(input.id || '').trim() || this.newId(input.title),
      title: String(input.title || '').trim(),
      intents: Array.isArray(input.intents) ? [...new Set(input.intents)] : [],
      when: cleanWhen(input.when),
      body: cleanBody(input.body),
      updatedAt: new Date(this.now()).toISOString(),
    };
    const problems = validateReply(reply);
    if (problems.length) {
      const error = new Error(problems.join(' ; '));
      error.problems = problems;
      throw error;
    }
    const index = this.custom.findIndex((r) => r.id === reply.id);
    if (index === -1) this.custom.unshift(reply);
    else this.custom[index] = reply;
    await this.persist();
    return this.library().find((r) => r.id === reply.id);
  }

  /**
   * Supprime une reponse de la boutique. Pour une reponse par defaut modifiee,
   * cela restaure le texte d'origine.
   * @returns {Promise<'deleted'|'restored'|'not_found'>}
   */
  async remove(id) {
    const index = this.custom.findIndex((r) => r.id === id);
    if (index === -1) return 'not_found';
    this.custom.splice(index, 1);
    await this.persist();
    return DEFAULT_REPLIES.some((r) => r.id === id) ? 'restored' : 'deleted';
  }

  newId(title) {
    const slug = String(title || 'reponse')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'reponse';
    const taken = new Set(this.library().map((r) => r.id));
    if (!taken.has(slug)) return slug;
    let n = 2;
    while (taken.has(`${slug}_${n}`)) n += 1;
    return `${slug}_${n}`;
  }
}

function cleanBody(body = {}) {
  const out = {};
  for (const [language, text] of Object.entries(body || {})) {
    const value = String(text ?? '').replace(/\r\n/g, '\n').trim();
    if (value) out[language.toLowerCase().slice(0, 5)] = value;
  }
  return out;
}

function cleanWhen(when = {}) {
  const out = {};
  for (const key of ['fulfillment', 'deliveryKind']) {
    if (Array.isArray(when?.[key]) && when[key].length) out[key] = [...new Set(when[key])];
  }
  return out;
}
