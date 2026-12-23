/**
 * Le relais, lance pour de bon sur un dossier de donnees temporaire, avec un
 * faux API Whatnot local. Ce que ces essais verrouillent :
 *  - l'apercu de la liste dit qui a ecrit en dernier ;
 *  - une reponse preparee n'est jamais remplie avec une commande seulement citee ;
 *  - le prenom du client n'arrive pas dans le journal ;
 *  - « historique a jour » et « rapport transmis » ne se cochent qu'a bon escient.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { ROOT, startRelay, startWhatnotApi } from './ui/harness.js';

const FIXTURE = JSON.parse(readFileSync(path.join(ROOT, 'test/fixtures/consignes.json'), 'utf8'));

let api;
let relay;

before(async () => {
  api = await startWhatnotApi();
  relay = await startRelay({ env: api.env });
});

after(async () => {
  await relay?.stop();
  await api?.stop();
});

/** Fait connaitre une conversation au relais, comme le ferait une collecte. */
async function collect(name, text) {
  await relay.api('/v1/history', {
    threadId: `name:${name}`,
    customerName: name,
    listKey: `${name} 3 j`,
    rows: [{ kind: 'date', text: 'lun. 21 déc.' }, { kind: 'message', author: 'customer', text }],
  });
  const looked = await relay.api('/v1/followup/lookup', { rows: [{ name, key: '', age: '' }] });
  return looked.rows[0].ref;
}

test('liste des conversations : le relais dit qui a ecrit en dernier', async () => {
  const { rows } = await relay.api('/v1/followup/lookup', {
    rows: [
      { name: 'bruno_b', key: 'bruno_b | Moi : Bonjour Bruno, dimanche à 18h !', age: '5 h' },
      { name: 'alice_a', key: 'alice_a | Bonjour, il manque un article dans mon colis', age: '3 j' },
      { name: 'vieux_v', key: 'vieux_v | Merci beaucoup !', age: '1 mois' },
      { name: 'sans_apercu', key: 'sans_apercu', age: '2 j' },
    ],
  });
  assert.deepEqual(rows.map((row) => row.hint), ['shop', 'customer', 'closing', '']);
  // Aucun pseudo ne revient ni n'est ecrit : seulement une reference.
  assert.ok(rows.every((row) => /^[0-9a-f]{8}$/.test(row.ref)));
  assert.doesNotMatch(relay.dump(), /bruno_b|alice_a|vieux_v/);
});

test('dossier a reprendre : une commande seulement citee ne remplit pas la reponse', async () => {
  const ref = await collect('karim_k', 'Bonjour, colis jamais reçu');
  const imported = await relay.api('/v1/consignes', {
    content: {
      ...FIXTURE,
      clients_a_reprendre: [
        { conversation: ref, priorite: 1, dernier_message: '21/12', sujet: 'Colis non reçu', raison: 'Sans réponse', reponse: 'Bonjour, ton colis est {etat_suivi}. Je reviens vers toi.' },
      ],
      colis_bloques_novembre: [],
    },
  });
  assert.ok(!imported.error, JSON.stringify(imported).slice(0, 300));

  // Le client cite un numero de commande (peut-etre mal tape) : rien n'est rempli.
  const cited = await relay.api('/v1/consignes/case', { name: 'karim_k', key: 'karim_k 3 j', age: '3 j', text: 'Où est ma commande 1700000004 ?' });
  assert.match(cited.draft, /\[[^\]]+ \?\]/, `la reponse garde son trou : ${cited.draft}`);
  assert.doesNotMatch(cited.draft, /livr|Colissimo/i);
  assert.ok(cited.missingInformation.some((line) => /À compléter/.test(line)));
  assert.ok(cited.reasons.some((line) => /confirmez qu'elle est bien à ce client/.test(line)), cited.reasons.join(' | '));
  assert.deepEqual(cited.alerts, []);
  assert.equal(cited.order?.verified, false);

  // Une fois la commande rattachee par un salarie, la reponse est complete.
  const linked = await relay.api('/v1/link', { customerName: 'karim_k', reference: '1700000004' });
  assert.ok(linked.order, JSON.stringify(linked).slice(0, 200));
  const filled = await relay.api('/v1/consignes/case', { name: 'karim_k', key: 'karim_k 3 j', age: '3 j', text: 'Où est ma commande 1700000004 ?' });
  assert.doesNotMatch(filled.draft, /\[[^\]]+ \?\]/, filled.draft);
  assert.match(filled.draft, /Colissimo/);
  assert.equal(filled.order?.verified, true);
});

