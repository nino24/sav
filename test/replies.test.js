/**
 * Tests de la bibliotheque de reponses enregistrees.
 *
 * Deux proprietes comptent par-dessus tout :
 *  - un envoi automatique ne part jamais avec une donnee manquante ;
 *  - un brouillon a trous ne peut pas etre pris pour un texte fini (les trous
 *    sont visibles et detectables).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  DEFAULT_REPLIES,
  VARIABLES,
  GAP,
  renderTemplate,
  validateTemplate,
  validateReply,
  mergeLibrary,
  matchesWhen,
  pickReply,
  renderReply,
  renderLibrary,
} from '../core/replies.js';
import { AUTO_SENDABLE } from '../core/intents.js';
import { decide, ACTION } from '../core/policy.js';
import { DEFAULTS, validate } from '../server/config.js';
import { ReplyStore } from '../server/replies.js';
import { WhatnotClient } from '../server/whatnot.js';
import { Catalog } from '../server/catalog.js';
import { makeFetch, dataset } from './fixtures/whatnot-api.js';

const dirs = [];
async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'sav-rep-'));
  dirs.push(dir);
  return dir;
}
test.after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const CTX = { language: 'fr', thread: { customerName: 'marie_lecoq' }, config: { sellerName: 'Nino' } };

// ============================================================== moteur

test('moteur : variable, bloc si, bloc sinon, bloc sauf', () => {
  const body = 'A {{x}}.{{#if y}} Y={{y}}.{{else}} Pas de Y.{{/if}}{{#unless z}} Sans Z.{{/unless}}';
  assert.equal(renderTemplate(body, { x: '1', y: '2', z: '3' }).text, 'A 1. Y=2.');
  assert.equal(renderTemplate(body, { x: '1' }).text, 'A 1. Pas de Y. Sans Z.');
});

test('moteur : en rendu souple, une donnee manquante devient un trou visible', () => {
  const { text, missing } = renderTemplate('Suivi : {{trackingNumber}} — {{trackingUrl}}', {});
  assert.equal(text, 'Suivi : [numéro de suivi ?] — [lien de suivi ?]');
  assert.deepEqual(missing, ['trackingNumber', 'trackingUrl']);
  assert.ok(GAP.test(text));
});

test('moteur : en rendu strict, une donnee manquante leve une erreur', () => {
  assert.throws(() => renderTemplate('Suivi : {{trackingNumber}}', {}, { strict: true }), /trackingNumber/);
});

test('moteur : une variable dans un bloc ecarte n\'est pas reclamee', () => {
  const body = 'Bonjour.{{#if trackingNumber}} Suivi : {{trackingNumber}}.{{/if}}';
  assert.equal(renderTemplate(body, {}, { strict: true }).text, 'Bonjour.');
});

test('moteur : un bloc vide ne laisse pas de lignes blanches en trop', () => {
  const body = 'Ligne 1\n{{#if x}}\nOptionnelle\n{{/if}}\nLigne 2';
  assert.equal(renderTemplate(body, {}).text, 'Ligne 1\n\nLigne 2');
  assert.equal(renderTemplate(body, { x: '1' }).text, 'Ligne 1\n\nOptionnelle\n\nLigne 2');
});

test('moteur : un texte sans trou n\'est pas pris pour un texte a trous', () => {
  assert.equal(GAP.test('Bonjour [Marie], ça va ?'), false);
  assert.equal(GAP.test('Le colis [réf. 12] est parti'), false);
});

// ========================================================== validation

test('validation : toutes les reponses par defaut sont valides', () => {
  for (const reply of DEFAULT_REPLIES) {
    assert.deepEqual(validateReply(reply), [], reply.id);
  }
});

test('validation : variable inconnue, bloc mal ferme, imbrication, accolades', () => {
  assert.match(validateTemplate('Bonjour {{prenom}}')[0], /Variable inconnue.*prenom/);
  assert.match(validateTemplate('{{#if hasOrder}}oups').join(), /mal fermé/);
  assert.match(validateTemplate('{{#if hasOrder}}{{#if isDelivered}}x{{/if}}{{/if}}').join(), /imbriqués|mal fermé/);
  assert.match(validateTemplate('Bonjour {{greeting}').join(), /mal formées/);
  assert.match(validateTemplate('{{#if inconnue}}x{{/if}}').join(), /Variable inconnue/);
  assert.deepEqual(validateTemplate('   '), ['Le texte est vide']);
});

test('validation : un texte correct avec blocs passe', () => {
  assert.deepEqual(
    validateTemplate('{{greeting}}\n{{#if isDelivered}}Livré.{{else}}En route.{{/if}}\n{{sellerName}}'),
    [],
  );
});

test('validation : titre, texte francais, type de demande et etat verifies', () => {
  assert.match(validateReply({ title: '', body: { fr: 'x' } }).join(), /titre/);
  assert.match(validateReply({ title: 'T', body: {} }).join(), /français/);
  assert.match(validateReply({ title: 'T', body: { fr: 'x' }, intents: ['nimporte'] }).join(), /inconnu/);
  assert.match(validateReply({ title: 'T', body: { fr: 'x' }, when: { fulfillment: ['perdu'] } }).join(), /État/);
  assert.deepEqual(validateReply({ title: 'T', body: { fr: 'Bonjour' }, intents: ['missing_item'] }), []);
});

test('validation : chaque variable documentee est bien fournie au rendu', async () => {
  const { buildValues } = await import('../core/templates.js');
  const values = buildValues({ thread: {}, order: {}, config: {}, language: 'fr' });
  for (const name of Object.keys(VARIABLES)) {
    assert.ok(name in values, `variable documentee mais jamais fournie : ${name}`);
  }
});

// ================================================= procedure produit manquant

test('produit manquant : la reponse demande le bordereau et la photo des produits numerotes', () => {
  const reply = pickReply(DEFAULT_REPLIES, 'missing_item', {});
  const { text, missing } = renderReply(reply, { ...CTX, order: {} });
  assert.match(text, /^Bonjour Marie,/);
  assert.match(text, /bordereau d'envoi qui se trouve à l'intérieur de votre colis/);
  assert.match(text, /photo de tous les produits reçus, avec le numéro inscrit sur chaque produit/);
  assert.deepEqual(missing, []);
  assert.equal(GAP.test(text), false);
});

test('produit manquant : le contenu du colis est rappele quand l\'API le connait', () => {
  const reply = pickReply(DEFAULT_REPLIES, 'missing_item', {});
  const withParcel = renderReply(reply, { ...CTX, order: { reference: '1', parcelItems: 'bol pokémon, 2 × mug Evoli' } });
  assert.match(withParcel.text, /votre colis contenait : bol pokémon, 2 × mug Evoli\./);
  const without = renderReply(reply, { ...CTX, order: { reference: '1' } });
  assert.doesNotMatch(without.text, /contenait/);
  assert.doesNotMatch(without.text, /\n{3,}/);
});

test('produit manquant : version anglaise pour un client anglophone', () => {
  const reply = pickReply(DEFAULT_REPLIES, 'missing_item', {});
  const { text, language } = renderReply(reply, { ...CTX, language: 'en', order: {} });
  assert.equal(language, 'en');
  assert.match(text, /packing slip that was inside your parcel/);
  assert.match(text, /number written on each item/);
});

test('article endommage et mauvais produit : meme logique de pieces demandees', () => {
  const damaged = renderReply(pickReply(DEFAULT_REPLIES, 'item_damaged', {}), { ...CTX, order: {} }).text;
  assert.match(damaged, /photo du produit endommagé, avec le numéro/);
  assert.match(damaged, /bordereau d'envoi/);
  const wrong = renderReply(pickReply(DEFAULT_REPLIES, 'not_as_described', {}), { ...CTX, order: {} }).text;
  assert.match(wrong, /photo du produit reçu, avec le numéro/);
  assert.match(wrong, /bordereau d'envoi/);
});

// ============================================ adaptation aux donnees de l'API

const TRACKED = {
  reference: '1',
  carrier: 'Colissimo',
  trackingNumber: '8J00000000017',
  trackingUrl: 'https://www.laposte.fr/outils/suivre-vos-envois?code=8J00000000017',
};

test('colis non recu : la reponse depend de l\'etat reel du colis', () => {
  const pick = (order) => pickReply(DEFAULT_REPLIES, 'item_not_received', order)?.id;
  assert.equal(pick({ fulfillment: 'delivered' }), 'not_received_delivered');
  assert.equal(pick({ fulfillment: 'shipped' }), 'not_received_in_transit');
  assert.equal(pick({ fulfillment: 'pending' }), 'not_received_pending');
  assert.equal(pick({}), undefined); // commande inconnue : pas de texte tout fait
  assert.equal(pick({ fulfillment: 'cancelled' }), undefined);
});

test('colis non recu, livre en point relais : renvoi vers le point relais', () => {
  const order = { ...TRACKED, fulfillment: 'delivered', deliveryKind: 'pickup_point' };
  const { text } = renderReply(pickReply(DEFAULT_REPLIES, 'item_not_received', order), { ...CTX, order });
  assert.match(text, /indiqué comme livré \(livraison en point relais\)/);
  assert.match(text, /auprès du point relais indiqué sur le suivi/);
  assert.doesNotMatch(text, /boîte aux lettres/);
  assert.match(text, /8J00000000017/);
});

test('colis non recu, livre a domicile : boite aux lettres, voisins, gardien', () => {
  const order = { ...TRACKED, fulfillment: 'delivered', deliveryKind: 'home' };
  const { text } = renderReply(pickReply(DEFAULT_REPLIES, 'item_not_received', order), { ...CTX, order });
  assert.match(text, /boîte aux lettres, ainsi qu'auprès de vos voisins ou de votre gardien/);
  assert.doesNotMatch(text, /point relais/);
});

test('colis non recu, en route : lien de suivi et mode de livraison', () => {
  const order = { ...TRACKED, fulfillment: 'shipped', deliveryMode: 'en point relais' };
  const { text } = renderReply(pickReply(DEFAULT_REPLIES, 'item_not_received', order), { ...CTX, order });
  assert.match(text, /en cours d'acheminement, en livraison en point relais\./);
  assert.match(text, /Colissimo — 8J00000000017/);
});

test('colis non recu, pas encore parti : date limite d\'expedition', () => {
  const order = { reference: '1', fulfillment: 'pending', shipByDateIso: '2026-12-21T23:00:00.000Z' };
  const { text } = renderReply(pickReply(DEFAULT_REPLIES, 'item_not_received', order), { ...CTX, order });
  assert.match(text, /elle part au plus tard le lundi 21 décembre\./);
});

test('conditions : etat du colis et mode de livraison', () => {
  assert.equal(matchesWhen({ when: {} }, {}), true);
  assert.equal(matchesWhen({ when: { fulfillment: ['delivered'] } }, { fulfillment: 'shipped' }), false);
  assert.equal(matchesWhen({ when: { deliveryKind: ['home'] } }, { deliveryKind: 'home' }), true);
  assert.equal(matchesWhen({ when: { deliveryKind: ['home'] } }, {}), false);
});

// ================================================================ panneau

test('liste du panneau : la reponse suggeree vient en tete, marquee', () => {
  const order = { ...TRACKED, fulfillment: 'delivered' };
  const list = renderLibrary(DEFAULT_REPLIES, { ...CTX, intent: 'item_not_received', order });
  assert.equal(list[0].id, 'not_received_delivered');
  assert.equal(list[0].suggested, true);
  assert.equal(list.filter((r) => r.suggested).length, 1);
});

test('liste du panneau : les reponses inadaptees a l\'etat du colis sont ecartees', () => {
  const order = { ...TRACKED, fulfillment: 'delivered' };
  const ids = renderLibrary(DEFAULT_REPLIES, { ...CTX, intent: 'item_not_received', order }).map((r) => r.id);
  assert.ok(!ids.includes('not_received_in_transit'));
  assert.ok(!ids.includes('not_received_pending'));
  assert.ok(ids.includes('missing_item')); // sans condition : toujours disponible
});

test('liste du panneau : sans commande, tout reste disponible, trous signales', () => {
  const list = renderLibrary(DEFAULT_REPLIES, { ...CTX, intent: 'other', order: {} });
  assert.equal(list.length, DEFAULT_REPLIES.length);
  const status = list.find((r) => r.id === 'order_status');
  assert.ok(status.missing.includes('numéro de suivi'));
  assert.ok(GAP.test(status.text));
  assert.equal(list.some((r) => r.suggested), false);
});

// =========================================================== politique

const NOW = Date.parse('2026-03-10T14:00:00Z');
const CONFIG = validate({ ...DEFAULTS, sellerName: 'Nino', shopName: 'Nino Cards' });

function classification(overrides = {}) {
  return {
    intent: 'missing_item',
    confidence: 0.95,
    language: 'fr',
    sentiment: 0,
    urgency: 1,
    isMultiIntent: false,
    containsMoneyRequest: false,
    containsLegalThreat: false,
    isAbusive: false,
    orderReference: '',
    summary: 'Il manque un produit dans le colis.',
    missingInformation: [],
    draftReply: 'Texte redige par le modele.',
    ...overrides,
  };
}

function run({ c = {}, order = {}, config = {}, thread = {} } = {}) {
  return decide({
    classification: classification(c),
    thread: {
      customerName: 'marie_lecoq',
      lastCustomerMessage: 'Bonjour, il manque un mug dans mon colis',
      messages: [{ author: 'customer', text: 'Bonjour, il manque un mug dans mon colis' }],
      ...thread,
    },
    order,
    counters: { autoSentThisHour: 0 },
    config: validate({ ...CONFIG, ...config }),
    nowMs: NOW,
  });
}

test('politique : produit manquant -> brouillon tire de la bibliotheque, pas du modele', () => {
  const decision = run();
  assert.equal(decision.action, ACTION.DRAFT);
  assert.equal(decision.draftSource, 'library');
  assert.equal(decision.replyId, 'missing_item');
  assert.match(decision.draft, /bordereau d'envoi/);
  assert.equal(decision.aiDraft, 'Texte redige par le modele.'); // reste disponible
});

test('politique : produit manquant n\'est pas envoye seul par defaut', () => {
  assert.ok(!DEFAULTS.autoSendIntents.includes('missing_item'));
  assert.ok(run().blockedBy.includes('intent_not_allowlisted'));
});

test('politique : produit manquant active dans la liste blanche -> envoi automatique', () => {
  assert.ok(AUTO_SENDABLE.includes('missing_item'));
  const decision = run({ config: { autoSendIntents: ['missing_item'] } });
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.equal(decision.reply.id, 'missing_item');
  assert.match(decision.reply.text, /bordereau d'envoi/);
});

test('politique : meme active, une demande de remboursement repasse en brouillon', () => {
  const decision = run({
    config: { autoSendIntents: ['missing_item'] },
    thread: { lastCustomerMessage: 'Il manque un mug, je veux un remboursement' },
  });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('money_or_legal_content'));
  assert.equal(decision.draftSource, 'library');
});

test('politique : un envoi automatique ne divulgue pas le contenu d\'un colis non verifie', () => {
  const order = { reference: '1', parcelItems: 'carte Dracaufeu PSA 9', verified: false, matchedBy: 'reference' };
  const decision = run({ config: { autoSendIntents: ['missing_item'] }, order });
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.doesNotMatch(decision.reply.text, /Dracaufeu/);
  assert.doesNotMatch(decision.reply.text, /contenait/);
});

test('politique : commande verifiee -> le contenu du colis est rappele', () => {
  const order = { reference: '1', parcelItems: 'bol pokémon, 2 × mug Evoli', verified: true };
  const decision = run({ config: { autoSendIntents: ['missing_item'] }, order });
  assert.match(decision.reply.text, /contenait : bol pokémon, 2 × mug Evoli/);
});

test('politique : colis non recu -> brouillon adapte a l\'etat du colis', () => {
  const order = { ...TRACKED, fulfillment: 'delivered', deliveryKind: 'home', verified: true };
  const decision = run({ c: { intent: 'item_not_received' }, order });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.equal(decision.replyId, 'not_received_delivered');
  assert.match(decision.draft, /boîte aux lettres/);
});

test('politique : sans reponse enregistree, le brouillon reste celui du modele', () => {
  const decision = run({ c: { intent: 'refund_request', containsMoneyRequest: true } });
  assert.equal(decision.draftSource, 'ai');
  assert.equal(decision.draft, 'Texte redige par le modele.');
  assert.equal(decision.replyId, undefined);
});

test('politique : la reponse de la boutique remplace celle par defaut', () => {
  const replies = mergeLibrary([
    { id: 'missing_item', title: 'Notre texte', intents: ['missing_item'], body: { fr: '{{greeting}}\nNotre procédure maison.\n{{sellerName}}' } },
  ]);
  const decision = run({ config: { autoSendIntents: ['missing_item'], replies } });
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.equal(decision.reply.text, 'Bonjour Marie,\nNotre procédure maison.\nNino');
});

test('politique : une reponse de la boutique incomplete bloque l\'envoi automatique', () => {
  const replies = mergeLibrary([
    { id: 'missing_item', title: 'T', intents: ['missing_item'], body: { fr: 'Suivi : {{trackingNumber}}' } },
  ]);
  const decision = run({ config: { autoSendIntents: ['missing_item'], replies } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('template_render_failed'));
  assert.ok(GAP.test(decision.draft)); // le brouillon montre le trou
});

// ============================================================ fusion

test('fusion : les reponses de la boutique passent en premier', () => {
  const library = mergeLibrary([{ id: 'maison', title: 'Maison', intents: ['missing_item'], body: { fr: 'x' } }]);
  assert.equal(library[0].id, 'maison');
  assert.equal(library[0].builtin, false);
  assert.equal(pickReply(library, 'missing_item', {}).id, 'maison');
  assert.equal(library.length, DEFAULT_REPLIES.length + 1);
});

test('fusion : meme identifiant -> remplace la reponse par defaut, a sa place', () => {
  const library = mergeLibrary([{ id: 'order_status', title: 'Suivi maison', intents: ['order_status'], body: { fr: 'x' } }]);
  assert.equal(library.length, DEFAULT_REPLIES.length);
  const entry = library.find((r) => r.id === 'order_status');
  assert.equal(entry.title, 'Suivi maison');
  assert.equal(entry.overridden, true);
  assert.equal(entry.builtin, true);
});

// ============================================================ stockage

test('stockage : creation, identifiant derive du titre, persistance', async () => {
  const dataDir = await tempDir();
  const store = new ReplyStore({ dataDir });
  await store.load();
  const saved = await store.save({ title: 'Retard de livraison — excuses', intents: ['item_not_received'], body: { fr: '{{greeting}}\nDésolés.' } });
  assert.equal(saved.id, 'retard_de_livraison_excuses');
  assert.equal(saved.builtin, false);

  const again = new ReplyStore({ dataDir });
  await again.load();
  assert.equal(again.library()[0].id, 'retard_de_livraison_excuses');
});

test('stockage : deux titres identiques ne s\'ecrasent pas', async () => {
  const store = new ReplyStore({ dataDir: await tempDir() });
  const a = await store.save({ title: 'Même titre', body: { fr: 'a' } });
  const b = await store.save({ title: 'Même titre', body: { fr: 'b' } });
  assert.notEqual(a.id, b.id);
});

test('stockage : un texte invalide est refuse avec le detail', async () => {
  const store = new ReplyStore({ dataDir: await tempDir() });
  await assert.rejects(
    () => store.save({ title: 'T', body: { fr: 'Bonjour {{prenom}}' } }),
    (err) => err.problems.some((p) => /prenom/.test(p)),
  );
  assert.equal(store.custom.length, 0);
});

test('stockage : modifier puis retablir une reponse par defaut', async () => {
  const store = new ReplyStore({ dataDir: await tempDir() });
  await store.save({ id: 'missing_item', title: 'Maison', intents: ['missing_item'], body: { fr: 'Texte maison' } });
  assert.equal(store.library().find((r) => r.id === 'missing_item').body.fr, 'Texte maison');
  assert.equal(await store.remove('missing_item'), 'restored');
  assert.match(store.library().find((r) => r.id === 'missing_item').body.fr, /bordereau/);
});

test('stockage : une reponse par defaut non modifiee ne se supprime pas', async () => {
  const store = new ReplyStore({ dataDir: await tempDir() });
  assert.equal(await store.remove('order_status'), 'not_found');
  assert.ok(store.library().some((r) => r.id === 'order_status'));
});

test('stockage : supprimer une reponse de la boutique', async () => {
  const store = new ReplyStore({ dataDir: await tempDir() });
  const saved = await store.save({ title: 'Temporaire', body: { fr: 'x' } });
  assert.equal(await store.remove(saved.id), 'deleted');
  assert.ok(!store.library().some((r) => r.id === saved.id));
});

test('stockage : un fichier edite a la main avec une entree invalide ne bloque pas le demarrage', async () => {
  const dataDir = await tempDir();
  await writeFile(
    path.join(dataDir, 'replies.json'),
    JSON.stringify({ replies: [
      { id: 'ok', title: 'Bonne', body: { fr: '{{greeting}}' } },
      { id: 'ko', title: 'Cassée', body: { fr: '{{inconnue}}' } },
    ] }),
  );
  const store = new ReplyStore({ dataDir });
  await store.load();
  assert.deepEqual(store.custom.map((r) => r.id), ['ok']);
});

// ==================================================== contenu du colis

async function syncedCatalog(data = dataset()) {
  const client = new WhatnotClient({ token: 't', perSecond: 1000, fetchImpl: makeFetch({ data }) });
  const catalog = new Catalog({ client, dataDir: await tempDir() });
  await catalog.sync();
  return catalog;
}

test('contenu du colis : articles de toutes les commandes regroupees', async () => {
  const catalog = await syncedCatalog();
  // 1700000002 (bol) et 1700000003 (2 mugs) voyagent dans le meme colis.
  const context = catalog.contextFor('1700000002');
  assert.equal(context.items, 'bol pokémon');
  assert.equal(context.parcelItems, 'bol pokémon, 2 × mug Evoli');
});

test('contenu du colis : commande seule dans son colis', async () => {
  const catalog = await syncedCatalog();
  assert.equal(catalog.contextFor('1668280000').parcelItems, 'display boosters Écarlate');
});

test('contenu du colis : vide si une commande du colis n\'est pas encore detaillee', async () => {
  const catalog = await syncedCatalog();
  catalog.orders.get('1700000003').itemsSyncedAt = null; // contenu partiel
  assert.equal(catalog.contextFor('1700000002').parcelItems, '');
});

test('contenu du colis : vide si la commande n\'a pas de colis ou en a plusieurs', async () => {
  const catalog = await syncedCatalog();
  assert.equal(catalog.contextFor('1700000001').parcelItems, ''); // pas de colis attribue
});

test('contenu du colis : complete a la demande les commandes du meme colis', async () => {
  const data = dataset();
  const client = new WhatnotClient({ token: 't', perSecond: 1000, fetchImpl: makeFetch({ data }) });
  // Budget minimal : la synchro relie les colis mais ne detaille aucune commande.
  const catalog = new Catalog({ client, dataDir: await tempDir(), requestBudget: 6 });
  await catalog.sync();
  assert.equal(catalog.contextFor('1700000002').parcelItems, '');
  await catalog.ensureDetails('1700000002');
  assert.equal(catalog.contextFor('1700000002').parcelItems, 'bol pokémon, 2 × mug Evoli');
});
