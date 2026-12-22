import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  parseAge,
  dateShape,
  parseDateHint,
  datedMessages,
  cleanMessageText,
  scrubMessage,
  pairExchanges,
  normalizeReply,
  similarity,
  clusterReplies,
  windowStart,
  summarize,
} from '../core/history.js';
import { redact } from '../core/redact.js';
import { DEFAULT_REPLIES } from '../core/replies.js';
import { HistoryStore } from '../server/history.js';
import { analyzeHistory, renderReport } from '../server/analyze.js';
import { ProposalStore, proposalKey } from '../server/proposals.js';
import { runAnalysis, lastAnalysis } from '../server/analysis-run.js';
import { stableListKey } from '../core/history.js';

// Lundi 21 decembre 2026, 10 h UTC.
const NOW = Date.UTC(2026, 11, 21, 10);
const day = (ms) => (ms === null ? null : new Date(ms).toISOString().slice(0, 10));

// ------------------------------------------------------------------ dates

test('dates : attribut ISO', () => {
  assert.equal(day(parseDateHint('2026-10-03T14:22:00Z', NOW)), '2026-10-03');
});

test('dates : relatives', () => {
  assert.equal(day(parseDateHint("Aujourd'hui", NOW)), '2026-12-21');
  assert.equal(day(parseDateHint('Aujourd’hui', NOW)), '2026-12-21');
  assert.equal(day(parseDateHint('Hier', NOW)), '2026-12-20');
  assert.equal(day(parseDateHint('Yesterday', NOW)), '2026-12-20');
  assert.equal(day(parseDateHint('Hier à 14:32', NOW)), '2026-12-20');
  assert.equal(day(parseDateHint('il y a 3 jours', NOW)), '2026-12-18');
  assert.equal(day(parseDateHint('5 days ago', NOW)), '2026-12-16');
});

test('dates : jour de la semaine = le plus recent passe', () => {
  assert.equal(day(parseDateHint('vendredi', NOW)), '2026-12-18');
  // Un lundi lu un lundi designe le lundi precedent, pas aujourd'hui.
  assert.equal(day(parseDateHint('Lundi', NOW)), '2026-12-14');
});

test('dates : jour et mois, en francais et en anglais', () => {
  assert.equal(day(parseDateHint('12 oct. 2026', NOW)), '2026-10-12');
  assert.equal(day(parseDateHint('lundi 12 octobre', NOW)), '2026-10-12');
  assert.equal(day(parseDateHint('1er août', NOW)), '2026-08-01');
  assert.equal(day(parseDateHint('Oct 3, 2026', NOW)), '2026-10-03');
  assert.equal(day(parseDateHint('12/10/2026', NOW)), '2026-10-12');
  assert.equal(day(parseDateHint('12/10/26', NOW)), '2026-10-12');
});

test('dates : sans annee, jamais dans le futur', () => {
  // Le 28 decembre n'est pas encore passe : c'est celui de l'an dernier.
  assert.equal(day(parseDateHint('28 déc.', NOW)), '2025-12-28');
  assert.equal(day(parseDateHint('15 déc.', NOW)), '2026-12-15');
  assert.equal(day(parseDateHint('28/12', NOW)), '2025-12-28');
});

test('dates : ce qui n\'en est pas', () => {
  assert.equal(parseDateHint('14:32', NOW), null);
  assert.equal(parseDateHint('Bonjour', NOW), null);
  assert.equal(parseDateHint('', NOW), null);
  assert.equal(parseDateHint(undefined, NOW), null);
  assert.equal(parseDateHint('12 colis', NOW), null);
  assert.equal(parseDateHint('40/13/2026', NOW), null);
});

test('messages : les separateurs datent les bulles qui suivent et disparaissent', () => {
  const messages = datedMessages(
    [
      { author: 'customer', text: 'Bonjour, où est mon colis ?' },
      { author: 'other', text: '12 oct. 2026' },
      { author: 'customer', text: 'Toujours rien…\n14:32' },
      { author: 'shop', text: 'Bonjour, il est parti ce matin.\nVu' },
      { author: 'other', text: 'Hier' },
      { author: 'customer', text: 'Merci' },
    ],
    NOW,
  );
  assert.equal(messages.length, 4);
  // Avant tout separateur : au plus tard le jour du message qui suit.
  assert.equal(messages[0].at.slice(0, 10), '2026-10-12');
  assert.equal(messages[0].approx, true);
  assert.equal(messages[1].approx, undefined);
  assert.equal(messages[1].at.slice(0, 10), '2026-10-12');
  assert.equal(messages[1].text, 'Toujours rien…');
  assert.equal(messages[2].author, 'shop');
  assert.equal(messages[2].text, 'Bonjour, il est parti ce matin.');
  assert.equal(messages[3].at.slice(0, 10), '2026-12-20');
});

