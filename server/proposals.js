/**
 * Propositions de reponses enregistrees, issues de l'analyse de l'historique.
 *
 * Elles attendent dans data/replies.proposed.json qu'un salarie les relise :
 * rien n'entre dans la bibliotheque sans passer par l'editeur des options. Une
 * proposition ecartee (ou adoptee) ne revient pas a l'analyse suivante.
 *
 * Le fichier est relu a chaque appel : l'analyse peut etre lancee en ligne de
 * commande pendant que le relais tourne.
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { normalizeReply } from '../core/history.js';

/** Empreinte du texte d'origine d'une proposition (insensible au prenom et aux numeros). */
export function proposalKey(proposal) {
  const source = proposal?.basedOn?.example || proposal?.body?.fr || '';
  return createHash('sha256').update(normalizeReply(source)).digest('hex').slice(0, 16);
}

export class ProposalStore {
  /** @param {{dataDir: string}} options */
  constructor({ dataDir }) {
    this.file = path.join(dataDir, 'replies.proposed.json');
  }

  async read() {
    if (!existsSync(this.file)) return { generatedAt: null, window: null, proposals: [], dismissed: [] };
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      return {
        generatedAt: parsed.generatedAt || null,
        window: parsed.window || null,
        proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
        dismissed: Array.isArray(parsed.dismissed) ? parsed.dismissed : [],
      };
    } catch {
      return { generatedAt: null, window: null, proposals: [], dismissed: [] };
    }
  }

  async write(state) {
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    await rename(tmp, this.file);
  }

  /** Propositions en attente de relecture. */
  async list() {
    const state = await this.read();
    return { generatedAt: state.generatedAt, window: state.window, proposals: state.proposals };
  }

  /**
   * Remplace les propositions par celles d'une nouvelle analyse, sans faire
   * revenir celles qui ont deja ete traitees.
   * @returns {Promise<object[]>} propositions retenues
   */
  async replace(analysis) {
    const state = await this.read();
    const dismissed = new Set(state.dismissed);
    const proposals = (analysis.proposals || []).filter((p) => !dismissed.has(proposalKey(p)));
    await this.write({
      generatedAt: analysis.generatedAt,
      window: analysis.window,
      proposals,
      dismissed: state.dismissed,
    });
    return proposals;
  }

  /**
   * Retire une proposition (ecartee, ou adoptee dans la bibliotheque).
   * @returns {Promise<boolean>} false si elle n'existait pas
   */
  async dismiss(id) {
    const state = await this.read();
    const target = state.proposals.find((p) => p.id === id);
    if (!target) return false;
    const key = proposalKey(target);
    await this.write({
      ...state,
      proposals: state.proposals.filter((p) => p.id !== id),
      dismissed: state.dismissed.includes(key) ? state.dismissed : [...state.dismissed, key],
    });
    return true;
  }
}
