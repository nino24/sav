#!/usr/bin/env node
/**
 * Diagnostic de la connexion a l'API Whatnot.
 *
 * A lancer en premier, sur le poste ou tourne le relais :
 *
 *   npm run whatnot:check
 *
 * Il repond a quatre questions, dans l'ordre ou elles bloquent :
 *   1. le jeton est-il accepte ?
 *   2. chaque ressource repond-elle au chemin attendu ?
 *   3. l'API renvoie-t-elle l'identite de l'acheteur ? (elle conditionne le
 *      rapprochement automatique client <-> commande)
 *   4. a quoi ressemble une commande une fois reconstituee ?
 *
 * Lecture seule : aucun appel ne modifie quoi que ce soit dans la boutique, et
 * aucune donnee acheteur n'est affichee — le script dit seulement SI l'API en
 * renvoie, jamais lesquelles.
 */

import { WhatnotClient, DEFAULT_BASE_URL, DEFAULT_PATHS } from '../server/whatnot.js';
import { whatnotEnv } from '../server/config.js';
import {
  normalizeOrder,
  normalizeItem,
  normalizeShipment,
  buildOrderContext,
} from '../core/order-context.js';

try {
  process.loadEnvFile?.('.env');
} catch {
  /* pas de .env */
}

const OK = '\x1b[32m✓\x1b[0m';
const KO = '\x1b[31m✗\x1b[0m';
const WARN = '\x1b[33m!\x1b[0m';

const env = whatnotEnv();
const client = new WhatnotClient(env);
let failures = 0;

function line(mark, label, detail = '') {
  console.log(`  ${mark} ${label}${detail ? `  ${detail}` : ''}`);
}

async function probe(label, fn) {
  try {
    const value = await fn();
    return { ok: true, value };
  } catch (err) {
    failures += 1;
    line(KO, label, err.status ? `HTTP ${err.status}` : err.message);
    return { ok: false, error: err };
  }
}

console.log('\nConnexion');
console.log(`  adresse : ${client.baseUrl}${env.baseUrl ? '' : '   (valeur par defaut)'}`);
console.log(`  en-tete : ${client.authHeader}: ${client.authScheme ? `${client.authScheme} ` : ''}<jeton>`);

if (!client.configured) {
  line(KO, 'WHATNOT_API_KEY absente de l\'environnement');
  console.log('\n  Definissez-la dans le shell, jamais dans un fichier du projet :');
  console.log('    export WHATNOT_API_KEY=...   (cle en lecture seule)\n');
  process.exit(1);
}

// ---------------------------------------------------------------- 1. jeton
console.log('\n1. Authentification');
const me = await probe('compte', () => client.me());
if (me.ok) {
  line(OK, 'compte', `${me.value.username} (${me.value.country_code}, ${me.value.seller_currency})`);
} else {
  const status = me.error.status;
  if (status === 401 || status === 403) {
    console.log('\n  Le jeton est refuse. Verifiez sa valeur, sa date d\'expiration et, si');
    console.log('  l\'API attend une cle nue, essayez WHATNOT_API_AUTH_SCHEME= (vide) ou');
    console.log('  WHATNOT_API_AUTH_HEADER=x-api-key.');
  } else if (status === 404) {
    console.log(`\n  Le chemin « ${client.paths.me} » n'existe pas a cette adresse. Comparez`);
    console.log('  WHATNOT_API_BASE_URL avec l\'URL de base de la documentation Whatnot.');
    console.log(`  Defaut actuel : ${DEFAULT_BASE_URL}`);
  } else {
    console.log('\n  L\'API est injoignable depuis ce poste (reseau, proxy, pare-feu ?).');
  }
  process.exit(1);
}

// ----------------------------------------------------------- 2. ressources
console.log('\n2. Ressources');
const orders = await probe('commandes', () => client.listOrders({ limit: 20, maxItems: 20 }));
if (orders.ok) line(OK, 'commandes', `${orders.value.length} lue(s)  [${client.paths.orders}]`);

const shipments = await probe('colis', () => client.listShipments({ limit: 20, maxItems: 20 }));
if (shipments.ok) line(OK, 'colis', `${shipments.value.length} lu(s)  [${client.paths.shipments}]`);

let items = { ok: false };
if (orders.ok && orders.value[0]) {
  items = await probe('articles d\'une commande', () => client.listOrderItems(orders.value[0].id, { limit: 10 }));
  if (items.ok) line(OK, 'articles d\'une commande', `${items.value.length} article(s)`);
}