test('messages : l\'indice propre a une bulle l\'emporte sur le separateur', () => {
  const messages = datedMessages(
    [
      { author: 'other', text: '12 oct. 2026' },
      { author: 'customer', text: 'Bonjour', dateHint: '2026-11-02T09:00:00Z' },
    ],
    NOW,
  );
  assert.equal(messages[0].at, '2026-11-02T09:00:00.000Z');
});

test('messages : nettoyage des mentions d\'etat', () => {
  assert.equal(cleanMessageText('Bonjour\n\n  14h05 \nEnvoyé'), 'Bonjour');
  assert.equal(cleanMessageText('  \n '), '');
});

// --------------------------------------------------------- anonymisation

test('anonymisation : prenom apres la salutation, pseudo, coordonnees', () => {
  const scrub = (text, name) => scrubMessage(text, name, (t) => redact(t).text);
  assert.equal(scrub('Bonjour Marie,\nVotre colis est parti.', ''), 'Bonjour [PRENOM],\nVotre colis est parti.');
  assert.equal(scrub('Bonjour votre colis est parti', ''), 'Bonjour votre colis est parti');
  assert.equal(scrub('Bonjour, il manque un mug', ''), 'Bonjour, il manque un mug');

  const out = scrub('salut c est marie_lecoq, écrivez-moi à marie.lecoq@example.com ou au 06 12 34 56 78', '@marie_lecoq');
  assert.ok(!/marie/i.test(out), out);
  assert.ok(!/lecoq/i.test(out), out);
  assert.ok(!out.includes('@example.com'));
  assert.ok(!out.includes('06 12 34 56 78'));
  assert.ok(out.includes('[CLIENT]'));
});

test('anonymisation : un pseudo court ou numerique ne mutile pas le texte', () => {
  assert.equal(scrubMessage('Le colis 2024 est la', 'jo_2024'), 'Le colis 2024 est la');
  // « max » est retire en mot entier, pas au milieu de « maximum ».
  assert.equal(scrubMessage('maximum 3 articles, signé max_99 (max)', 'max_99'), 'maximum 3 articles, signé [CLIENT] ([CLIENT])');
  // Les mots courants d'un pseudo ne sont pas pris pour un nom.
  assert.equal(scrubMessage('Les cartes du lot sont abîmées', 'les_cartes_de_lea'), 'Les cartes du lot sont abîmées');
});

test('anonymisation : accents, adresse, nom annonce, signature', () => {
  const scrub = (text, name, author = 'customer') => scrubMessage(text, name, (t) => redact(t).text, { author });
  // Pseudo sans accent dans la page, avec accent dans le message.
  assert.equal(scrub('c est léa_2, mon mail léa.2@example.com', 'lea_2'), 'c est [CLIENT], mon mail [EMAIL_MASQUE]');
  assert.equal(scrub('Élodie ici', 'ELODIE.B'), '[CLIENT] ici');
  assert.equal(
    scrub("je m'appelle Karim Benali, livraison au 12 bis rue des Lilas, 69003 Lyon svp", 'kb_69'),
    "je m'appelle [NOM], livraison au [ADRESSE_MASQUEE], [VILLE_MASQUEE] svp",
  );
  assert.equal(scrub('Bonjour,\nil manque un mug.\nCordialement, Marie Dupont', ''), 'Bonjour,\nil manque un mug.\nCordialement, [SIGNATURE]');
  assert.equal(scrub('Bonjour\nil manque un mug\nMarie Dupont', ''), 'Bonjour\nil manque un mug\n[SIGNATURE]');
  // Ce qui n'est pas un nom reste.
  assert.equal(scrub('Bonjour\nil manque un mug\nMerci Beaucoup', ''), 'Bonjour\nil manque un mug\nMerci Beaucoup');
  assert.equal(scrub('colis 12345 Toujours pas reçu', ''), 'colis 12345 Toujours pas reçu');
  assert.equal(scrub('Merci', ''), 'Merci');
  // La signature de la boutique n'est pas une donnee client.
  assert.equal(scrub('Bonjour Marie,\nVotre colis est parti.\nNino', '', 'shop'), 'Bonjour [PRENOM],\nVotre colis est parti.\nNino');
});

// ------------------------------------------------------------ appariement

