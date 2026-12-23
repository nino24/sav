/**
 * Du brut de l'API Whatnot au contexte commande utilise par le SAV.
 *
 * Fonctions pures. Les formes d'entree sont celles observees sur l'API reelle :
 *   order         { id, url, status, buyer, amounts.total, created_at, cancelled_at, ... }
 *   order item    { id, order_id, purchased_item.title, quantity, shipment_id }
 *   shipment      { id, status, recipient, tracking.{carrier,service,tracking_code}, dropoff_due }
 *
 * Deux faits de terrain structurent ce fichier :
 *  - `buyer` et `recipient` reviennent `null` avec les droits actuels de
 *    l'application. S'ils sont un jour renseignes, on n'en retient QUE le
 *    pseudo, le temps d'en calculer une empreinte (voir server/identity.js) :
 *    regle de la boutique, aucune donnee acheteur — nom, adresse, e-mail —
 *    n'est conservee ni ecrite dans un fichier.
 *  - on ne connait pas l'enumeration complete des statuts. L'etat d'avancement
 *    est donc deduit de faits robustes (date d'annulation, presence d'un numero
 *    de suivi), le libelle de statut ne servant que d'indice supplementaire.
 */

import { carrierLabel, carrierTrackingUrl, serviceKind, serviceLabel } from './carriers.js';

export const FULFILLMENT = {
  PENDING: 'pending', // payee, pas encore remise au transporteur
  SHIPPED: 'shipped', // numero de suivi attribue
  DELIVERED: 'delivered',
  CANCELLED: 'cancelled',
};

// ------------------------------------------------------------ normalisation

/**
 * Pseudo d'un acheteur, quelle que soit la forme renvoyee par l'API.
 * C'est la seule chose qu'on lit d'un objet `buyer` : ni nom, ni adresse, ni
 * e-mail ne sortent de cette fonction. Chaine vide si absent.
 */
export function buyerUsernameOf(raw) {
  if (!raw || typeof raw !== 'object') return '';
  return String(raw.username || raw.user_name || raw.handle || '');
}

export function normalizeOrder(raw) {
  const total = raw?.amounts?.total;
  return {
    id: String(raw.id),
    url: raw.url || '',
    slug: slugFromUrl(raw.url),
    status: raw.status || '',
    failureReason: raw.failure_reason || null,
    showId: raw.show_id || null,
    transactionType: raw.transaction_type || '',
    totalAmount: total?.amount !== undefined ? Number(total.amount) : undefined,
    currency: total?.currency || '',
    createdAt: raw.created_at || '',
    updatedAt: raw.updated_at || '',
    cancelledAt: raw.cancelled_at || null,
  };
}

export function normalizeItem(raw) {
  return {
    id: String(raw.id),
    orderId: String(raw.order_id),
    title: raw.purchased_item?.title || '',
    sku: raw.purchased_item?.sku || '',
    quantity: Number(raw.quantity) || 1,
    shipmentId: raw.shipment_id ? String(raw.shipment_id) : null,
  };
}

export function normalizeShipment(raw) {
  const tracking = raw?.tracking || {};
  return {
    id: String(raw.id),
    url: raw.url || '',
    status: raw.status || '',
    carrierCode: tracking.carrier || '',
    service: tracking.service || '',
    trackingCode: tracking.tracking_code || '',
    lastMileTrackingCode: tracking.last_mile_tracking_code || '',
    requiredActions: Array.isArray(raw.required_actions) ? raw.required_actions : [],
    dropoffDue: raw.dropoff_due || null,
    shipAfter: raw.ship_after || null,
    replacementShipmentId: raw.replacement_shipment_id ? String(raw.replacement_shipment_id) : null,
    createdAt: raw.created_at || '',
    updatedAt: raw.updated_at || '',
  };
}