let shipmentItems = { ok: false };
if (shipments.ok && shipments.value[0]) {
  shipmentItems = await probe('articles d\'un colis', () =>
    client.listShipmentItems(shipments.value[0].id, { limit: 10 }),
  );
  if (shipmentItems.ok) line(OK, 'articles d\'un colis', `${shipmentItems.value.length} ligne(s)`);
}

if (failures > 0) {
  console.log('\n  Une ressource ne repond pas au chemin attendu. Les chemins se surchargent');
  console.log('  un par un, sans toucher au code :');
  console.log(`    WHATNOT_API_PATHS='${JSON.stringify({ orders: DEFAULT_PATHS.orders, orderItems: DEFAULT_PATHS.orderItems })}'`);
  console.log(`  Chemins par defaut : ${JSON.stringify(DEFAULT_PATHS)}`);
}

// ------------------------------------------------------------- 3. identite
console.log('\n3. Identite de l\'acheteur');
const withBuyer = orders.ok ? orders.value.filter((o) => o.buyer).length : 0;
const withRecipient = shipments.ok ? shipments.value.filter((s) => s.recipient).length : 0;
if (withBuyer || withRecipient) {
  line(OK, 'renvoyee par l\'API', `acheteur sur ${withBuyer} commande(s), destinataire sur ${withRecipient} colis`);
  console.log('     Le rapprochement client <-> commande sera automatique.');
} else {
  line(WARN, 'non renvoyee', '`buyer` et `recipient` sont vides sur tout l\'echantillon');
  console.log('     Consequence : le relais ne peut pas savoir seul a quel client appartient');
  console.log('     une commande. Trois facons de combler le manque, cumulables :');
  console.log('       a. verifier les permissions de l\'application cote Whatnot (un droit');
  console.log('          « donnees acheteur » peut etre a activer) ;');
  console.log('       b. deposer l\'export de commandes du dashboard dans data/orders.csv :');
  console.log('          il contient le pseudo de l\'acheteur, l\'API apporte le suivi a jour ;');
  console.log('       c. laisser les salaries rattacher la commande d\'un clic dans le panneau.');
}

// ---------------------------------------------------------------- 4. apercu
console.log('\n4. Apercu d\'une commande reconstituee');
if (orders.ok && shipments.ok && shipmentItems.ok && shipments.value[0]) {
  // On part d'un colis qui a un numero de suivi s'il y en a un : c'est le cas
  // le plus parlant.
  const rawShipment = shipments.value.find((s) => s.tracking?.tracking_code) || shipments.value[0];
  const joined = await probe('jointure colis -> commande', () =>
    client.listShipmentItems(rawShipment.id, { limit: 10 }),
  );
  const orderId = joined.ok ? joined.value[0]?.order_id : null;
  if (orderId) {
    const rawOrder = await probe('commande', () => client.getOrder(orderId));
    const rawItems = await probe('articles', () => client.listOrderItems(orderId, { limit: 10 }));
    if (rawOrder.ok && rawItems.ok) {
      const context = buildOrderContext({
        order: normalizeOrder(rawOrder.value),
        items: rawItems.value.map(normalizeItem),
        shipments: [normalizeShipment(rawShipment)],
        siblingOrders: new Set(joined.value.map((i) => i.order_id)).size - 1,
      });
      console.log(`     commande      #${context.reference}`);
      console.log(`     articles      ${context.items || '(aucun)'}`);
      console.log(`     montant       ${context.totalAmount} ${context.currency}`);
      console.log(`     avancement    ${context.fulfillment}  (statut colis : ${context.shipmentStatus || '—'})`);
      console.log(`     transporteur  ${context.carrier || '—'} ${context.deliveryMode}`);
      console.log(`     suivi         ${context.trackingNumber || '— pas encore de numero'}`);
      if (context.trackingUrl) console.log(`     lien          ${context.trackingUrl}`);
      if (context.shipByDate) console.log(`     a expedier    au plus tard ${context.shipByDate}`);
      if (context.siblingOrders) console.log(`     regroupement  avec ${context.siblingOrders} autre(s) commande(s)`);
      if (context.trackingNumber && !context.trackingUrl) {
        line(WARN, `aucun lien de suivi connu pour « ${context.carrierCode} »`, 'a ajouter dans core/carriers.js');
      }
    }
  } else {
    line(WARN, 'aucun colis relie a une commande dans l\'echantillon');
  }
}

console.log(
  `\nQuota : ${client.stats.requests} requete(s) envoyee(s), ${client.stats.rateLimited} refus pour debit, ` +
    `intervalle retenu ${client.limiter.intervalMs} ms.`,
);
console.log(failures ? `\n${failures} verification(s) en echec.\n` : '\nTout repond. Lancez le relais : npm start\n');
process.exit(failures ? 1 : 0);
