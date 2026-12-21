/**
 * Rapprochement : quelle commande ce client evoque-t-il ?
 *
 * La reponse depend de ce qu'on SAIT, et le niveau de certitude est porte par
 * le resultat (`verified`) parce qu'il conditionne l'envoi automatique. Envoyer
 * un numero de suivi au mauvais client, c'est lui reveler ou et quand un autre
 * recoit son colis : on ne le fait donc que sur une identite etablie.
 *
 *   source     certitude   d'ou elle vient
 *   ---------  ----------  -------------------------------------------------
 *   buyer      verifiee    l'API renvoie l'acheteur et son pseudo correspond
 *   link       verifiee    un salarie a rattache ce pseudo a cette commande
 *   csv        verifiee    l'export du dashboard associe pseudo et commande
 *   reference  NON         le client cite un numero ; rien ne prouve que la
 *                          commande est la sienne (les identifiants sont
 *                          numeriques et se suivent)
 *   title      proposition un article ressemble a ce qu'il decrit
 *
 * `reference` et `title` ne declenchent jamais d'envoi automatique : la
 * commande est presentee au salarie, pre-remplie, et il confirme d'un clic —
 * ce qui cree un lien et rend les messages suivants automatisables.
 */

import { extractReferences } from '../core/references.js';
import { FULFILLMENT } from '../core/order-context.js';

/**
 * @param {object} params
 * @param {string} params.customerName pseudo lu dans la conversation
 * @param {string} [params.text]       messages du client (recherche de references)
 * @param {string} [params.citedReference] reference extraite par le classifieur
 * @param {import('./catalog.js').Catalog} [params.catalog]
 * @param {import('./links.js').Links} [params.links]
 * @param {(query: object) => Promise<object[]>} [params.csvLookupAll]
 * @returns {Promise<{order: object, candidates: object[]}>}
 */
export async function resolveOrder({ customerName, text = '', citedReference = '', catalog, links, csvLookupAll }) {
  const csvOrders = csvLookupAll ? await csvLookupAll({ customerName }) : [];
  const useCatalog = Boolean(catalog?.configured || catalog?.orders?.size);

  // Sans catalogue (pas de jeton API), on retombe sur l'export CSV seul.
  if (!useCatalog) {
    return {
      order: csvOrders[0] ? { ...csvOrders[0], source: 'csv', matchedBy: 'csv', verified: true } : {},
      candidates: [],
    };
  }

  // ---- 1. commandes dont l'appartenance au client est etablie
  /** @type {Map<string, string>} id de commande -> source */
  const verified = new Map();
  const add = (id, source) => {
    if (id && !verified.has(id)) verified.set(id, source);
  };

  for (const order of catalog.ordersForBuyer(customerName)) add(order.id, 'buyer');
  for (const id of links?.ordersFor(customerName) || []) {
    const order = await catalog.fetch(id);
    if (order) add(order.id, 'link');
  }
  for (const row of csvOrders) {
    const order = row.reference ? await catalog.fetch(row.reference) : null;
    if (order) add(order.id, 'csv');
  }
  // Un colis n'a qu'un destinataire : ses autres commandes sont au meme client.
  for (const [id, source] of [...verified]) {
    for (const sibling of catalog.siblings(id)) add(sibling, source);
  }

  // ---- 2. references citees par le client
  const cited = [];
  for (const ref of [citedReference, ...extractReferences(text)]) {
    if (!ref) continue;
    const order = await catalog.fetch(ref);
    if (order && !cited.includes(order.id)) cited.push(order.id);
  }

  // ---- 3. choix
  const citedAndVerified = cited.find((id) => verified.has(id));
  if (citedAndVerified) {
    return finish(catalog, citedAndVerified, { matchedBy: verified.get(citedAndVerified), verified: true });
  }

  if (verified.size > 0) {
    const pick = pickAmongVerified(catalog, [...verified.keys()]);
    return finish(catalog, pick.id, {
      matchedBy: verified.get(pick.id),
      verified: true,
      ambiguous: pick.ambiguous,
      otherOrders: pick.others,
    });
  }

  if (cited.length > 0) {
    return finish(catalog, cited[0], { matchedBy: 'reference', verified: false });
  }

  // Export CSV connu mais commande absente du catalogue : on garde le CSV.
  if (csvOrders[0]) {
    return {
      order: { ...csvOrders[0], source: 'csv', matchedBy: 'csv', verified: true },
      candidates: [],
    };
  }

  return { order: {}, candidates: catalog.candidatesByTitle(text) };
}

/**
 * Parmi plusieurs commandes du meme client, laquelle est « la » commande ?
 *
 * S'il n'a qu'un colis en cours, c'est celui-la. S'il en a plusieurs, on ne
 * devine pas : la plus recente est proposee, marquee ambigue, et le garde-fou
 * `ambiguous_orders` renvoie la conversation a un salarie.
 */
function pickAmongVerified(catalog, ids) {
  const entries = ids
    .map((id) => ({ id, order: catalog.find(id), state: catalog.fulfillment(id) }))
    .filter((e) => e.order)
    .sort((a, b) => (Date.parse(b.order.createdAt) || 0) - (Date.parse(a.order.createdAt) || 0));

  const active = entries.filter((e) => e.state === FULFILLMENT.PENDING || e.state === FULFILLMENT.SHIPPED);
  const pool = active.length ? active : entries;

  // Deux commandes du meme colis racontent la meme histoire : pas d'ambiguite.
  const groups = new Set(
    pool.map((e) => (e.order.shipmentIds.length ? e.order.shipmentIds.slice().sort().join('+') : `seule:${e.id}`)),
  );

  return {
    id: pool[0].id,
    ambiguous: groups.size > 1,
    others: pool.slice(1).map((e) => e.id),
  };
}

async function finish(catalog, orderId, flags) {
  await catalog.ensureDetails(orderId);
  return {
    order: { ...catalog.contextFor(orderId), ...flags },
    candidates: [],
  };
}
