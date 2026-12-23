/**
 * Lancement d'une analyse de l'historique : lit ce qui a ete collecte, analyse,
 * ecrit le rapport et les propositions. Partage par la ligne de commande
 * (`npm run history:analyze`) et par le relais (bouton des options).
 */

import { writeFile, readFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { HistoryStore } from './history.js';
import { ReplyStore } from './replies.js';
import { ProposalStore } from './proposals.js';
import { analyzeHistory, renderReport } from './analyze.js';

export const REPORT_FILE = 'history-report.md';
export const ANALYSIS_FILE = 'history-analysis.json';

/**
 * @param {object} params
 * @param {string} params.dataDir
 * @param {number} [params.months]      3 a 6 ; 6 par defaut
 * @param {number} [params.minCluster]
 * @param {number} [params.limit]       ne garder que les N conversations les plus recentes
 * @param {object|null} [params.llm]    { classify, templatize } ; null = sans modele
 * @param {number} [params.nowMs]
 * @param {(message: string) => void} [params.onProgress]
 */
export async function runAnalysis({ dataDir, months = 6, minCluster = 3, limit = 0, llm = null, nowMs = Date.now(), onProgress = () => {} }) {
  const history = new HistoryStore({ dataDir });
  await history.load();
  const replies = new ReplyStore({ dataDir });
  await replies.load();

  let threads = history.all();
  if (!threads.length) {
    throw new Error('Aucune conversation collectée : lancez d\'abord la collecte depuis le panneau (bouton « ⋯ », « Collecter l\'historique »).');
  }
  if (limit > 0 && threads.length > limit) {
    threads = [...threads].sort((a, b) => (b.harvestedAt || '').localeCompare(a.harvestedAt || '')).slice(0, limit);
  }
  onProgress(`${threads.length} conversation(s) à analyser`);

  const analysis = await analyzeHistory({
    threads,
    months,
    nowMs,
    library: replies.library(),
    llm,
    minCluster,
    onProgress,
  });

  await mkdir(dataDir, { recursive: true });
  const reportPath = path.join(dataDir, REPORT_FILE);
  await writeFile(reportPath, renderReport(analysis), 'utf8');
  await writeFile(path.join(dataDir, ANALYSIS_FILE), `${JSON.stringify(analysis, null, 2)}\n`, 'utf8');
  const proposals = await new ProposalStore({ dataDir }).replace(analysis);

  return { analysis, reportPath, pendingProposals: proposals.length };
}

/** Derniere analyse enregistree, ou null. */
export async function lastAnalysis(dataDir) {
  const file = path.join(dataDir, ANALYSIS_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return null;
  }
}
