import { test } from 'node:test';
import assert from 'node:assert/strict';

import { threadStatus, followUp, isClosing, asksSomething } from '../core/followup.js';
import { conversationsCsv, repliesCsv, toCsv, shortId } from '../server/export.js';
import { HistoryStore } from '../server/history.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 21, 10);
const at = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const customer = (text, daysAgo) => ({ author: 'customer', text, at: daysAgo === undefined ? null : at(daysAgo) });
const shop = (text, daysAgo) => ({ author: 'shop', text, at: daysAgo === undefined ? null : at(daysAgo) });

test('cloture : politesse seule, jamais une question ni une relance', () => {
  for (const text of ['Merci !', 'Ok super merci', 'Merci beaucoup, bonne journée', 'D\'accord', '👍', 'Bien reçu merci']) {
    assert.equal(isClosing(text), true, text);
  }
  for (const text of ['Toujours rien…', 'Merci mais il manque encore un article', 'ok merci et le remboursement ?', 'Voilà la photo', '[photo]']) {
    assert.equal(isClosing(text), false, text);
  }
});

test('demande de la boutique : question, bordereau, photo', () => {
  assert.equal(asksSomething('Pouvez-vous nous envoyer le bordereau d\'envoi'), true);
  assert.equal(asksSomething('Merci de nous transmettre une photo des produits.'), true);
  assert.equal(asksSomething('Votre colis est parti, bonne réception !'), false);
});

test('le client a ecrit en dernier : en attente de la boutique, avec son anciennete', () => {
  assert.deepEqual(
    threadStatus([customer('Où est mon colis ?', 0)], NOW),
    { status: 'awaiting_shop', level: 'recent', ageDays: 0, since: at(0) },
  );
  assert.equal(threadStatus([customer('Où est mon colis ?', 3)], NOW).level, 'late');
  const cold = threadStatus([customer('Bonjour', 30), shop('Bonjour, votre colis est parti.', 30), customer('Toujours rien', 12)], NOW);
  assert.equal(cold.status, 'awaiting_shop');
  assert.equal(cold.level, 'cold');
  assert.equal(cold.ageDays, 12);
});

test('l\'attente court depuis le premier message de la derniere salve', () => {
  const state = threadStatus([shop('Votre colis est parti.', 20), customer('Bonjour ?', 9), customer('Vous êtes là ?', 2)], NOW);
  assert.equal(state.ageDays, 9);
  assert.equal(state.level, 'cold');
});

test('un simple merci apres une reponse clot le dossier', () => {
  assert.equal(threadStatus([customer('Où est mon colis ?', 5), shop('Il est parti hier.', 5), customer('Merci !', 4)], NOW).status, 'closed');
  // Sans reponse avant lui, un message de politesse reste une prise de contact.
  assert.equal(threadStatus([customer('Bonjour', 4)], NOW).status, 'awaiting_shop');
});

test('la boutique a demande une piece : en attente du client', () => {
  const state = threadStatus(
    [customer('Il manque un article', 15), shop('Pouvez-vous nous envoyer le bordereau et une photo ?', 14)],
    NOW,
  );
  assert.equal(state.status, 'awaiting_customer');
  assert.equal(state.level, 'cold');
  assert.equal(threadStatus([customer('Où est mon colis ?', 3), shop('Il arrive demain.', 3)], NOW).status, 'closed');
});

test('sans date : l\'etat reste connu, pas l\'anciennete', () => {
  const state = threadStatus([customer('Où est mon colis ?')], NOW);
  assert.equal(state.status, 'awaiting_shop');
  assert.equal(state.level, 'unknown');
  assert.equal(state.ageDays, null);
});

test('tableau de suivi : decompte, tri, dossiers trop anciens ecartes', () => {
  const threads = [
    { threadKey: 'aaaaaaaa1111', messages: [customer('Où est mon colis ?', 0)] },
    { threadKey: 'bbbbbbbb2222', messages: [customer('Colis abîmé', 20), shop('Désolé !', 20), customer('Alors ?', 15)] },
    { threadKey: 'cccccccc3333', messages: [customer('Manque un article', 5), shop('Pouvez-vous envoyer une photo ?', 4)] },
    { threadKey: 'dddddddd4444', messages: [customer('Question', 3), shop('Réponse.', 3), customer('Merci', 3)] },
    { threadKey: 'eeeeeeee5555', messages: [customer('Vieille demande', 400)] },
  ];
  const report = followUp(threads, NOW);
  assert.deepEqual(report.counts.awaiting_shop, { recent: 1, late: 0, cold: 1, unknown: 0 });
  assert.deepEqual(report.counts.awaiting_customer, { recent: 0, late: 1, cold: 0, unknown: 0 });
  assert.equal(report.counts.closed, 1);
  assert.equal(report.counts.tooOld, 1);
  assert.deepEqual(report.cases.map((c) => c.id), ['bbbbbbbb', 'aaaaaaaa', 'cccccccc']);
  assert.equal(report.cases[0].lastCustomer, 'Alors ?');
  assert.equal(report.cases[0].shopReplies, 1);
});

// ------------------------------------------------------------------- CSV