test('echanges : demande -> reponse, messages consecutifs fusionnes', () => {
  const exchanges = pairExchanges([
    { author: 'shop', text: 'Merci pour votre achat !', at: null },
    { author: 'customer', text: 'Bonjour', at: '2026-10-01T12:00:00.000Z' },
    { author: 'customer', text: 'il manque un article', at: '2026-10-01T12:00:00.000Z' },
    { author: 'shop', text: 'Bonjour,', at: '2026-10-02T12:00:00.000Z' },
    { author: 'shop', text: 'pouvez-vous envoyer une photo ?', at: '2026-10-02T12:00:00.000Z' },
    { author: 'customer', text: 'voilà', at: '2026-10-03T12:00:00.000Z' },
  ]);
  assert.equal(exchanges.length, 2);
  assert.equal(exchanges[0].customer, 'Bonjour\nil manque un article');
  assert.equal(exchanges[0].reply, 'Bonjour,\npouvez-vous envoyer une photo ?');
  assert.equal(exchanges[0].at, '2026-10-02T12:00:00.000Z');
  assert.equal(exchanges[1].customer, 'voilà');
  assert.equal(exchanges[1].reply, '', 'demande sans reponse conservee');
});

// ----------------------------------------------------------- regroupement

test('regroupement : prenom, numeros et liens ne comptent pas', () => {
  const a = normalizeReply('Bonjour Marie,\nVotre colis 8J00000000017 est parti : https://suivi.example/8J00000000017');
  const b = normalizeReply('Bonjour Karim,\nVotre colis 6A11111111111 est parti : https://suivi.example/6A11111111111');
  assert.equal(a, b);
  assert.notEqual(normalizeReply('Bonjour votre colis est parti'), normalizeReply('Bonjour Marie, colis est parti'));
});

test('regroupement : variantes proches reunies, textes differents separes', () => {
  const missing = (name) =>
    `Bonjour ${name},\nPouvez-vous nous envoyer une photo du bordereau d'envoi présent dans le colis ainsi qu'une photo des produits reçus ? Merci`;
  const items = [
    { text: missing('Marie') },
    { text: missing('Karim') },
    { text: `${missing('Lea')} d'avance.` },
    { text: 'Bonjour, votre colis est parti ce matin, vous recevrez le suivi par e-mail.' },
    { text: 'Merci !' },
    { text: 'Merci !' },
    { text: 'Merci beaucoup' },
  ];
  const clusters = clusterReplies(items);
  assert.equal(clusters[0].size, 3);
  assert.equal(clusters[1].size, 2);
  assert.equal(clusters.length, 4, 'les textes courts ne se rapprochent que s\'ils sont identiques');
  assert.ok(similarity('a b c d', 'a b c d') === 1);
  assert.ok(similarity('a b c d', 'w x y z') === 0);
});

test('fenetre : N mois avant maintenant', () => {
  assert.equal(day(windowStart(6, NOW)), '2026-06-21');
  assert.equal(day(windowStart(3, NOW)), '2026-09-21');
});

// ------------------------------------------------------------- stockage

async function tempDir() {
  return mkdtemp(path.join(tmpdir(), 'sav-history-'));
}

const ROWS = [
  { author: 'other', text: '3 nov. 2026' },
  { author: 'customer', text: 'Bonjour c est marie_lecoq, il manque un mug. Mon mail : marie.lecoq@example.com' },
  { author: 'shop', text: 'Bonjour Marie,\nPouvez-vous nous envoyer une photo du bordereau ?' },
];

