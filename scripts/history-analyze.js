#!/usr/bin/env node
/**
 * Analyse de l'historique collecte : typologie des demandes, reponses
 * recurrentes, propositions de reponses enregistrees.
 *
 *   npm run history:analyze                 6 derniers mois, avec le modele
 *   npm run history:analyze -- --months 3   3 derniers mois
 *   npm run history:analyze -- --no-llm     sans modele : reponses recurrentes seules
 *   npm run history:analyze -- --min 5      une reponse compte comme recurrente a partir de 5 envois
 *   npm run history:analyze -- --limit 300  seulement les 300 conversations les plus recentes
 *
 * Ecrit data/history-report.md (a lire) et data/replies.proposed.json (a relire
 * dans les options de l'extension). Ne modifie ni la bibliotheque de reponses,
 * ni quoi que ce soit chez Whatnot.
 */

import * as configStore from '../server/config.js';
import { runAnalysis } from '../server/analysis-run.js';
import { historyLlm } from '../server/anthropic.js';

try {
  process.loadEnvFile?.('.env');
} catch {
  // Pas de .env.
}

function parseArgs(argv) {
  const args = { months: 6, min: 3, limit: 0, llm: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-llm') args.llm = false;
    else if (arg === '--months') args.months = Number(argv[++i]);
    else if (arg === '--min') args.min = Number(argv[++i]);
    else if (arg === '--limit') args.limit = Number(argv[++i]);
    else if (arg === '--help' || arg === '-h') args.help = true;
    else throw new Error(`Option inconnue : ${arg}`);
  }
  if (!Number.isInteger(args.months) || args.months < 1 || args.months > 24) {
    throw new Error('--months attend un nombre de mois entre 1 et 24 (3 à 6 recommandé)');
  }
  if (!Number.isInteger(args.min) || args.min < 2) throw new Error('--min attend un entier >= 2');
  if (!Number.isInteger(args.limit) || args.limit < 0) throw new Error('--limit attend un entier >= 0');
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage : npm run history:analyze -- [--months 6] [--min 3] [--limit N] [--no-llm]');
    return;
  }
  const config = await configStore.load();
  const { analysis, reportPath, pendingProposals } = await runAnalysis({
    dataDir: configStore.DATA_DIR,
    months: args.months,
    minCluster: args.min,
    limit: args.limit,
    llm: args.llm ? historyLlm(config) : null,
    onProgress: (message) => console.log(`  ${message}`),
  });

  const { counts } = analysis;
  console.log('');
  console.log(`${counts.threads} conversation(s), ${counts.exchanges} demande(s) client sur ${args.months} mois.`);
  if (analysis.classified) {
    console.log('Demandes les plus fréquentes :');
    for (const row of analysis.typology.slice(0, 8)) {
      console.log(`  ${String(row.count).padStart(4)}  ${Math.round(row.share * 100).toString().padStart(3)} %  ${row.label}`);
    }
  }
  console.log(`${analysis.recurringReplies.length} réponse(s) récurrente(s), ${pendingProposals} proposition(s) à relire.`);
  console.log(`Rapport : ${reportPath}`);
  if (pendingProposals) console.log('Propositions : options de l\'extension, rubrique « Historique et typologie ».');
}

main().catch((err) => {
  console.error(`Échec de l'analyse : ${err.message}`);
  process.exitCode = 1;
});