test('CSV : guillemets, sauts de ligne, formules neutralisees, BOM', () => {
  const csv = toCsv(['a', 'b'], [['dit "oui"', 'ligne 1\nligne 2'], ['=SOMME(A1)', '-12'], [null, 0]]);
  assert.ok(csv.startsWith('\uFEFF"a";"b"\r\n'));
  assert.ok(csv.includes('"dit ""oui""";"ligne 1\nligne 2"'));
  assert.ok(csv.includes('"\'=SOMME(A1)";"\'-12"'));
  assert.ok(csv.includes('"";"0"'));
});

test('export des conversations : une ligne par message, statut et reference', () => {
  const csv = conversationsCsv(
    [
      { threadKey: 'aaaaaaaa1111', harvestedAt: at(0), messages: [customer('Où est mon colis ?', 9), shop('Il est parti.', 9), customer('Toujours rien', 8)] },
      { threadKey: 'bbbbbbbb2222', harvestedAt: at(0), messages: [customer('Bonjour', 1), shop('Bonjour, que puis-je pour vous ?', 1)] },
    ],
    NOW,
  );
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 1 + 5);
  assert.ok(csv.startsWith('\uFEFF'), 'BOM pour Excel');
  assert.equal(lines[0], '"conversation";"n";"date";"auteur";"texte";"statut_conversation";"anciennete";"jours_attente";"collecte_le"');
  // La conversation la plus recente d'abord.
  assert.ok(lines[1].startsWith('"bbbbbbbb";"1";'));
  assert.ok(lines[2].includes('"boutique"') && lines[2].includes('"en attente du client"'));
  assert.ok(lines[5].includes('"client";"Toujours rien";"en attente de la boutique";"plus de 7 jours";"8"'));
});

test('export du journal : decision rapprochee de son issue, textes nettoyes', () => {
  const entries = [
    { type: 'decision', decisionId: 'd1', at: '2026-12-20T09:15:00.000Z', threadId: 'aaaaaaaa1111bbbb', intent: 'order_tracking', action: 'draft', blockedBy: ['unverified_order_match'], lastCustomerMessage: 'Bonjour, mon mail est marie@example.com, où est mon colis ?', replyText: 'Bonjour [PRENOM],\nVotre colis est parti.' },
    { type: 'outcome', decisionId: 'd1', at: '2026-12-20T09:16:00.000Z', status: 'sent_edited', replyId: 'tracking_shipped', sentText: 'Bonjour Marie,\nVotre colis est parti hier.' },
    { type: 'decision', decisionId: 'd2', at: '2026-12-20T10:00:00.000Z', threadId: 'cccccccc2222dddd', intent: 'missing_item', action: 'escalate' },
    { type: 'config_change', at: '2026-12-20T11:00:00.000Z' },
  ];
  const csv = repliesCsv(entries);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[1].includes('"2026-12-20 09:15";"aaaaaaaa";"order_tracking"'));
  assert.ok(lines[1].includes('"brouillon";"envoyée après modification";"tracking_shipped";"unverified_order_match"'));
  assert.ok(!csv.includes('marie@example.com'), 'e-mail masque');
  assert.ok(!csv.includes('Bonjour Marie'), 'prenom masque');
  assert.ok(csv.includes('Bonjour [PRENOM],'));
  assert.ok(lines[2].includes('"transmis à un humain";"sans suite enregistrée"'));
  assert.equal(shortId('aaaaaaaa1111bbbb'), 'aaaaaaaa');
});

// ------------------------------------------------- suivi en direct (panneau)

test('etat d\'une ligne de la liste : retrouve par le nom, sans rien ecrire', async () => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'sav-follow-'));
  try {
    const store = new HistoryStore({ dataDir, now: () => NOW });
    await store.save({
      threadId: 'name:lea_2',
      customerName: 'lea_2',
      listKey: 'lea_2 | Toujours rien',
      listAge: '9 j',
      rows: [
        { kind: 'date', text: '1 déc. 10:00' },
        { kind: 'message', author: 'customer', text: 'Où est mon colis ?' },
        { kind: 'message', author: 'shop', text: 'Il est parti hier.' },
        // Les dates sont gardees au jour pres (midi) : le 11 a midi, vu le 21 a 10 h, fait 9 jours pleins.
        { kind: 'date', text: '11 déc. 09:00' },
        { kind: 'message', author: 'customer', text: 'Toujours rien' },
      ],
    });
    const before = await readFile(path.join(dataDir, 'history.jsonl'), 'utf8');

    const [same, changed, unknown] = store.followLookup(
      [
        { name: 'Lea_2', key: 'lea_2 | Toujours rien', age: '9 j' },
        // Un nouveau message est arrive depuis la collecte : l'etat n'est plus sur.
        { name: 'lea_2', key: 'lea_2 | Vous êtes là ?', age: '5 m' },
        { name: 'karim_1', key: 'karim_1 | Bonjour', age: '2 h' },
      ],
      NOW,
    );
    assert.deepEqual(same, { known: true, unchanged: true, status: 'awaiting_shop', level: 'cold', ageDays: 9, listDays: 9 });
    assert.equal(changed.known, true);
    assert.equal(changed.unchanged, false);
    assert.equal(changed.listDays, 0);
    assert.deepEqual(unknown, { known: false, unchanged: false, status: null, level: null, ageDays: null, listDays: 0 });

    assert.equal(await readFile(path.join(dataDir, 'history.jsonl'), 'utf8'), before, 'la consultation n\'ecrit rien');
    assert.ok(!before.includes('lea_2'));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
