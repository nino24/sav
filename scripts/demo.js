#!/usr/bin/env node
/**
 * Test du moteur de decision en ligne de commande, sans navigateur.
 *
 * C'est l'outil a utiliser pour calibrer les seuils : collez de vrais messages
 * clients, regardez ce que la politique en fait, ajustez `data/config.json`,
 * recommencez. Aucun message n'est envoye a personne.
 *
 * Usage :
 *   node scripts/demo.js "Bonjour, ou est ma commande ?"
 *   node scripts/demo.js --name marie_lecoq "Je veux un remboursement"
 *   node scripts/demo.js --file scripts/scenarios.json
 */

import { readFile } from 'node:fs/promises';
import * as configStore from '../server/config.js';
import * as orders from '../server/orders.js';
import { classify } from '../server/anthropic.js';
import { WhatnotClient } from '../server/whatnot.js';
import { Catalog } from '../server/catalog.js';
import { Links } from '../server/links.js';
import { resolveOrder } from '../server/resolve.js';
import { ReplyStore } from '../server/replies.js';
import { decide } from '../core/policy.js';

try {
  process.loadEnvFile?.('.env');
} catch {
  /* pas de .env */
}

const ACTION_DISPLAY = {
  auto_send: '[42m[30m ENVOI AUTO [0m',
  draft: '[43m[30m A VALIDER  [0m',
  escalate: '[41m[37m ESCALADE   [0m',
};

function parseArgs(argv) {
  const out = { name: 'client_test', messages: [], file: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--name') out.name = argv[++i];
    else if (argv[i] === '--file') out.file = argv[++i];
    else out.messages.push(argv[i]);
  }
  return out;
}

let catalog;
let links;
let replyStore;

async function runScenario({ label, customerName, messages, order: providedOrder }, config) {
  const thread = {
    customerName,
    messages,
    lastCustomerMessage: [...messages].reverse().find((m) => m.author === 'customer')?.text || '',
    unansweredCustomerMessages: 1,
    autoRepliesSent: 0,
    humanRepliedAfterLastAuto: false,
    escalated: false,
  };

  // Meme rapprochement que le relais : API Whatnot, liens, export CSV.
  const resolution = providedOrder
    ? { order: providedOrder, candidates: [] }
    : await resolveOrder({
        customerName,
        text: messages.filter((m) => m.author === 'customer').map((m) => m.text).join('\n'),
        catalog,
        links,
        csvLookupAll: orders.lookupAll,
      });
  const order = resolution.order;
  const { classification, usage, model } = await classify({ thread, order, config });
  const decision = decide({
    classification,
    thread,
    order,
    counters: { autoSentThisHour: 0 },
    config: { ...config, replies: replyStore.library() },
    nowMs: Date.now(),
  });

  console.log('\n' + '─'.repeat(78));
  if (label) console.log(`Scenario : ${label}`);
  console.log(`Client   : ${customerName}`);
  console.log(`Message  : ${truncate(thread.lastCustomerMessage, 300)}`);
  console.log('─'.repeat(78));
  console.log(
    `${ACTION_DISPLAY[decision.action]}  ${decision.intentLabel}` +
      `   confiance ${Math.round(classification.confidence * 100)} %` +
      `   sentiment ${classification.sentiment}   urgence ${classification.urgency}`,
  );
  console.log(`Resume   : ${classification.summary}`);
  if (order.reference) {
    const certainty = order.verified === false ? ', appartenance NON verifiee' : '';
    console.log(
      `Commande : ${order.reference} (${order.matchedBy || 'fournie'}${certainty}) — ` +
        `${order.fulfillment || order.status || 'statut inconnu'}` +
        (order.trackingNumber ? ` — ${order.carrier} ${order.trackingNumber}` : ''),
    );
  } else {
    console.log('Commande : aucune rattachee a ce client');
    for (const c of resolution.candidates || []) {
      console.log(`           proposition #${c.reference} — ${c.items} (ressemblance ${c.score})`);
    }
  }
  if (decision.reroutedFrom) {
    console.log(`Reroutage: ${decision.reroutedFrom} -> ${decision.intent} (colis pas encore parti)`);
  }

  if (decision.reasons.length) {
    console.log('\nGarde-fous declenches :');
    decision.reasons.forEach((r, i) => console.log(`  ${i + 1}. ${r}`));
  }
  if (decision.missingInformation.length) {
    console.log('\nInformations manquantes :');
    decision.missingInformation.forEach((r) => console.log(`  - ${r}`));
  }

  const text = decision.reply?.text || decision.draft;
  if (text) {
    const origin = decision.reply
      ? `Réponse enregistrée « ${decision.reply.id} », envoyable seule`
      : decision.draftSource === 'library'
        ? `Brouillon tiré de la réponse enregistrée « ${decision.replyId} »`
        : 'Brouillon rédigé par le modèle (à relire)';
    console.log(`\n${origin} :`);
    console.log(indent(text));
  }
  console.log(
    `\n[${model} — ${usage.inputTokens} tokens entree, ${usage.outputTokens} sortie, ` +
      `${usage.cacheReadTokens} lus en cache]`,
  );

  return decision;
}

function indent(text) {
  return text
    .split('\n')
    .map((l) => `    ${l}`)
    .join('\n');
}

function truncate(s, n) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = await configStore.load();

  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error(
      'ANTHROPIC_API_KEY absent. Definissez-le dans .env ou dans l\'environnement, ou connectez-vous avec `ant auth login`.',
    );
    process.exit(1);
  }

  // Catalogue Whatnot : synchronise une fois si un jeton est present.
  catalog = new Catalog({
    client: new WhatnotClient(configStore.whatnotEnv()),
    dataDir: configStore.DATA_DIR,
    timeZone: config.timeZone,
    window: config.whatnotSyncWindow,
    requestBudget: config.whatnotRequestBudget,
  });
  links = new Links({ dataDir: configStore.DATA_DIR });
  replyStore = new ReplyStore({ dataDir: configStore.DATA_DIR });
  await catalog.load();
  await links.load();
  await replyStore.load();
  if (catalog.configured) {
    process.stdout.write('Synchronisation du catalogue Whatnot… ');
    const report = await catalog.sync();
    console.log(report.error ? `echec (${report.error})` : `${catalog.orders.size} commande(s)`);
  }

  let scenarios;
  if (args.file) {
    scenarios = JSON.parse(await readFile(args.file, 'utf8'));
  } else if (args.messages.length) {
    scenarios = [
      {
        customerName: args.name,
        messages: args.messages.map((text) => ({ author: 'customer', text })),
      },
    ];
  } else {
    console.error('Usage : node scripts/demo.js "message du client"  |  --file scenarios.json');
    process.exit(1);
  }

  const tally = { auto_send: 0, draft: 0, escalate: 0 };
  for (const scenario of scenarios) {
    try {
      const decision = await runScenario(scenario, config);
      tally[decision.action] += 1;
    } catch (err) {
      console.error(`\n[erreur] ${scenario.label || scenario.customerName} : ${err.message}`);
    }
  }

  if (scenarios.length > 1) {
    const total = Object.values(tally).reduce((a, b) => a + b, 0);
    console.log('\n' + '═'.repeat(78));
    console.log(
      `Total ${total} — envoi auto ${tally.auto_send}, a valider ${tally.draft}, escalade ${tally.escalate}` +
        (total ? `  (taux d'automatisation ${Math.round((tally.auto_send / total) * 100)} %)` : ''),
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
