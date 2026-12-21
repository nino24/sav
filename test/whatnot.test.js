/**
 * Tests de l'integration API Whatnot : client, catalogue, rapprochement.
 *
 * Aucun appel reseau : un faux `fetch` sert des charges utiles calquees sur
 * celles observees sur l'API reelle, y compris `buyer: null`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { WhatnotClient, WhatnotError, DEFAULT_PATHS } from '../server/whatnot.js';
import { Catalog } from '../server/catalog.js';
import { Links } from '../server/links.js';
import { resolveOrder } from '../server/resolve.js';
import { makeFetch, dataset, REAL_RATE_LIMIT } from './fixtures/whatnot-api.js';

const dirs = [];
async function tempDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'sav-wn-'));
  dirs.push(dir);
  return dir;
}
test.after(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

function makeClient(options = {}) {
  const log = [];
  const client = new WhatnotClient({
    token: 'jeton-test',
    perSecond: 1000,
    fetchImpl: makeFetch({ log, ...options }),
    ...options.client,
  });
  return { client, log };
}

async function makeCatalog(options = {}) {
  const { client, log } = makeClient(options);
  const catalog = new Catalog({ client, dataDir: await tempDir(), ...options.catalog });
  return { catalog, client, log };
}

// ================================================================== client

test('client : jeton envoye en Bearer par defaut', async () => {
  const { client, log } = makeClient();
  await client.me();
  assert.equal(log[0].init.headers.authorization, 'Bearer jeton-test');
});

test('client : en-tete et prefixe d\'authentification configurables', async () => {
  const { client, log } = makeClient({ client: { authHeader: 'X-Api-Key', authScheme: '' } });
  await client.me();
  assert.equal(log[0].init.headers['x-api-key'], 'jeton-test');
  assert.equal(log[0].init.headers.authorization, undefined);
});

test('client : sans jeton, erreur explicite et aucun appel', async () => {
  const log = [];
  const client = new WhatnotClient({ fetchImpl: makeFetch({ log }) });
  await assert.rejects(() => client.me(), /Jeton API Whatnot absent/);
  assert.equal(log.length, 0);
});

test('client : les chemins sont surchargeables un par un', async () => {
  const { client, log } = makeClient({ client: { paths: { me: '/users/me' } } });
  await assert.rejects(() => client.me(), WhatnotError); // pas de fixture pour ce chemin
  assert.ok(log[0].path.endsWith('/users/me'));
  assert.equal(client.paths.orders, DEFAULT_PATHS.orders); // les autres sont conserves
});

test('client : respecte le debit configure', async () => {
  const { client, log } = makeClient({ client: { perSecond: 20 } }); // 50 ms
  await Promise.all([1, 2, 3, 4, 5].map(() => client.me()));
  const gaps = log.slice(1).map((entry, i) => entry.at - log[i].at);
  assert.ok(Math.min(...gaps) >= 45, `ecart minimal ${Math.min(...gaps)} ms`);
});

test('client : s\'aligne sur le quota annonce par l\'API (2 requetes/s observe)', async () => {
  const { client } = makeClient({ rateLimit: REAL_RATE_LIMIT, client: { perSecond: 1000 } });
  assert.ok(client.limiter.intervalMs < 10);
  await client.me();
  assert.equal(client.limiter.intervalMs, 500);
});

test('client : ne desserre jamais le debit, meme si l\'API annonce plus large', async () => {
  const { client } = makeClient({ rateLimit: '100, 100;w=1', client: { perSecond: 2 } });
  await client.me();
  assert.equal(client.limiter.intervalMs, 500);
});

test('client : suit les curseurs de pagination', async () => {
  const { client, log } = makeClient();
  const orders = await client.listOrders({ limit: 2 });
  assert.equal(orders.length, dataset().orders.length);
  assert.equal(log.length, 3);
  assert.equal(log[0].query.cursor, undefined);
  assert.ok(log[1].query.cursor);
});

test('client : maxItems et stopWhen arretent la pagination', async () => {
  const { client } = makeClient();
  assert.equal((await client.listOrders({ limit: 2, maxItems: 3 })).length, 3);
  const until = await client.listOrders({ limit: 2, stopWhen: (o) => o.id === '1700000004' });
  assert.deepEqual(until.map((o) => o.id), ['1700000001', '1700000002']);
});

test('client : reessaie apres un 429', async () => {
  const { client, log } = makeClient({ failTimes: 2, failStatus: 429 });
  const me = await client.me();
  assert.equal(me.username, 'maboutique');
  assert.equal(log.length, 3);
  assert.equal(client.stats.rateLimited, 2);
});

test('client : reessaie apres une erreur serveur', async () => {
  const { client, log } = makeClient({ failTimes: 1, failStatus: 503 });
  await client.me();
  assert.equal(log.length, 2);
});

test('client : un 404 n\'est pas reessaye', async () => {
  const { client, log } = makeClient();
  await assert.rejects(
    () => client.getOrder('999'),
    (err) => err instanceof WhatnotError && err.status === 404,
  );
  assert.equal(log.length, 1);
});

test('client : abandonne apres le nombre maximal de tentatives', async () => {
  const { client, log } = makeClient({ failTimes: 99, failStatus: 429, client: { maxRetries: 2 } });
  await assert.rejects(() => client.me(), WhatnotError);
  assert.equal(log.length, 3);
});

// =============================================================== catalogue

test('catalogue : la synchronisation relie commandes, articles et colis', async () => {
  const { catalog } = await makeCatalog();
  const report = await catalog.sync();
  assert.equal(report.error, undefined);
  assert.equal(catalog.orders.size, 6);
  assert.equal(catalog.shipments.size, 3);

  const order = catalog.find('1668280000');
  assert.deepEqual(order.shipmentIds, ['570200000']);
  assert.equal(order.items[0].title, 'display boosters Écarlate');
});

test('catalogue : la deuxieme synchronisation ne relit que les deux listes', async () => {
  const { catalog } = await makeCatalog();
  await catalog.sync();
  const second = await catalog.sync();
  assert.equal(second.requests, 2);
  assert.equal(second.joined, 0);
  assert.equal(second.itemized, 0);
});

test('catalogue : un colis modifie est rejoint a nouveau', async () => {
  const data = dataset();
  const { catalog } = await makeCatalog({ data });
  await catalog.sync();
  // Une commande rejoint le colis : Whatnot fait avancer updated_at.
  data.shipments[570000001].updated_at = '2026-12-20T22:00:00.000Z';
  data.shipmentItems[570000001].push({
    ...data.shipmentItems[570000001][0],
    id: '999',
    order_id: '1700000001',
    order_item_id: '1668290930',
  });
  const report = await catalog.sync();
  assert.equal(report.joined, 1);
  assert.ok(catalog.find('1700000001').shipmentIds.includes('570000001'));
});

test('catalogue : le budget de requetes est respecte et la synchro converge', async () => {
  const { catalog } = await makeCatalog({ catalog: { requestBudget: 4 } });
  const first = await catalog.sync();
  assert.ok(first.requests <= 4, `${first.requests} requetes`);
  for (let i = 0; i < 6; i += 1) await catalog.sync();
  assert.equal(catalog.status().ordersWithItems, 5); // la commande annulee n'est pas detaillee
  assert.equal(catalog.find('1668280000').shipmentIds.length, 1);
});

test('catalogue : synchronisations concurrentes partagees', async () => {
  const { catalog, log } = await makeCatalog();
  const [a, b] = await Promise.all([catalog.sync(), catalog.sync()]);
  assert.equal(a, b);
  assert.equal(log.filter((e) => e.path.endsWith('/orders')).length, 1);
});

test('catalogue : survit a un redemarrage', async () => {
  const { catalog, client } = await makeCatalog();
  await catalog.sync();
  const reloaded = new Catalog({ client, dataDir: path.dirname(catalog.file) });
  await reloaded.load();
  assert.equal(reloaded.orders.size, 6);
  assert.equal(reloaded.find('Aa1Bb2Cc3Dd4Ee5Ff6Gg7H').id, '1700000001');
  assert.equal(reloaded.contextFor('1700000004').trackingNumber, '8J00000000017');
});

test('catalogue : une panne de l\'API conserve le dernier etat connu', async () => {
  const data = dataset();
  const dataDir = await tempDir();
  const good = new Catalog({ client: makeClient({ data }).client, dataDir });
  await good.sync();

  const broken = new Catalog({
    client: makeClient({ failTimes: 99, failStatus: 500, client: { maxRetries: 0 } }).client,
    dataDir,
  });
  await broken.load();
  const report = await broken.sync();
  assert.match(report.error, /HTTP 500/);
  assert.equal(broken.orders.size, 6);
  assert.match(broken.status().lastSyncError, /HTTP 500/);
});

test('catalogue : retrouve une commande par numero ou par identifiant d\'URL', async () => {
  const { catalog } = await makeCatalog();
  await catalog.sync();
  assert.equal(catalog.find('1700000002').id, '1700000002');
  assert.equal(catalog.find('Hh8Ii9Jj1Kk2Ll3Mm4Nn5P').id, '1700000002');
  assert.equal(catalog.find('inconnu'), null);
  assert.equal(catalog.find(''), null);
});

test('catalogue : va chercher a l\'API une commande hors de la fenetre', async () => {
  const { catalog, log } = await makeCatalog({ catalog: { window: 50 } });
  // Catalogue vide : la commande n'est pas encore connue.
  const order = await catalog.fetch('1668280000');
  assert.equal(order.id, '1668280000');
  assert.ok(log.some((e) => e.path.endsWith('/orders/1668280000')));
  assert.equal(await catalog.fetch('424242424'), null); // 404 -> null, pas d'exception
  assert.equal(await catalog.fetch('pas-un-id'), null); // pas d'appel pour un non-identifiant
});

test('catalogue : contexte d\'une commande expediee en point relais', async () => {
  const { catalog } = await makeCatalog();
  await catalog.sync();
  const c = catalog.contextFor('1668280000');
  assert.equal(c.fulfillment, 'shipped');
  assert.equal(c.carrier, 'Mondial Relay');
  assert.equal(c.trackingNumber, '31234567');
  assert.match(c.trackingUrl, /mondialrelay\.fr.*31234567/);
  assert.equal(c.deliveryKind, 'pickup_point');
  assert.equal(c.shipByDate, ''); // plus de date limite une fois parti
});

test('catalogue : contexte d\'une commande pas encore partie', async () => {
  const { catalog } = await makeCatalog();
  await catalog.sync();
  const c = catalog.contextFor('1700000002');
  assert.equal(c.fulfillment, 'pending');
  assert.equal(c.trackingNumber, '');
  assert.equal(c.trackingUrl, '');
  assert.equal(c.shipByDate, 'lundi 21 décembre');
  assert.equal(c.siblingOrders, 1); // regroupee avec 1700000003
});

test('catalogue : contexte d\'une commande livree et d\'une commande annulee', async () => {
  const { catalog } = await makeCatalog();
  await catalog.sync();
  assert.equal(catalog.contextFor('1700000004').fulfillment, 'delivered');
  assert.equal(catalog.contextFor('1668270000').fulfillment, 'cancelled');
});

test('catalogue : commande sans colis attribue', async () => {
  const { catalog } = await makeCatalog();
  await catalog.sync();
  const c = catalog.contextFor('1700000001');
  assert.equal(c.fulfillment, 'pending');
  assert.equal(c.carrier, '');
  assert.equal(c.shipByDate, '');
});

test('catalogue : commande repartie sur deux colis -> aucun suivi choisi au hasard', async () => {
  const data = dataset();
  data.orderItems[1668280000].push({
    ...data.orderItems[1668280000][0],
    id: '1668279001',
    shipment_id: '44000001',
  });
  const { catalog } = await makeCatalog({ data });
  await catalog.sync();
  const c = catalog.contextFor('1668280000');
  assert.equal(c.multipleShipments, true);
  assert.equal(c.trackingNumber, '');
  assert.equal(c.shipments.length, 2);
});

test('catalogue : commandes voyageant dans le meme colis', async () => {
  const { catalog } = await makeCatalog();
  await catalog.sync();
  assert.deepEqual(catalog.siblings('1700000002'), ['1700000003']);
  assert.deepEqual(catalog.siblings('1668280000'), []);
});

test('catalogue : rafraichit un colis en route, pas un colis livre', async () => {
  const data = dataset();
  let now = Date.parse('2026-12-21T10:00:00Z');
  const { catalog, log } = await makeCatalog({ data, catalog: { now: () => now, freshMs: 60000 } });
  await catalog.sync();

  // Le transporteur a livre entre-temps.
  data.shipments[570200000].status = 'delivered';
  now += 5 * 60000;
  log.length = 0;

  await catalog.ensureDetails('1668280000');
  assert.equal(log.filter((e) => e.path.endsWith('/shipments/570200000')).length, 1);
  assert.equal(catalog.contextFor('1668280000').fulfillment, 'delivered');

  log.length = 0;
  now += 60 * 60000;
  await catalog.ensureDetails('1668280000'); // livre : etat definitif
  await catalog.ensureDetails('1700000004');
  assert.equal(log.length, 0);
});

test('catalogue : ne rafraichit pas un colis lu a l\'instant', async () => {
  const { catalog, log } = await makeCatalog();
  await catalog.sync();
  log.length = 0;
  await catalog.ensureDetails('1668280000');
  assert.equal(log.length, 0);
});

test('catalogue : propose des commandes d\'apres l\'article decrit', async () => {
  const { catalog } = await makeCatalog({ catalog: { now: () => Date.parse('2026-12-21T10:00:00Z') } });
  await catalog.sync();
  const found = catalog.candidatesByTitle('Bonjour, mon bol Pokemon est arrivé cassé');
  assert.deepEqual(found.map((c) => c.reference), ['1700000002']);
  assert.equal(found[0].score, 1);
  assert.deepEqual(catalog.candidatesByTitle('ou est mon colis ?'), []);
});

test('catalogue : les propositions ignorent les commandes trop anciennes', async () => {
  const { catalog } = await makeCatalog({ catalog: { now: () => Date.parse('2027-06-01T00:00:00Z') } });
  await catalog.sync();
  assert.deepEqual(catalog.candidatesByTitle('mon bol pokemon'), []);
});

test('catalogue : signale que l\'identite acheteur n\'est pas renvoyee', async () => {
  const { catalog } = await makeCatalog();
  await catalog.sync();
  assert.equal(catalog.status().buyerIdentityAvailable, false);
  assert.deepEqual(catalog.ordersForBuyer('marie_lecoq'), []);
});

test('catalogue : exploite l\'acheteur des que l\'API le renvoie', async () => {
  const data = dataset();
  data.orders.find((o) => o.id === '1668280000').buyer = { id: '77', username: 'Marie_Lecoq', display_name: 'Marie' };
  const { catalog } = await makeCatalog({ data });
  await catalog.sync();
  assert.equal(catalog.status().buyerIdentityAvailable, true);
  assert.deepEqual(catalog.ordersForBuyer('@marie_lecoq').map((o) => o.id), ['1668280000']);
});

test('catalogue : non configure, la synchronisation est ignoree', async () => {
  const catalog = new Catalog({ client: new WhatnotClient({}), dataDir: await tempDir() });
  assert.equal(catalog.configured, false);
  assert.deepEqual(await catalog.sync(), { skipped: 'non configure' });
});

// =================================================================== liens

test('liens : rattachement, normalisation du pseudo, idempotence, persistance', async () => {
  const dataDir = await tempDir();
  const links = new Links({ dataDir });
  assert.equal(await links.link('@Marie_Lecoq', '1668280000'), true);
  assert.equal(await links.link('marie_lecoq', '1668280000'), false);
  assert.deepEqual(links.ordersFor('MARIE_LECOQ'), ['1668280000']);

  const reloaded = new Links({ dataDir });
  await reloaded.load();
  assert.deepEqual(reloaded.ordersFor('marie_lecoq'), ['1668280000']);
  assert.equal(reloaded.size, 1);

  await reloaded.unlink('marie_lecoq', '1668280000');
  assert.deepEqual(reloaded.ordersFor('marie_lecoq'), []);
});

test('liens : pseudo ou commande manquants refuses', async () => {
  const links = new Links({ dataDir: await tempDir() });
  await assert.rejects(() => links.link('', '1'), /requis/);
  await assert.rejects(() => links.link('marie', ''), /requis/);
});

// ============================================================ rapprochement

async function resolver(options = {}) {
  const { catalog } = await makeCatalog({
    catalog: { now: () => Date.parse('2026-12-21T10:00:00Z') },
    ...options,
  });
  await catalog.sync();
  const links = new Links({ dataDir: await tempDir() });
  return {
    catalog,
    links,
    resolve: (query) => resolveOrder({ catalog, links, csvLookupAll: options.csv, ...query }),
  };
}

test('rapprochement : rien de connu -> pas de commande', async () => {
  const { resolve } = await resolver();
  const { order, candidates } = await resolve({ customerName: 'inconnu', text: 'Bonjour, ou est mon colis ?' });
  assert.deepEqual(order, {});
  assert.deepEqual(candidates, []);
});

test('rapprochement : article decrit -> propositions, jamais de choix', async () => {
  const { resolve } = await resolver();
  const { order, candidates } = await resolve({ customerName: 'inconnu', text: 'mon bol pokemon est casse' });
  assert.deepEqual(order, {});
  assert.equal(candidates[0].reference, '1700000002');
});

test('rapprochement : numero cite -> commande trouvee mais NON verifiee', async () => {
  const { resolve } = await resolver();
  const { order } = await resolve({ customerName: 'inconnu', text: 'Ou en est la commande 1668280000 ?' });
  assert.equal(order.reference, '1668280000');
  assert.equal(order.matchedBy, 'reference');
  assert.equal(order.verified, false);
});

test('rapprochement : lien du dashboard colle par le client', async () => {
  const { resolve } = await resolver();
  const { order } = await resolve({
    customerName: 'inconnu',
    text: 'https://www.whatnot.com/dashboard/orders/Zz9yX8wV7uT6sR5qP4oN3m',
  });
  assert.equal(order.reference, '1668280000');
  assert.equal(order.verified, false);
});

test('rapprochement : reference fournie par le classifieur', async () => {
  const { resolve } = await resolver();
  const { order } = await resolve({ customerName: 'inconnu', text: 'ma commande svp', citedReference: '1668280000' });
  assert.equal(order.reference, '1668280000');
});

test('rapprochement : commande rattachee par un salarie -> verifiee', async () => {
  const { resolve, links } = await resolver();
  await links.link('marie_lecoq', '1668280000');
  const { order } = await resolve({ customerName: '@Marie_Lecoq', text: 'Bonjour, ou est mon colis ?' });
  assert.equal(order.reference, '1668280000');
  assert.equal(order.matchedBy, 'link');
  assert.equal(order.verified, true);
  assert.equal(order.trackingNumber, '31234567');
});

test('rapprochement : numero cite ET rattache -> verifie', async () => {
  const { resolve, links } = await resolver();
  await links.link('marie_lecoq', '1668280000');
  const { order } = await resolve({ customerName: 'marie_lecoq', text: 'commande 1668280000' });
  assert.equal(order.verified, true);
  assert.equal(order.matchedBy, 'link');
});

test('rapprochement : un numero cite qui n\'est pas au client ne remplace pas sa commande', async () => {
  // Marie est rattachee a une commande ; elle cite le numero d'une autre.
  // On ne lui sert pas la commande d'autrui : on reste sur la sienne.
  const { resolve, links } = await resolver();
  await links.link('marie_lecoq', '1668280000');
  const { order } = await resolve({ customerName: 'marie_lecoq', text: 'et la commande 1700000004 ?' });
  assert.equal(order.reference, '1668280000');
  assert.equal(order.verified, true);
});

test('rapprochement : le lien s\'etend aux commandes du meme colis', async () => {
  const { resolve, links } = await resolver();
  await links.link('thomas', '1700000002');
  // Il cite l'autre commande du colis : elle est a lui aussi.
  const { order } = await resolve({ customerName: 'thomas', text: 'et la 1700000003 ?' });
  assert.equal(order.reference, '1700000003');
  assert.equal(order.verified, true);
  assert.equal(order.ambiguous, undefined);
});

test('rapprochement : deux commandes du meme colis ne sont pas ambigues', async () => {
  const { resolve, links } = await resolver();
  await links.link('thomas', '1700000002');
  const { order } = await resolve({ customerName: 'thomas', text: 'des nouvelles ?' });
  assert.equal(order.verified, true);
  assert.equal(order.ambiguous, false);
});

test('rapprochement : deux colis en cours -> ambigu', async () => {
  const { resolve, links } = await resolver();
  await links.link('thomas', '1700000002'); // en preparation
  await links.link('thomas', '1668280000'); // en route, autre colis
  const { order } = await resolve({ customerName: 'thomas', text: 'ou est mon colis ?' });
  assert.equal(order.verified, true);
  assert.equal(order.ambiguous, true);
  assert.equal(order.reference, '1700000002'); // la plus recente est proposee
});

test('rapprochement : une commande livree ancienne ne cree pas d\'ambiguite', async () => {
  const { resolve, links } = await resolver();
  await links.link('thomas', '1668280000'); // en route
  await links.link('thomas', '1700000004'); // livree
  const { order } = await resolve({ customerName: 'thomas', text: 'ou est mon colis ?' });
  assert.equal(order.reference, '1668280000');
  assert.equal(order.ambiguous, false);
});

test('rapprochement : l\'export CSV donne l\'identite, l\'API le suivi a jour', async () => {
  const csv = async ({ customerName }) =>
    customerName === 'marie_lecoq' ? [{ reference: '1668280000', buyer: 'marie_lecoq', carrier: 'ancien' }] : [];
  const { resolve } = await resolver({ csv });
  const { order } = await resolve({ customerName: 'marie_lecoq', text: 'ou est mon colis ?' });
  assert.equal(order.matchedBy, 'csv');
  assert.equal(order.verified, true);
  assert.equal(order.source, 'whatnot_api');
  assert.equal(order.carrier, 'Mondial Relay'); // la donnee fraiche de l'API prime
});

test('rapprochement : commande du CSV absente de l\'API -> on garde le CSV', async () => {
  const csv = async () => [{ reference: 'WN-ANCIEN', buyer: 'paul', carrier: 'Colissimo', trackingNumber: '6A1' }];
  const { resolve } = await resolver({ csv });
  const { order } = await resolve({ customerName: 'paul', text: 'bonjour' });
  assert.equal(order.reference, 'WN-ANCIEN');
  assert.equal(order.source, 'csv');
  assert.equal(order.verified, true);
});

test('rapprochement : acheteur renvoye par l\'API -> verifie sans intervention', async () => {
  const data = dataset();
  data.orders.find((o) => o.id === '1668280000').buyer = { id: '77', username: 'marie_lecoq' };
  const { resolve } = await resolver({ data });
  const { order } = await resolve({ customerName: 'Marie_Lecoq', text: 'ou est mon colis ?' });
  assert.equal(order.matchedBy, 'buyer');
  assert.equal(order.verified, true);
});

test('rapprochement : sans jeton API, repli sur l\'export CSV seul', async () => {
  const catalog = new Catalog({ client: new WhatnotClient({}), dataDir: await tempDir() });
  const { order } = await resolveOrder({
    customerName: 'paul',
    catalog,
    csvLookupAll: async () => [{ reference: 'WN-1', carrier: 'Colissimo' }],
  });
  assert.equal(order.reference, 'WN-1');
  assert.equal(order.matchedBy, 'csv');
});

// ================================================= regles de la boutique

import { readFile, readdir } from 'node:fs/promises';
import { DEFAULT_BASE_URL } from '../server/whatnot.js';
import { whatnotEnv } from '../server/config.js';
import { identityKey } from '../server/identity.js';
import { redact } from '../core/redact.js';

test('lecture seule : toute methode autre que GET est refusee sans appel reseau', async () => {
  const { client, log } = makeClient();
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
    await assert.rejects(() => client.request('/orders/1', { method }), /Lecture seule/);
  }
  assert.equal(log.length, 0);
});

test('lecture seule : le client n\'expose aucune operation d\'ecriture', () => {
  const methods = Object.getOwnPropertyNames(WhatnotClient.prototype);
  const writes = methods.filter((m) => /^(create|update|delete|cancel|add|set|adjust|generate|request[A-Z])/.test(m));
  assert.deepEqual(writes, []);
});

test('lecture seule : chaque appel reellement emis est un GET', async () => {
  const { catalog, log } = await makeCatalog();
  await catalog.sync();
  await catalog.ensureDetails('1668280000');
  assert.ok(log.length > 5);
  assert.ok(log.every((entry) => entry.init.method === 'GET' && entry.init.body === undefined));
});

test('connexion : adresse REST v2 par defaut, cle lue dans WHATNOT_API_KEY', () => {
  assert.equal(DEFAULT_BASE_URL, 'https://api.whatnot.com/seller-api/rest/v2');
  assert.equal(whatnotEnv({ WHATNOT_API_KEY: 'k' }).token, 'k');
  assert.equal(whatnotEnv({}).token, '');
});

test('donnees acheteur : rien n\'est ecrit sur disque, meme si l\'API en renvoie', async () => {
  const data = dataset();
  // L'API se met a tout renvoyer : pseudo, nom, e-mail, adresse.
  for (const order of data.orders) {
    order.buyer = { id: '77', username: 'marie_lecoq', display_name: 'Marie Lecoq', email: 'marie@exemple.fr' };
  }
  for (const shipment of Object.values(data.shipments)) {
    shipment.recipient = { full_name: 'Marie Lecoq', address: { line1: '12 rue des Lilas', city: 'Lyon', postal_code: '69003' }, phone: '0612345678' };
  }
  const { catalog } = await makeCatalog({ data });
  await catalog.sync();
  const links = new Links({ dataDir: path.dirname(catalog.file) });
  await links.link('marie_lecoq', '1668280000');

  // Le rapprochement fonctionne toujours…
  assert.equal(catalog.ordersForBuyer('@Marie_Lecoq').length, data.orders.length);
  assert.deepEqual(links.ordersFor('MARIE_LECOQ'), ['1668280000']);

  // …et aucun fichier ne contient la moindre donnee acheteur.
  const dir = path.dirname(catalog.file);
  for (const file of await readdir(dir)) {
    const content = await readFile(path.join(dir, file), 'utf8');
    assert.doesNotMatch(content, /marie|lecoq|lilas|lyon|69003|exemple\.fr|0612345678/i, `donnee acheteur dans ${file}`);
  }
  // Ni le contexte servi au SAV.
  assert.doesNotMatch(JSON.stringify(catalog.contextFor('1668280000')), /marie|lecoq|lilas/i);
});

test('empreinte : stable, insensible a la casse et au @, propre a l\'installation', async () => {
  const a = await tempDir();
  const b = await tempDir();
  assert.equal(identityKey('@Marie_Lecoq', a), identityKey('marie_lecoq', a));
  assert.notEqual(identityKey('marie_lecoq', a), identityKey('paul', a));
  assert.notEqual(identityKey('marie_lecoq', a), identityKey('marie_lecoq', b)); // sel different
  assert.equal(identityKey('', a), '');
  assert.doesNotMatch(identityKey('marie_lecoq', a), /marie/);
});

test('masquage : e-mail et telephone retires, numeros de suivi et de commande conserves', () => {
  const { text, redacted } = redact('Ecrivez-moi a marie.lecoq@exemple.fr ou au 06 12 34 56 78 / +33 6 12 34 56 78');
  assert.doesNotMatch(text, /exemple\.fr|12 34 56 78/);
  assert.ok(redacted.includes('email') && redacted.includes('phone'));
  const kept = 'Suivi 8J01234567890, commande 1700000002, colis 31234567';
  assert.equal(redact(kept).text, kept);
});