/** Identifiant opaque en fin d'URL du dashboard (…/orders/Aa1Bb2Cc3Dd4Ee5Ff6Gg7H). */
export function slugFromUrl(url) {
  if (!url) return '';
  const match = String(url).match(/\/orders\/([A-Za-z0-9_-]{8,})\/?(?:[?#].*)?$/);
  return match ? match[1] : '';
}

// ------------------------------------------------------------ avancement

/**
 * Etat d'avancement d'une commande, deduit de faits plutot que de libelles.
 * @param {object} order    commande normalisee
 * @param {object|null} shipment expedition normalisee (ou null)
 */
export function fulfillmentOf(order, shipment) {
  if (order?.cancelledAt || /cancel/i.test(order?.status || '')) return FULFILLMENT.CANCELLED;
  if (/deliver/i.test(shipment?.status || '') || /deliver/i.test(order?.status || '')) {
    return FULFILLMENT.DELIVERED;
  }
  // Une etiquette creee porte deja un numero de suivi : ce n'est pas un depart.
  if (shipment?.trackingCode && !/label|created|pre_transit/i.test(shipment.status || '')) return FULFILLMENT.SHIPPED;
  return FULFILLMENT.PENDING;
}

/**
 * Date limite lisible par un client.
 *
 * `dropoff_due` vaut par exemple 2026-12-21T23:00:00Z, c'est-a-dire minuit a
 * Paris : la FIN du lundi 21. Formatee naivement en heure de Paris, elle
 * donnerait « mardi 22 », un jour trop tard. On recule donc d'une seconde
 * avant de formater, pour designer le jour dont c'est l'echeance.
 *
 * @param {string} iso
 * @param {string} language 'fr' | 'en'
 * @param {string} timeZone
 */
export function formatDeadline(iso, language = 'fr', timeZone = 'Europe/Paris') {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const locale = language === 'en' ? 'en-GB' : 'fr-FR';
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date(ms - 1000));
}

// ---------------------------------------------------------------- contexte

/**
 * Construit le contexte commande consomme par les garde-fous et les gabarits.
 *
 * @param {object} params
 * @param {object} params.order      commande normalisee
 * @param {object[]} params.items    articles normalises de la commande
 * @param {object[]} params.shipments expeditions normalisees liees aux articles
 * @param {number} [params.siblingOrders] autres commandes dans le meme colis
 * @param {string} [params.timeZone]
 */
export function buildOrderContext({ order, items = [], shipments = [], siblingOrders = 0, timeZone = 'Europe/Paris' }) {
  // Une commande repartie sur plusieurs colis n'a pas « un » numero de suivi :
  // on n'en choisit pas un au hasard, le garde-fou multiple_shipments tranche.
  const shipment = shipments.length === 1 ? shipments[0] : null;
  const fulfillment = fulfillmentOf(order, shipment);
  const titles = items.map((i) => (i.quantity > 1 ? `${i.quantity} × ${i.title}` : i.title)).filter(Boolean);

  const context = {
    source: 'whatnot_api',
    reference: order.id,
    slug: order.slug,
    url: order.url,
    status: order.status,
    fulfillment,
    failureReason: order.failureReason,
    totalAmount: order.totalAmount,
    currency: order.currency,
    createdAt: order.createdAt,
    showId: order.showId || null,
    // Depart constate par le transporteur, et date de livraison annoncee.
    departed: false,
    deliveredAt: '',
    cancelledAt: order.cancelledAt,
    items: titles.join(', '),
    itemTitles: items.map((i) => i.title).filter(Boolean),
    siblingOrders,
    multipleShipments: shipments.length > 1,
    shipments: shipments.map((s) => ({
      id: s.id,
      status: s.status,
      carrier: carrierLabel(s.carrierCode),
      trackingNumber: s.trackingCode,
      trackingUrl: carrierTrackingUrl(s.carrierCode, s.trackingCode),
    })),
    // Champs lus par les gabarits. Vides tant qu'ils ne sont pas certains.
    carrier: '',
    carrierCode: '',
    trackingNumber: '',
    trackingUrl: '',
    deliveryMode: '',
    deliveryKind: '',
    shipmentStatus: '',
    shipByDate: '',
    shipByDateIso: '',
    requiredActions: [],
  };

  if (shipment) {
    context.shipmentId = shipment.id;
    context.shipmentStatus = shipment.status;
    context.carrierCode = shipment.carrierCode;
    context.carrier = carrierLabel(shipment.carrierCode);
    context.deliveryKind = serviceKind(shipment.service);
    context.deliveryMode = serviceLabel(shipment.service);
    context.requiredActions = shipment.requiredActions;
    context.departed = /transit|deliver|out_for|available|return/i.test(shipment.status || '');
    if (/deliver/i.test(shipment.status || '')) context.deliveredAt = shipment.updatedAt || '';

    if (shipment.trackingCode) {
      context.trackingNumber = shipment.trackingCode;
      context.trackingUrl = carrierTrackingUrl(shipment.carrierCode, shipment.trackingCode);
    }
    // La date limite n'a de sens que tant que le colis n'est pas parti.
    if (fulfillment === FULFILLMENT.PENDING && shipment.dropoffDue) {
      context.shipByDateIso = shipment.dropoffDue;
      context.shipByDate = formatDeadline(shipment.dropoffDue, 'fr', timeZone);
    }
  }

  return context;
}

// ------------------------------------------------------- etat lisible du colis

function shortDay(iso, timeZone) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('fr-FR', { timeZone, day: 'numeric', month: 'long' }).format(new Date(ms));
}

/**
 * Ou en est le colis, en une ligne pour un salarie : « Livré le 14 décembre
 * (Colissimo) », « En route · Mondial Relay 123456 », « Pas encore expédié ».
 * Chaine vide si la commande n'est pas connue.
 *
 * @param {object} order contexte produit par `buildOrderContext`
 * @param {{timeZone?: string}} [options]
 */
export function parcelLine(order = {}, { timeZone = 'Europe/Paris' } = {}) {
  if (!order?.reference) return '';
  if (order.fulfillment === FULFILLMENT.CANCELLED) return 'Commande annulée';
  if (order.multipleShipments) return 'Commande répartie sur plusieurs colis';
  const status = String(order.shipmentStatus || '');
  const tracking = [order.carrier, order.trackingNumber].filter(Boolean).join(' ');
  const withTracking = (text) => (tracking ? `${text} · ${tracking}` : text);

  if (order.fulfillment === FULFILLMENT.DELIVERED) {
    const when = shortDay(order.deliveredAt, timeZone);
    return withTracking(when ? `Livré le ${when}` : 'Livré');
  }
  if (/return/i.test(status)) return withTracking('En retour vers la boutique');
  if (/available|pick_?up_ready|ready_for/i.test(status)) return withTracking('Disponible au point de retrait');
  if (/out_for/i.test(status)) return withTracking('En cours de livraison');
  if (/transit/i.test(status)) return withTracking('En route');
  if (order.fulfillment === FULFILLMENT.SHIPPED) {
    return withTracking(order.departed ? 'Expédié' : 'Étiquette créée, pas encore pris en charge');
  }
  if (/label|created/i.test(status)) return withTracking('Étiquette créée, pas encore pris en charge');
  return order.shipByDate ? `Pas encore expédié · à déposer avant ${order.shipByDate}` : 'Pas encore expédié';
}

/**
 * Ce que l'etat du colis oblige a regarder avant d'envoyer une reponse
 * preparee a l'avance : elle a pu etre ecrite quand le colis etait ailleurs.
 *
 * @param {object} order contexte produit par `buildOrderContext`
 * @param {number} nowMs
 * @returns {string[]}
 */
export function parcelAlerts(order = {}, nowMs = Date.now()) {
  if (!order?.reference) return [];
  const status = String(order.shipmentStatus || '');
  if (order.fulfillment === FULFILLMENT.CANCELLED) {
    return ['Whatnot indique cette commande comme annulée : vérifiez que la réponse préparée est encore juste.'];
  }
  if (order.fulfillment === FULFILLMENT.DELIVERED) {
    return ['Whatnot indique ce colis comme livré : vérifiez que la réponse préparée est encore juste.'];
  }
  if (/return/i.test(status)) return ['Le colis est en retour vers la boutique : adaptez la réponse.'];
  if (/available|pick_?up_ready|ready_for/i.test(status)) {
    return ['Le colis attend au point de retrait : le client doit aller le chercher avant son renvoi.'];
  }
  const due = Date.parse(order.shipByDateIso);
  if (order.fulfillment === FULFILLMENT.PENDING && Number.isFinite(due) && due < nowMs) {
    return ['La date limite de dépôt de ce colis est dépassée et il n\'est pas parti.'];
  }
  return [];
}
