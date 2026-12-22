/**
 * Consignes de la boutique et etat de traitement des dossiers.
 *
 * Deux fichiers, tous deux dans data/ (jamais dans le depot) :
 *   consignes.json  le fichier « sav-messages.json » importe depuis les options ;
 *   suivi.json      ce que l'equipe a marque : « traite », « en attente du
 *                   responsable (N+1) ».
 *
 * Une conversation y est designee par son empreinte : aucun pseudo.
 */

import { mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { normalizePlaybook } from '../core/playbook.js';

export const MARKS = ['traite', 'n1'];

async function readJsonFile(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

export class ConsignesStore {
  constructor({ dataDir }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'consignes.json');
    this.marksFile = path.join(dataDir, 'suivi.json');
    this.playbook = null;
    this.importedAt = null;
    this.problems = [];
    /** @type {Record<string, {state: string, at: string, listKey: string}>} */
    this.marks = {};
  }

  async load() {
    const saved = await readJsonFile(this.file);
    if (saved?.content) {
      const { playbook, problems } = normalizePlaybook(saved.content);
      this.playbook = playbook;
      this.problems = problems;
      this.importedAt = saved.importedAt || null;
    }
    const marks = await readJsonFile(this.marksFile);
    if (marks && typeof marks === 'object') this.marks = marks;
    return this;
  }

  get() {
    return this.playbook;
  }

  /** Importe un fichier de consignes ; il remplace le precedent en entier. */
  async save(content, nowMs = Date.now()) {
    const { playbook, problems } = normalizePlaybook(content);
    if (!playbook) return { saved: false, problems };
    this.playbook = playbook;
    this.problems = problems;
    this.importedAt = new Date(nowMs).toISOString();
    await mkdir(this.dataDir, { recursive: true });
    // On garde la forme normalisee : rien de ce qui a ete ecarte n'est conserve.
    const content2 = { ...playbook, colis_bloques: playbook.colis_bloques };
    await writeFile(this.file, JSON.stringify({ importedAt: this.importedAt, content: content2 }, null, 1), 'utf8');
    return { saved: true, problems };
  }

  async clear() {
    this.playbook = null;
    this.problems = [];
    this.importedAt = null;
    await rm(this.file, { force: true });
  }

  caseFor(ref) {
    return this.playbook?.clients_a_reprendre.find((c) => c.conversation === ref) || null;
  }

  blockedFor(ref) {
    return this.playbook?.colis_bloques.find((c) => c.conversation === ref) || null;
  }

  // ------------------------------------------------------------ traitement

  /**
   * Etat marque par l'equipe pour une conversation.
   * `stale` : la conversation a bouge depuis (nouveau message) — un dossier
   * « traite » redevient a traiter, un dossier « N+1 » reste chez le responsable.
   */
  markOf(threadKey, listKey = '') {
    const mark = this.marks[threadKey];
    if (!mark) return null;
    return {
      state: mark.state,
      at: mark.at,
      // Sans ligne de liste au moment du marquage, impossible de dire si le
      // client a reecrit : `keyed` le signale.
      keyed: Boolean(mark.listKey),
      stale: Boolean(listKey && mark.listKey && mark.listKey !== listKey),
    };
  }

  async setMark(threadKey, state, listKey = '', nowMs = Date.now()) {
    if (!threadKey) return null;
    if (MARKS.includes(state)) this.marks[threadKey] = { state, at: new Date(nowMs).toISOString(), listKey };
    else delete this.marks[threadKey];
    await mkdir(this.dataDir, { recursive: true });
    await writeFile(this.marksFile, JSON.stringify(this.marks), 'utf8');
    return this.markOf(threadKey, listKey);
  }

  summary() {
    const playbook = this.playbook;
    if (!playbook) return { loaded: false, problems: this.problems };
    const modes = { auto: 0, brouillon: 0, humain: 0 };
    for (const message of playbook.messages) modes[message.mode] += 1;
    return {
      loaded: true,
      importedAt: this.importedAt,
      version: playbook.version,
      adresse: playbook.adresse,
      mode_global: playbook.mode_global,
      messages: playbook.messages.length,
      modes,
      categories: [...new Set(playbook.messages.map((m) => m.categorie))],
      defauts_connus: playbook.defauts_connus,
      cases: playbook.clients_a_reprendre.length,
      blocked: playbook.colis_bloques.length,
      problems: this.problems,
    };
  }
}
