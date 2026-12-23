/**
 * Catalogue local des commandes et expeditions Whatnot.
 *
 * Pourquoi un index local plutot que des appels a la volee : l'API est limitee
 * a 2 requetes par seconde, et reconstituer « commande -> articles ->
 * expedition -> suivi » en coute 3 a 4. Le SAV lit donc ce catalogue, tenu a
 * jour en arriere-plan, et ne fait un appel direct que pour rafraichir le suivi
 * d'un colis en cours d'acheminement au moment ou un client en parle.
 *
 * Chaque synchronisation a un BUDGET de requetes. Un vendeur en live produit
 * des centaines de commandes par soiree : sans budget, la premiere
 * synchronisation monopoliserait le quota pendant plusieurs minutes. Avec, elle
 * avance par tranches et converge sur quelques cycles, du plus recent au plus
 * ancien.
 *
 * Le rapprochement commande <-> expedition arrive par deux chemins :
 *  - les articles d'une expedition (1 requete par COLIS, donc tres rentable en
 *    cas de regroupement : un colis porte souvent plusieurs commandes) ;
 *  - les articles d'une commande (1 requete par commande, donne aussi les
 *    titres des articles).
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import path from 'node:path';
import {
  normalizeOrder,
  normalizeItem,
  normalizeShipment,
  buildOrderContext,
  fulfillmentOf,
  FULFILLMENT,
} from '../core/order-context.js';
import { buyerUsernameOf } from '../core/order-context.js';
import { titleMatchScore } from '../core/references.js';
import { identityKey, normalizeUsername } from './identity.js';

const FILE_VERSION = 1;

export class Catalog {
  /**
   * @param {object} options
   * @param {import('./whatnot.js').WhatnotClient} options.client
   * @param {string} options.dataDir
   * @param {string} [options.timeZone]
   * @param {number} [options.window]         commandes/expeditions recentes relues a chaque cycle
   * @param {number} [options.requestBudget]  requetes maximum par synchronisation
   * @param {number} [options.freshMs]        age au-dela duquel un suivi en cours est rafraichi a la demande
   * @param {() => number} [options.now]
   */
  constructor({ client, dataDir, timeZone = 'Europe/Paris', window = 500, requestBudget = 240, freshMs = 120000, now = Date.now }) {
    this.client = client;
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'catalog.json');
    this.timeZone = timeZone;
    this.window = window;
    this.requestBudget = requestBudget;
    this.freshMs = freshMs;
    this.now = now;

    /** @type {Map<string, object>} */
    this.orders = new Map();
    /** @type {Map<string, object>} */
    this.shipments = new Map();
    /** @type {Map<string, string>} slug dashboard -> id de commande */
    this.slugs = new Map();
    this.meta = {
      account: null,
      lastSyncAt: null,
      lastSyncError: null,
      lastSyncRequests: 0,
      buyerFieldSeen: false,
      recipientFieldSeen: false,
    };
    this.syncing = null;
  }

  get configured() {
    return Boolean(this.client?.configured);
  }

  // ------------------------------------------------------------ persistance

  async load() {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      if (saved.version !== FILE_VERSION) return;
      for (const o of saved.orders || []) this.putOrder(o);
      for (const s of saved.shipments || []) this.shipments.set(s.id, s);
      this.meta = { ...this.meta, ...saved.meta };
    } catch {
      // Premier demarrage ou fichier illisible : on repart d'un catalogue vide,
      // la synchronisation le reconstruira.
    }
  }

  async save() {
    await mkdir(path.dirname(this.file), { recursive: true });
    const payload = JSON.stringify({
      version: FILE_VERSION,
      meta: this.meta,
      orders: [...this.orders.values()],
      shipments: [...this.shipments.values()],
    });
    // Ecriture atomique : un arret en cours d'ecriture ne corrompt pas le cache.
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, payload);
    await rename(tmp, this.file);
  }

  putOrder(order) {
    this.orders.set(order.id, order);
    if (order.slug) this.slugs.set(order.slug, order.id);
  }

  // -------------------------------------------------------- synchronisation

  /** Une seule synchronisation a la fois ; les appels concurrents la partagent. */
  sync() {
    if (!this.configured) return Promise.resolve({ skipped: 'non configure' });
    if (!this.syncing) {
      this.syncing = this.runSync().finally(() => {
        this.syncing = null;
      });
    }
    return this.syncing;
  }

  async runSync() {
    const startedRequests = this.client.stats.requests;
    const spent = () => this.client.stats.requests - startedRequests;
    const left = () => this.requestBudget - spent();
    const report = { orders: 0, shipments: 0, joined: 0, itemized: 0, requests: 0 };

    try {
      if (!this.meta.account) {
        const me = await this.client.me();
        this.meta.account = { id: String(me.id), username: me.username, currency: me.seller_currency };
      }

      // 1. Commandes recentes : nouvelles + changements de statut.
      const rawOrders = await this.client.listOrders({ limit: 50, maxItems: this.window });
      for (const raw of rawOrders) {
        const fresh = normalizeOrder(raw);
        const known = this.orders.get(fresh.id);
        // De l'acheteur, on ne garde qu'une empreinte de son pseudo : assez
        // pour reconnaitre ses commandes, rien qui dise qui il est.
        const buyerKey = identityKey(buyerUsernameOf(raw.buyer), this.dataDir);
        if (buyerKey) this.meta.buyerFieldSeen = true;
        this.putOrder({
          items: [],
          itemsSyncedAt: null,
          shipmentIds: [],
          ...known,
          ...fresh,
          buyerKey: buyerKey || known?.buyerKey || '',
        });
        report.orders += 1;
      }

      // 2. Expeditions recentes : c'est la que vivent statut et numero de suivi.
      const rawShipments = await this.client.listShipments({ limit: 50, maxItems: this.window });
      for (const raw of rawShipments) {
        this.upsertShipment(raw);
        report.shipments += 1;
      }

      // 3. Jointure par colis, du plus recent au plus ancien.
      const dirty = [...this.shipments.values()]
        .filter((s) => s.joinedAtUpdate !== s.updatedAt)
        .sort(byNewest);
      for (const shipment of dirty) {
        if (left() <= 0) break;
        await this.joinShipment(shipment.id);
        report.joined += 1;
      }

      // 4. Budget restant : titres d'articles des commandes les plus recentes.
      const toItemize = [...this.orders.values()].filter((o) => this.needsItems(o)).sort(byNewest);
      for (const order of toItemize) {
        if (left() <= 0) break;
        await this.itemize(order.id);
        report.itemized += 1;
      }

      this.meta.lastSyncError = null;
    } catch (err) {
      // Une synchronisation ratee ne vide rien : le SAV continue sur le dernier
      // etat connu, et l'erreur est exposee dans /v1/whatnot.
      this.meta.lastSyncError = err.message;
      report.error = err.message;
    }

    report.requests = spent();
    this.meta.lastSyncAt = new Date(this.now()).toISOString();
    this.meta.lastSyncRequests = report.requests;
    await this.save();
    return report;
  }

  upsertShipment(raw) {
    const fresh = normalizeShipment(raw);
    const known = this.shipments.get(fresh.id);
    // Le destinataire (nom, adresse) n'est ni lu ni conserve : on note
    // seulement que l'API le fournit.
    if (raw.recipient) this.meta.recipientFieldSeen = true;
    const merged = { orderIds: [], joinedAtUpdate: null, ...known, ...fresh, syncedAt: this.now() };
    this.shipments.set(fresh.id, merged);
    return merged;
  }

  /** Lit les articles d'un colis et relie les commandes concernees. */
  async joinShipment(shipmentId) {
    const shipment = this.shipments.get(shipmentId);
    if (!shipment) return;
    const items = await this.client.listShipmentItems(shipmentId, { limit: 50, maxPages: 10 });
    const orderIds = [...new Set(items.map((i) => String(i.order_id)))];
    shipment.orderIds = orderIds;
    shipment.joinedAtUpdate = shipment.updatedAt;
    for (const orderId of orderIds) {
      const order = this.orders.get(orderId);
      if (order && !order.shipmentIds.includes(shipmentId)) order.shipmentIds.push(shipmentId);
    }
  }

  needsItems(order) {
    if (order.cancelledAt) return false;
    if (!order.itemsSyncedAt) return true;
    // Une commande modifiee depuis la derniere lecture peut avoir change de colis.
    return order.itemsAtUpdate !== order.updatedAt;
  }

  /** Lit les articles d'une commande : titres + rattachement aux colis. */
  async itemize(orderId) {
    const order = this.orders.get(orderId);
    if (!order) return;
    const raw = await this.client.listOrderItems(orderId, { limit: 50, maxPages: 5 });
    order.items = raw.map(normalizeItem);
    order.itemsSyncedAt = this.now();
    order.itemsAtUpdate = order.updatedAt;
    for (const item of order.items) {
      if (!item.shipmentId) continue;
      if (!order.shipmentIds.includes(item.shipmentId)) order.shipmentIds.push(item.shipmentId);
      const shipment = this.shipments.get(item.shipmentId);
      if (shipment && !shipment.orderIds.includes(orderId)) shipment.orderIds.push(orderId);
    }
  }

  // ----------------------------------------------------------------- lecture

  /**
   * Retrouve une commande par identifiant numerique ou identifiant d'URL.
   * @param {string} reference
   */
  find(reference) {
    if (!reference) return null;
    const ref = String(reference).trim();
    return this.orders.get(ref) || this.orders.get(this.slugs.get(ref)) || null;
  }

  /**
   * Comme `find`, mais va chercher la commande a l'API si elle est hors de la
   * fenetre synchronisee (commande ancienne citee par un client).
   */
  async fetch(reference) {
    const known = this.find(reference);
    if (known || !this.configured) return known;
    if (!/^[1-9]\d{0,18}$/.test(String(reference).trim())) return null;
    try {
      const raw = await this.client.getOrder(String(reference).trim());
      const fresh = normalizeOrder(raw);
      this.putOrder({
        items: [],
        itemsSyncedAt: null,
        shipmentIds: [],
        ...fresh,
        buyerKey: identityKey(buyerUsernameOf(raw.buyer), this.dataDir),
      });
      return this.orders.get(fresh.id);
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  /** Commandes dont l'acheteur porte ce pseudo — vide tant que l'API masque `buyer`. */
  ordersForBuyer(username) {
    const key = identityKey(username, this.dataDir);
    if (!key) return [];
    return [...this.orders.values()].filter((o) => o.buyerKey === key).sort(byNewest);
  }

  /** Autres commandes voyageant dans les memes colis. */
  siblings(orderId) {
    const order = this.orders.get(orderId);
    if (!order) return [];
    const ids = new Set();
    for (const shipmentId of order.shipmentIds) {
      for (const other of this.shipments.get(shipmentId)?.orderIds || []) {
        if (other !== orderId) ids.add(other);
      }
    }
    return [...ids];
  }

  /**
   * Complete une commande juste avant de s'en servir : articles manquants,
   * colis inconnus, et suivi rafraichi si le colis est encore en route.
   * Cout : 0 requete dans le cas courant, 3 au pire.
   * @param {string} orderId
   * @param {{force?: boolean}} [options] `force` relit le suivi meme s'il vient de l'etre
   */
  async ensureDetails(orderId, { force = false } = {}) {
    const order = this.orders.get(orderId);
    if (!order || !this.configured) return order;

    if (this.needsItems(order)) await this.itemize(orderId);

    // Articles des commandes du meme colis, pour pouvoir en donner le contenu
    // complet. Plafonne : un colis de 30 commandes ne doit pas couter 30 appels.
    const siblings = this.siblings(orderId)
      .map((id) => this.orders.get(id))
      .filter((o) => o && this.needsItems(o))
      .slice(0, 8);
    for (const sibling of siblings) {
      try {
        await this.itemize(sibling.id);
      } catch {
        // Contenu du colis incomplet : `parcelItems` restera vide, sans erreur.
        break;
      }
    }

    for (const shipmentId of order.shipmentIds) {
      const shipment = this.shipments.get(shipmentId);
      const terminal = shipment && /deliver|cancel/i.test(shipment.status);
      // `force` : un salarie vient de demander l'etat a l'instant.
      const stale = force || !shipment || this.now() - (shipment.syncedAt || 0) > this.freshMs;
      if (!shipment || (!terminal && stale)) {
        try {
          const updated = this.upsertShipment(await this.client.getShipment(shipmentId));
          if (!updated.orderIds.includes(orderId)) updated.orderIds.push(orderId);
        } catch (err) {
          // Un rafraichissement rate n'empeche pas de repondre avec l'etat connu.
          if (!shipment) throw err;
        }
      }
    }
    return order;
  }

  /** Contexte SAV d'une commande, a partir de l'etat actuel du catalogue. */
  contextFor(orderId) {
    const order = this.orders.get(orderId);
    if (!order) return null;
    const shipments = order.shipmentIds.map((id) => this.shipments.get(id)).filter(Boolean);
    return {
      ...buildOrderContext({
        order,
        items: order.items || [],
        shipments,
        siblingOrders: this.siblings(orderId).length,
        timeZone: this.timeZone,
      }),
      parcelItems: this.parcelItems(orderId),
    };
  }

  /**
   * Contenu complet du colis : les articles de cette commande ET des autres
   * commandes regroupees avec elle. C'est ce que le client a sous les yeux
   * quand il dit qu'un produit manque.
   *
   * Chaine vide si le contenu n'est pas connu EN ENTIER : annoncer une liste
   * partielle a un client qui signale un manque serait pire que ne rien dire.
   */
  parcelItems(orderId) {
    const order = this.orders.get(orderId);
    if (!order || order.shipmentIds.length !== 1) return '';
    const parcel = [order, ...this.siblings(orderId).map((id) => this.orders.get(id))];
    if (parcel.some((o) => !o || !o.itemsSyncedAt)) return '';
    const shipmentId = order.shipmentIds[0];
    const lines = [];
    for (const o of parcel) {
      for (const item of o.items) {
        // Un article parti dans un autre colis n'est pas dans celui-ci.
        if (item.shipmentId && item.shipmentId !== shipmentId) continue;
        if (item.title) lines.push(item.quantity > 1 ? `${item.quantity} × ${item.title}` : item.title);
      }
    }
    return lines.join(', ');
  }

  /** Etat d'avancement d'une commande connue. */
  fulfillment(orderId) {
    const order = this.orders.get(orderId);
    if (!order) return null;
    const shipments = order.shipmentIds.map((id) => this.shipments.get(id)).filter(Boolean);
    return fulfillmentOf(order, shipments.length === 1 ? shipments[0] : null);
  }

  /**
   * Commandes recentes dont un article ressemble a ce que decrit le client.
   * Ce sont des PROPOSITIONS pour le salarie : un titre comme « bol pokémon »
   * peut correspondre a dix acheteurs differents.
   */
  candidatesByTitle(message, { sinceDays = 45, limit = 5, minScore = 0.6 } = {}) {
    const since = this.now() - sinceDays * 86400000;
    const scored = [];
    for (const order of this.orders.values()) {
      if (order.cancelledAt) continue;
      if ((Date.parse(order.createdAt) || 0) < since) continue;
      let best = 0;
      for (const item of order.items || []) best = Math.max(best, titleMatchScore(item.title, message));
      if (best >= minScore) scored.push({ order, score: best });
    }
    return scored
      .sort((a, b) => b.score - a.score || byNewest(a.order, b.order))
      .slice(0, limit)
      .map(({ order, score }) => ({ ...this.contextFor(order.id), score: +score.toFixed(2) }));
  }

  status() {
    const orders = [...this.orders.values()];
    return {
      configured: this.configured,
      account: this.meta.account,
      orders: orders.length,
      ordersWithItems: orders.filter((o) => o.itemsSyncedAt).length,
      ordersLinkedToShipment: orders.filter((o) => o.shipmentIds.length).length,
      shipments: this.shipments.size,
      shipmentsWithTracking: [...this.shipments.values()].filter((s) => s.trackingCode).length,
      lastSyncAt: this.meta.lastSyncAt,
      lastSyncError: this.meta.lastSyncError,
      lastSyncRequests: this.meta.lastSyncRequests,
      syncing: Boolean(this.syncing),
      // Le point qui conditionne le rapprochement automatique client <-> commande.
      buyerIdentityAvailable: this.meta.buyerFieldSeen || this.meta.recipientFieldSeen,
      client: this.client?.stats || null,
    };
  }
}

function byNewest(a, b) {
  return (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0);
}

export { FULFILLMENT, normalizeUsername };