test('journal : le prenom du client est masque partout dans la reponse envoyee', async () => {
  const decision = await relay.api('/v1/triage', {
    threadId: 'conv-marie',
    thread: { customerName: 'marie_lecoq', messages: [{ author: 'customer', text: 'Bonjour, il manque un article dans mon colis' }] },
  });
  assert.ok(decision.decisionId, JSON.stringify(decision).slice(0, 200));
  await relay.api('/v1/outcome', {
    decisionId: decision.decisionId,
    status: 'sent',
    threadId: 'conv-marie',
    sentText: 'Bonjour Marie ! On regarde ça tout de suite.\nMerci Marie pour ta patience, à bientôt Marie.',
  });
  const sent = relay.journal().filter((entry) => entry.type === 'outcome').at(-1);
  assert.doesNotMatch(sent.sentText, /marie/i, sent.sentText);
  assert.match(sent.sentText, /On regarde ça tout de suite/);
  assert.doesNotMatch(relay.dump(), /marie_lecoq|Marie/);

  // Relais relance entre la proposition et l'envoi : l'extension rappelle le
  // pseudo, qui sert au masquage sans etre ecrit.
  await relay.api('/v1/outcome', {
    decisionId: 'decision-inconnue',
    status: 'sent',
    threadId: 'conv-marie',
    customerName: 'marie_lecoq',
    sentText: 'Merci Marie, bonne journée !',
  });
  assert.doesNotMatch(relay.journal().at(-1).sentText, /marie/i);
  assert.doesNotMatch(relay.dump(), /marie_lecoq|Marie/);
});

test('ma journee : historique a jour et rapport transmis, seulement quand c\'est vrai', async () => {
  let day = await relay.api('/v1/day');
  assert.equal(day.reportToday, false);
  const before = day.historyAt;

  // Afficher le rapport ne le rend pas « fait ».
  const report = await relay.api('/v1/report', { counts: { todo: 0, resume: 0 }, names: {} });
  assert.match(report.text, /SAV Whatnot/);
  day = await relay.api('/v1/day');
  assert.equal(day.reportToday, false);

  // Le copier (ou ouvrir l'e-mail), si.
  await relay.api('/v1/report/done', { via: 'copy' });
  day = await relay.api('/v1/day');
  assert.equal(day.reportToday, true);

  // Une collecte arretee en route ne suffit pas a dire l'historique a jour…
  await new Promise((resolve) => setTimeout(resolve, 15));
  await relay.api('/v1/history/done', { reason: 'stopped', read: 2 });
  day = await relay.api('/v1/day');
  assert.equal(day.historyAt, before);

  // …une collecte menee a son terme, si, meme sans rien de nouveau a lire.
  await relay.api('/v1/history/done', { reason: 'end_of_list', read: 0, alreadyKnown: 40, unread: 3 });
  day = await relay.api('/v1/day');
  assert.ok(day.historyAt > before, `${day.historyAt} > ${before}`);
  assert.equal(day.historyToday, true);
  const run = relay.journal().filter((entry) => entry.type === 'history_run').at(-1);
  assert.deepEqual({ reason: run.reason, read: run.read, alreadyKnown: run.alreadyKnown, unread: run.unread }, { reason: 'end_of_list', read: 0, alreadyKnown: 40, unread: 3 });
});
