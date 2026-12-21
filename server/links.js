/**
 * Liens « pseudo client -> commande » etablis par un salarie.
 *
 * L'API Whatnot ne renvoie pas l'acheteur (`buyer: null`), donc rien ne dit a
 * quel client appartient une commande. Tant que c'est le cas, c'est un humain
 * qui fait le rapprochement, UNE fois : il colle le numero de commande dans le
 * panneau, et le lien est memorise ici. Les messages suivants du meme client
 * sur cette commande — et sur les autres commandes du meme colis — sont alors
 * resolus sans intervention, et l'envoi automatique redevient possible.
 *
 * Un lien est une affirmation d'identite faite par un salarie : il est date,
 * journalise, et revocable.
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import { normalizeUsername } from './catalog.js';

export class Links {
  /** @param {{dataDir: string, now?: () => number}} options */
  constructor({ dataDir, now = Date.now }) {
    this.file = path.join(dataDir, 'links.json');
    this.now = now;
    /** @type {Map<string, {orderId: string, at: string, by: string}[]>} */
    this.byUser = new Map();
  }

  async load() {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      for (const [user, entries] of Object.entries(saved.links || {})) {
        this.byUser.set(user, entries);
      }
    } catch {
      // Pas encore de liens : etat normal au premier demarrage.
    }
  }

  async save() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify({ links: Object.fromEntries(this.byUser) }, null, 2));
    await rename(tmp, this.file);
  }

  /**
   * @param {string} username
   * @param {string} orderId
   * @param {string} by origine du lien ('manual', 'csv')
   * @returns {Promise<boolean>} false si le lien existait deja
   */
  async link(username, orderId, by = 'manual') {
    const key = normalizeUsername(username);
    if (!key || !orderId) throw new Error('Pseudo et numero de commande requis');
    const entries = this.byUser.get(key) || [];
    if (entries.some((e) => e.orderId === String(orderId))) return false;
    entries.push({ orderId: String(orderId), at: new Date(this.now()).toISOString(), by });
    this.byUser.set(key, entries);
    await this.save();
    return true;
  }

  async unlink(username, orderId) {
    const key = normalizeUsername(username);
    const entries = (this.byUser.get(key) || []).filter((e) => e.orderId !== String(orderId));
    if (entries.length) this.byUser.set(key, entries);
    else this.byUser.delete(key);
    await this.save();
  }

  /** @returns {string[]} identifiants de commande lies a ce pseudo */
  ordersFor(username) {
    return (this.byUser.get(normalizeUsername(username)) || []).map((e) => e.orderId);
  }

  get size() {
    let n = 0;
    for (const entries of this.byUser.values()) n += entries.length;
    return n;
  }
}