test('stockage : aucune donnee acheteur sur le disque', async () => {
  const dataDir = await tempDir();
  try {
    const store = new HistoryStore({ dataDir, now: () => NOW });
    const result = await store.save({
      threadId: 'conv-marie_lecoq',
      customerName: 'marie_lecoq',
      listKey: 'marie_lecoq|Pouvez-vous nous envoyer|3 nov.',
      rows: ROWS,
    });
    assert.equal(result.saved, true);
    assert.equal(result.messages, 2);
    assert.equal(result.lastAt.slice(0, 10), '2026-11-03');

    const disk = await readFile(path.join(dataDir, 'history.jsonl'), 'utf8');
    assert.ok(!/marie/i.test(disk), 'ni prenom ni pseudo');
    assert.ok(!/lecoq/i.test(disk));
    assert.ok(!disk.includes('example.com'));
    assert.ok(!disk.includes('conv-'), 'identifiant de conversation remplace par une empreinte');
    const record = JSON.parse(disk.trim());
    assert.deepEqual(Object.keys(record).sort(), ['harvestedAt', 'listKey', 'messages', 'threadKey']);
    assert.match(record.threadKey, /^[0-9a-f]{24}$/);
    assert.ok(record.messages[1].text.startsWith('Bonjour [PRENOM],'));
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('stockage : reprise — conversation connue, version la plus complete gardee', async () => {
  const dataDir = await tempDir();
  try {
    const store = new HistoryStore({ dataDir, now: () => NOW });
    await store.save({ threadId: 't1', customerName: 'x', listKey: 'ligne A', rows: ROWS });
    assert.deepEqual(store.known(['ligne A', 'ligne B', '']), [true, false, false]);
    // L'age affiche dans la liste change d'un jour a l'autre : il ne compte pas.
    await store.save({ threadId: 't9', customerName: 'x', listKey: 'pseudo Merci ! · 2 j', rows: ROWS });
    assert.deepEqual(store.known(['pseudo Merci ! · 3 j', 'pseudo Merci ! · Hier', 'pseudo Autre message · 2 j']), [true, true, false]);
    // La date du dernier message accompagne les conversations connues.
    const looked = store.lookup(['ligne A', 'ligne B']);
    assert.equal(looked.lastAt[0].slice(0, 10), '2026-11-03');
    assert.equal(looked.lastAt[1], null);

    // Relecture partielle (moins de messages) : ignoree.
    const partial = await store.save({ threadId: 't1', customerName: 'x', listKey: 'ligne A', rows: ROWS.slice(0, 2) });
    assert.equal(partial.saved, false);
    // Nouveau message : la ligne de la liste change, la conversation est relue.
    const more = await store.save({
      threadId: 't1',
      customerName: 'x',
      listKey: 'ligne A2',
      rows: [...ROWS, { author: 'customer', text: 'Voici la photo' }],
    });
    assert.equal(more.saved, true);
    assert.deepEqual(store.known(['ligne A', 'ligne A2']), [false, true]);

    const reloaded = new HistoryStore({ dataDir, now: () => NOW });
    await reloaded.load();
    assert.equal(reloaded.all().length, 2);
    assert.equal(Math.max(...reloaded.all().map((t) => t.messages.length)), 3);
    assert.equal(reloaded.status().threads, 2);
    assert.equal(reloaded.status().fromShop, 2);

    await assert.rejects(() => store.save({ rows: ROWS }), /threadId requis/);
    const empty = await store.save({ threadId: 't2', rows: [{ author: 'other', text: 'Hier' }] });
    assert.equal(empty.saved, false);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

// -------------------------------------------------------------- analyse

const MISSING_REPLY = (name) =>
  `Bonjour ${name},\nNous sommes désolés pour ce désagrément. Pouvez-vous nous envoyer une photo du bordereau d'envoi présent dans le colis ainsi qu'une photo des produits reçus ?\nL'équipe`;
const SHIPPED_REPLY = (name, code) =>
  `Bonjour ${name},\nVotre colis est parti, voici le numéro de suivi : ${code}. Bonne réception !\nL'équipe`;

function corpus() {
  const at = (d) => new Date(Date.UTC(2026, 10, d, 12)).toISOString();
  const thread = (key, pairs) => ({
    threadKey: key,
    messages: pairs.flatMap(([customer, reply, d]) => [
      { author: 'customer', text: customer, at: at(d) },
      ...(reply ? [{ author: 'shop', text: reply, at: at(d) }] : []),
    ]),
  });
  return [
    thread('a', [['il manque un mug dans mon colis', MISSING_REPLY('[PRENOM]'), 2]]),
    thread('b', [['Il me manque 2 cartes', MISSING_REPLY('[PRENOM]'), 3]]),
    thread('c', [['bonjour il manque un article', MISSING_REPLY('[PRENOM]'), 4]]),
    thread('d', [['il manque un produit !', MISSING_REPLY('[PRENOM]'), 5]]),
    thread('e', [['où est mon colis ?', SHIPPED_REPLY('[PRENOM]', '8J00000000017'), 6]]),
    thread('f', [['ou est mon colis', SHIPPED_REPLY('[PRENOM]', '6A11111111111'), 7]]),
    thread('g', [['colis toujours pas reçu', SHIPPED_REPLY('[PRENOM]', '6A22222222222'), 8]]),
    thread('h', [['vous faites des cartes cadeaux ?', 'Pas pour le moment, désolé !', 9]]),
    thread('i', [['Vous vendez des cartes cadeau ?', 'Non pas encore', 10]]),
    thread('j', [['une carte cadeau c est possible ?', '', 11]]),
    // Hors fenetre.
    { threadKey: 'old', messages: [
      { author: 'customer', text: 'vieille demande', at: '2025-01-05T12:00:00.000Z' },
      { author: 'shop', text: 'vieille réponse', at: '2025-01-05T12:00:00.000Z' },
    ] },
    // Sans date : gardee, comptee a part.
    { threadKey: 'nodate', messages: [{ author: 'customer', text: 'merci beaucoup', at: null }] },
  ];
}

function stubLlm() {
  const calls = { classify: [], templatize: [] };
  return {
    calls,
    async classify(texts) {
      calls.classify.push(texts);
      return texts.map((text) => {
        const t = text.toLowerCase();
        if (t.includes('manque')) return { intent: 'missing_item', suggestedType: '' };
        if (t.includes('colis')) return { intent: 'order_status', suggestedType: '' };
        if (t.includes('cadeau')) return { intent: 'other', suggestedType: 'Carte cadeau' };
        if (t.includes('merci')) return { intent: 'greeting_thanks', suggestedType: '' };
        return { intent: 'intention_inventee', suggestedType: '' };
      });
    },
    async templatize({ examples, intent }) {
      calls.templatize.push({ examples, intent });
      if (intent === 'order_status') {
        return {
          title: 'Colis parti, avec suivi',
          body: '{{greeting}}\nVotre colis est parti, voici le numéro de suivi : {{trackingNumber}}. Bonne réception !\n{{sellerName}}',
        };
      }
      return {
        title: 'Produit manquant',
        body: "{{greeting}}\nNous sommes désolés pour ce désagrément. Pouvez-vous nous envoyer une photo du bordereau d'envoi présent dans le colis ainsi qu'une photo des produits reçus ?\n{{sellerName}}",
      };
    },
  };
}

test('analyse : typologie, reponses recurrentes, propositions', async () => {
  const llm = stubLlm();
  const analysis = await analyzeHistory({ threads: corpus(), months: 6, nowMs: NOW, library: DEFAULT_REPLIES, llm });

  assert.equal(analysis.counts.threads, 12);
  assert.equal(analysis.counts.exchanges, 11);
  assert.equal(analysis.counts.outOfWindow, 1);
  assert.equal(analysis.counts.undated, 1);
  assert.equal(analysis.counts.answered, 9);
  assert.equal(analysis.counts.coveredByRecurring, 7);
  assert.equal(analysis.classified, true);

  const byIntent = Object.fromEntries(analysis.typology.map((row) => [row.intent, row]));
  assert.equal(byIntent.missing_item.count, 4);
  assert.equal(byIntent.missing_item.recurringShare, 1);
  assert.equal(byIntent.missing_item.hasSavedReply, true);
  assert.equal(byIntent.order_status.count, 3);
  assert.equal(byIntent.other.count, 3);
  assert.equal(byIntent.other.unanswered, 1);
  assert.equal(byIntent.other.recurringShare, 0);
  assert.equal(analysis.typology[0].intent, 'missing_item', 'du plus frequent au moins frequent');

  assert.deepEqual(analysis.newTypes.map((t) => [t.label, t.count]), [['carte cadeau', 3]]);

  assert.equal(analysis.recurringReplies.length, 2);
  assert.equal(analysis.recurringReplies[0].count, 4);
  assert.equal(analysis.recurringReplies[0].intent, 'missing_item');
  assert.equal(analysis.recurringReplies[1].intent, 'order_status');
  assert.equal(analysis.recurringReplies[1].variants, 3);

  assert.equal(analysis.proposals.length, 2);
  const missing = analysis.proposals[0];
  assert.equal(missing.id, 'hist_produit_manquant');
  assert.deepEqual(missing.intents, ['missing_item']);
  assert.equal(missing.basedOn.count, 4);
  assert.equal(missing.overlaps, null, 'formulation propre a la boutique : pas de doublon textuel');
  assert.ok(missing.sameIntent.some((r) => r.id === 'missing_item'), 'mais une reponse existe deja pour ce type de demande');
  assert.equal(llm.calls.templatize[0].intent, 'missing_item');
});

test('analyse : rien de sensible n\'est envoye au modele', async () => {
  const llm = stubLlm();
  const threads = [
    { threadKey: 'z', messages: [
      { author: 'customer', text: 'ma carte 4242 4242 4242 4242 a été débitée deux fois', at: new Date(NOW - 86400000).toISOString() },
    ] },
  ];
  await analyzeHistory({ threads, nowMs: NOW, llm });
  const sent = llm.calls.classify.flat().join('\n');
  assert.ok(!sent.includes('4242 4242'), sent);
});

test('analyse : demandes identiques classees une seule fois, par lots', async () => {
  const llm = stubLlm();
  const at = new Date(NOW - 86400000).toISOString();
  const threads = Array.from({ length: 45 }, (_, i) => ({
    threadKey: `t${i}`,
    messages: [{ author: 'customer', text: i < 30 ? 'où est mon colis ?' : `question ${'x'.repeat(i)} colis`, at }],
  }));
  const analysis = await analyzeHistory({ threads, nowMs: NOW, llm });
  assert.deepEqual(llm.calls.classify.map((c) => c.length), [16]);
  assert.equal(analysis.typology[0].count, 45);
});

test('analyse : un gabarit qui reprend une reponse existante est signale comme doublon', async () => {
  const llm = stubLlm();
  const existing = DEFAULT_REPLIES.find((r) => r.id === 'missing_item');
  llm.templatize = async () => ({ title: 'Produit manquant (bis)', body: existing.body.fr });
  const analysis = await analyzeHistory({ threads: corpus(), nowMs: NOW, library: DEFAULT_REPLIES, llm });
  assert.equal(analysis.proposals[0].overlaps.id, 'missing_item');
  assert.match(renderReport(analysis), /à fusionner plutôt qu'à ajouter/);
});

test('analyse : un gabarit invalide est ecarte, pas propose', async () => {
  const llm = stubLlm();
  llm.templatize = async () => ({ title: 'Cassé', body: 'Bonjour {{prenom}}, {{#if isShipped}}parti' });
  const analysis = await analyzeHistory({ threads: corpus(), nowMs: NOW, llm });
  assert.equal(analysis.proposals.length, 0);
  assert.equal(analysis.rejected.length, 2);
  assert.ok(analysis.rejected[0].problems.length > 0);
});

test('analyse : sans modele, les reponses recurrentes sortent quand meme', async () => {
  const analysis = await analyzeHistory({ threads: corpus(), nowMs: NOW });
  assert.equal(analysis.classified, false);
  assert.equal(analysis.recurringReplies.length, 2);
  assert.equal(analysis.proposals.length, 0);
  assert.equal(analysis.typology[0].intent, 'unclassified');
  const report = renderReport(analysis);
  assert.match(report, /n'ont pas été classées/);
  assert.match(report, /Envoyée 4 fois/);
});

test('analyse : une intention inconnue du modele retombe sur « autre »', async () => {
  const llm = stubLlm();
  const threads = [{ threadKey: 'q', messages: [{ author: 'customer', text: 'blabla', at: new Date(NOW - 1000).toISOString() }] }];
  const analysis = await analyzeHistory({ threads, nowMs: NOW, llm });
  assert.equal(analysis.typology[0].intent, 'other');
});

test('rapport : lisible et complet', async () => {
  const analysis = await analyzeHistory({ threads: corpus(), nowMs: NOW, library: DEFAULT_REPLIES, llm: stubLlm() });
  const report = renderReport(analysis);
  assert.match(report, /^# Typologie du SAV — 6 derniers mois/);
  assert.match(report, /\| Type de demande \| Nombre \|/);
  assert.match(report, /## Demandes absentes de la typologie actuelle/);
  assert.match(report, /### carte cadeau — 3/);
  assert.match(report, /Envoyée 4 fois — répond surtout à/);
  assert.match(report, /### Produit manquant/);
  assert.match(report, /existe déjà pour ce type de demande/);
  assert.match(report, /\{\{trackingNumber\}\}/);
});

test('synthese : comptes et bornes', () => {
  const s = summarize(corpus());
  assert.equal(s.threads, 12);
  assert.equal(s.fromShop, 10);
  assert.equal(s.firstAt.slice(0, 10), '2025-01-05');
  assert.ok(s.datedShare > 0.9 && s.datedShare < 1);
});

// ------------------------------------------------- propositions, lancement

test('liste : l\'age affiche ne fait pas partie de l\'empreinte', () => {
  const key = stableListKey('pseudo Merci, nous vous renvoyons · 2 j');
  assert.equal(stableListKey('pseudo Merci, nous vous renvoyons · 3 j'), key);
  assert.equal(stableListKey('pseudo Merci, nous vous renvoyons · Hier'), key);
  assert.equal(stableListKey('pseudo Merci, nous vous renvoyons · 14:05'), key);
  assert.equal(stableListKey('pseudo Merci, nous vous renvoyons · il y a 2 sem'), key);
  assert.notEqual(stableListKey('pseudo Voici les photos · 2 j'), key);
  assert.notEqual(stableListKey('autre Merci, nous vous renvoyons · 2 j'), key);
});

async function seededDataDir() {
  const dataDir = await tempDir();
  const store = new HistoryStore({ dataDir, now: () => NOW });
  const names = ['Marie', 'Karim', 'Léa', 'Hugo'];
  for (const [i, name] of names.entries()) {
    await store.save({
      threadId: `t${i}`,
      customerName: `client_${i}`,
      listKey: `ligne ${i}`,
      rows: [
        { author: 'other', text: `${10 + i} nov. 2026` },
        { author: 'customer', text: 'Bonjour, il manque un article dans mon colis' },
        { author: 'shop', text: MISSING_REPLY(name) },
      ],
    });
  }
  return dataDir;
}

test('lancement : rapport, analyse et propositions ecrits ; rien dans la bibliotheque', async () => {
  const dataDir = await seededDataDir();
  try {
    const { analysis, reportPath, pendingProposals } = await runAnalysis({ dataDir, months: 6, nowMs: NOW, llm: stubLlm() });
    assert.equal(analysis.counts.exchanges, 4);
    assert.equal(pendingProposals, 1);
    assert.match(await readFile(reportPath, 'utf8'), /Envoyée 4 fois/);
    assert.equal((await lastAnalysis(dataDir)).counts.threads, 4);

    const proposals = new ProposalStore({ dataDir });
    const listed = await proposals.list();
    assert.equal(listed.proposals[0].id, 'hist_produit_manquant');
    assert.equal(listed.window.months, 6);
    // La bibliotheque de reponses n'est pas touchee par l'analyse.
    await assert.rejects(() => readFile(path.join(dataDir, 'replies.json'), 'utf8'), /ENOENT/);

    // Une proposition traitee ne revient pas a l'analyse suivante.
    assert.equal(await proposals.dismiss('hist_produit_manquant'), true);
    assert.equal(await proposals.dismiss('hist_produit_manquant'), false);
    const again = await runAnalysis({ dataDir, months: 6, nowMs: NOW, llm: stubLlm() });
    assert.equal(again.analysis.proposals.length, 1, 'l\'analyse la retrouve');
    assert.equal(again.pendingProposals, 0, 'mais elle n\'est plus proposee');
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('lancement : historique vide -> erreur explicite', async () => {
  const dataDir = await tempDir();
  try {
    await assert.rejects(() => runAnalysis({ dataDir }), /Aucune conversation collectée/);
    assert.equal(await lastAnalysis(dataDir), null);
    assert.deepEqual((await new ProposalStore({ dataDir }).list()).proposals, []);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('propositions : meme texte au prenom pres = meme empreinte', () => {
  const a = proposalKey({ basedOn: { example: MISSING_REPLY('Marie') } });
  const b = proposalKey({ basedOn: { example: MISSING_REPLY('[PRENOM]') } });
  assert.equal(a, b);
  assert.notEqual(a, proposalKey({ basedOn: { example: SHIPPED_REPLY('Marie', '8J00000000017') } }));
});

test('stockage : effacement complet, puis nouvelle collecte possible', async () => {
  const dataDir = await tempDir();
  try {
    const store = new HistoryStore({ dataDir, now: () => NOW });
    await store.save({ threadId: 't1', customerName: 'x', listKey: 'ligne A', rows: ROWS });
    assert.equal(await store.clear(), 1);
    assert.equal(store.all().length, 0);
    assert.deepEqual(store.known(['ligne A']), [false]);
    await assert.rejects(() => readFile(path.join(dataDir, 'history.jsonl'), 'utf8'), /ENOENT/);
    assert.equal(await store.clear(), 0, 'effacer un historique vide ne casse rien');
    const again = await store.save({ threadId: 't1', customerName: 'x', listKey: 'ligne A', rows: ROWS });
    assert.equal(again.saved, true);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

// ------------------------------------------------- separateurs et anciennete

test('anciennete lue dans la liste des conversations', () => {
  const MIN = 60000;
  assert.equal(parseAge('5 m'), 5 * MIN);
  assert.equal(parseAge('12 min'), 12 * MIN);
  assert.equal(parseAge('2 h'), 120 * MIN);
  assert.equal(parseAge('3 j'), 3 * 86400000);
  assert.equal(parseAge('3d'), 3 * 86400000);
  assert.equal(parseAge('2 sem.'), 14 * 86400000);
  assert.equal(parseAge('1w'), 7 * 86400000);
  assert.ok(parseAge('4 mois') > 120 * 86400000);
  assert.equal(parseAge("à l'instant"), 0);
  assert.equal(parseAge('Hier'), 86400000);
  for (const notAnAge of ['', '2', 'Bonjour', '12 déc.', '3 colis', null]) assert.equal(parseAge(notAnAge), null, String(notAnAge));
});

test('separateur explicite : jour complet, « Hier », jour de semaine', () => {
  const rows = [
    { kind: 'date', text: '12 nov. 16:20' },
    { author: 'customer', text: 'Bonjour' },
    { kind: 'date', text: 'Hier 09:12' },
    { author: 'shop', text: 'Réponse' },
  ];
  const out = datedMessages(rows, NOW);
  assert.equal(out.length, 2, 'les separateurs ne sont pas des messages');
  assert.equal(new Date(out[0].at).getUTCMonth(), 10);
  assert.equal(new Date(out[0].at).getUTCDate(), 12);
  assert.equal(Date.parse(out[1].at), Date.parse(datedMessages([{ kind: 'date', text: 'Hier' }, { author: 'shop', text: 'x' }], NOW)[0].at));
});

test('separateur reduit a une heure : aujourd\'hui quand le fil est recent', () => {
  const today = new Date(NOW).toISOString().slice(0, 10);
  const rows = [
    { kind: 'date', text: '12 nov. 16:20' },
    { author: 'customer', text: 'Ancien message' },
    { kind: 'date', text: '14:32' },
    { author: 'customer', text: 'Message du jour' },
  ];
  const recent = datedMessages(rows, NOW, { listAgeMs: 5 * 60000 });
  assert.equal(recent[1].at.slice(0, 10), today);
  assert.notEqual(recent[0].at.slice(0, 10), today);
  // Sans la liste, meme lecture : c'est ainsi que la messagerie abrege.
  assert.equal(datedMessages(rows, NOW)[1].at.slice(0, 10), today);
});

test('separateur reduit a une heure : jamais aujourd\'hui si la liste dit que le fil est ancien', () => {
  const rows = [
    { kind: 'date', text: '12 nov. 16:20' },
    { author: 'customer', text: 'Premier' },
    { kind: 'date', text: '18:05' },
    { author: 'shop', text: 'Second, le meme jour' },
  ];
  const out = datedMessages(rows, NOW, { listAgeMs: 40 * 86400000 });
  assert.equal(out[1].at, out[0].at);
});

test('une heure seule placee avant un vrai jour n\'est pas d\'aujourd\'hui', () => {
  const rows = [
    { kind: 'date', text: '3 nov. 10:00' },
    { author: 'customer', text: 'a' },
    { kind: 'date', text: '15:00' },
    { author: 'shop', text: 'b' },
    { kind: 'date', text: '12 nov. 16:20' },
    { author: 'customer', text: 'c' },
  ];
  const out = datedMessages(rows, NOW, { listAgeMs: 60000 });
  assert.equal(out[1].at, out[0].at);
});

test('fil sans aucun separateur lisible : la liste date le dernier message', () => {
  const unparsed = [];
  const rows = [
    { kind: 'date', text: 'Commande expédiée' },
    { author: 'customer', text: 'Bonjour' },
    { author: 'shop', text: 'Réponse' },
  ];
  const out = datedMessages(rows, NOW, { listAgeMs: 3 * 86400000, unparsed });
  assert.equal(Date.parse(out[1].at), NOW - 3 * 86400000);
  assert.equal(out[0].at, out[1].at, 'date reprise du message suivant');
  assert.equal(out[0].approx, true);
  assert.deepEqual(unparsed, ['Xxxxxxxx xxxxxxxx'], 'la forme est relevee, pas le texte');
});

test('forme d\'une date : rien de lisible, mais de quoi regler la lecture', () => {
  assert.equal(dateShape('lun. 14:32'), '‹jour›. 99:99');
  assert.equal(dateShape('12 déc. 2026 à 14:32'), '99 ‹mois›. 9999 à 99:99');
  assert.equal(dateShape('Hier 09:12'), 'Hier 99:99');
  assert.equal(dateShape('Marie Dupont'), 'Xxxxx Xxxxxx');
  // Un prenom qui est aussi un mois ne sort jamais en clair.
  assert.equal(dateShape('April'), '‹mois›');
});

test('stockage : anciennete de la liste et formes non reconnues', async () => {
  const dataDir = await tempDir();
  try {
    const store = new HistoryStore({ dataDir, now: () => NOW });
    const rows = [
      { kind: 'date', text: '14:05' },
      { kind: 'message', author: 'customer', text: 'Bonjour, où est mon colis ?' },
      { kind: 'date', text: 'Livraison prévue demain' },
      { kind: 'message', author: 'shop', text: 'Bonjour, il arrive demain.' },
    ];
    const preview = store.preview({ rows, listAge: '5 m' });
    assert.equal(preview.messages, 2);
    assert.equal(preview.datedShare, 1);
    assert.deepEqual(preview.unparsedDates, ['Xxxxxxxxx xxxxxx xxxxxx']);
    const saved = await store.save({ threadId: 'name:x', customerName: 'x', listKey: 'x | Bonjour', listAge: '5 m', rows });
    assert.equal(saved.lastAt.slice(0, 10), new Date(NOW).toISOString().slice(0, 10));
    // Une anciennete illisible est signalee par sa forme.
    assert.deepEqual(store.preview({ rows: rows.slice(0, 2), listAge: 'Épinglé' }).unparsedDates, ['liste : Xxxxxxx']);
    // Au-dela de quelques semaines, la liste peut afficher une date.
    const old = store.preview({ rows: [{ kind: 'message', author: 'customer', text: 'Bonjour' }], listAge: '3 mars' });
    assert.equal(new Date(old.lastAt).getUTCMonth(), 2);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('doublons : meme auteur, meme texte, meme jour ne comptent qu\'une fois', () => {
  const out = datedMessages(
    [
      { kind: 'date', text: '12 oct. 2026' },
      { kind: 'message', author: 'customer', text: 'Bonjour ?' },
      { kind: 'message', author: 'customer', text: 'Bonjour ?' },
      { kind: 'message', author: 'customer', text: '[photo]' },
      { kind: 'message', author: 'customer', text: '[photo]' },
      { kind: 'date', text: '13 oct. 2026' },
      { kind: 'message', author: 'customer', text: 'Bonjour ?' },
    ],
    NOW,
  );
  assert.deepEqual(out.map((m) => m.text), ['Bonjour ?', '[photo]', '[photo]', 'Bonjour ?']);
});
