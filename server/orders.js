/**
 * Contexte commande, lu depuis un export Whatnot.
 *
 * Sans numero de suivi, une reponse « votre colis est parti » ne vaut rien : le
 * garde-fou `missing_context` bloquerait l'envoi automatique. Ce module comble
 * le trou en lisant l'export de commandes que la boutique telecharge depuis son
 * dashboard, place dans `data/orders.csv` (ou `.json`).
 *
 * Le fichier est relu automatiquement quand sa date de modification change :
 * il suffit de deposer un export frais pour rafraichir le contexte.
 *
 * Les en-tetes d'export varient selon la langue et les evolutions du dashboard,
 * donc on ne code aucun nom de colonne en dur : chaque champ est resolu par une
 * liste d'alias, et `describeMapping()` dit ce qui a ete reconnu.
 */

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const CSV_PATH = path.join(DATA_DIR, 'orders.csv');
const JSON_PATH = path.join(DATA_DIR, 'orders.json');

/** Alias d'en-tetes, normalises (minuscules, sans accents ni ponctuation). */
const FIELD_ALIASES = {
  reference: ['order id', 'order number', 'order', 'id', 'commande', 'numero de commande', 'reference'],
  buyer: ['buyer', 'buyer username', 'username', 'customer', 'customer name', 'acheteur', 'client', 'pseudo'],
  status: ['status', 'order status', 'statut', 'etat'],
  totalAmount: ['total', 'total amount', 'order total', 'amount', 'price', 'montant', 'prix'],
  carrier: ['carrier', 'shipping carrier', 'shipping method', 'transporteur'],
  trackingNumber: ['tracking number', 'tracking', 'tracking code', 'numero de suivi', 'suivi'],
  trackingUrl: ['tracking url', 'tracking link', 'lien de suivi', 'url de suivi'],
  shippedAt: ['shipped at', 'ship date', 'shipped date', 'date expedition', 'date d expedition'],
  shipByDate: ['ship by', 'ship by date', 'ship deadline', 'a expedier avant', 'date limite expedition'],
  items: ['item', 'items', 'product', 'product name', 'article', 'articles', 'produit'],
  createdAt: ['created at', 'order date', 'date', 'purchased at', 'date de commande'],
};

let cache = { mtimeMs: 0, source: null, orders: [], mapping: {}, byBuyer: new Map(), byRef: new Map() };

function normalizeHeader(header) {
  return String(header)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Associe chaque champ metier a l'index de colonne correspondant. */
export function resolveMapping(headers) {
  const normalized = headers.map(normalizeHeader);
  const mapping = {};
  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    // Correspondance exacte d'abord, puis inclusion, pour eviter qu'« order id »
    // capte la colonne « order ».
    let index = normalized.findIndex((h) => aliases.includes(h));
    if (index === -1) {
      index = normalized.findIndex((h) => aliases.some((a) => h.includes(a)));
    }
    if (index !== -1) mapping[field] = index;
  }
  return mapping;
}

/** Analyseur CSV minimal mais correct : guillemets, doublements, CRLF. */
export function parseCsv(content) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < content.length; i += 1) {
    const char = content[i];
    if (quoted) {
      if (char === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else quoted = false;
      } else field += char;
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',' || char === ';' || char === '\t') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => String(c).trim() !== ''));
}

/**
 * Modeles d'URL de suivi par transporteur.
 *
 * Les exports Whatnot ne contiennent pas toujours de colonne « tracking url ».
 * Plutot que d'envoyer une reponse sans lien, on le reconstruit pour les
 * transporteurs courants. Un transporteur absent de cette table laisse le champ
 * vide, ce qui envoie la conversation en relecture humaine : c'est voulu, mieux
 * vaut pas de lien qu'un lien qui tombe a cote.
 *
 * Ajoutez vos transporteurs ici plutot que dans les gabarits.
 */
export const TRACKING_URLS = [
  { match: /colissimo|la\s*poste|laposte/i, url: (n) => `https://www.laposte.fr/outils/suivre-vos-envois?code=${n}` },
  { match: /mondial\s*relay/i, url: (n) => `https://www.mondialrelay.fr/suivi-de-colis/?numeroExpedition=${n}` },
  { match: /chronopost/i, url: (n) => `https://www.chronopost.fr/tracking-no-cms/suivi-page?listeNumerosAvis=${n}` },
  { match: /\bups\b/i, url: (n) => `https://www.ups.com/track?tracknum=${n}` },
  { match: /\bdhl\b/i, url: (n) => `https://www.dhl.com/fr-fr/home/tracking.html?tracking-id=${n}` },
  { match: /fedex/i, url: (n) => `https://www.fedex.com/fedextrack/?trknbr=${n}` },
  { match: /\bdpd\b/i, url: (n) => `https://www.dpd.fr/trace/${n}` },
  { match: /gls/i, url: (n) => `https://gls-group.com/FR/fr/suivi-colis?match=${n}` },
  { match: /usps/i, url: (n) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${n}` },
];

/**
 * Deduit l'URL de suivi. Chaine vide si le transporteur n'est pas connu.
 * @param {string} carrier
 * @param {string} trackingNumber
 */
export function trackingUrlFor(carrier, trackingNumber) {
  if (!carrier || !trackingNumber) return '';
  const entry = TRACKING_URLS.find((t) => t.match.test(carrier));
  return entry ? entry.url(encodeURIComponent(trackingNumber)) : '';
}

function toOrder(cells, mapping) {
  const pick = (field) => {
    const index = mapping[field];
    if (index === undefined) return '';
    return String(cells[index] ?? '').trim();
  };
  const amount = pick('totalAmount').replace(/[^\d.,-]/g, '').replace(',', '.');
  const carrier = pick('carrier');
  const trackingNumber = pick('trackingNumber');
  return {
    reference: pick('reference'),
    buyer: pick('buyer'),
    status: pick('status'),
    totalAmount: amount === '' ? undefined : Number(amount),
    carrier,
    trackingNumber,
    trackingUrl: pick('trackingUrl') || trackingUrlFor(carrier, trackingNumber),
    shippedAt: pick('shippedAt'),
    shipByDate: pick('shipByDate'),
    items: pick('items'),
    createdAt: pick('createdAt'),
  };
}

function indexOrders(orders) {
  const byBuyer = new Map();
  const byRef = new Map();
  for (const order of orders) {
    if (order.reference) byRef.set(order.reference.toLowerCase(), order);
    if (order.buyer) {
      const key = order.buyer.toLowerCase().replace(/^@/, '');
      const list = byBuyer.get(key) || [];
      list.push(order);
      byBuyer.set(key, list);
    }
  }
  // Le plus recent d'abord : c'est presque toujours la commande dont on parle.
  for (const list of byBuyer.values()) {
    list.sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));
  }
  return { byBuyer, byRef };
}

/** Recharge l'export si le fichier a change. Silencieux si aucun fichier. */
export async function reload() {
  for (const [file, kind] of [
    [JSON_PATH, 'json'],
    [CSV_PATH, 'csv'],
  ]) {
    let info;
    try {
      info = await stat(file);
    } catch {
      continue;
    }
    if (cache.source === file && cache.mtimeMs === info.mtimeMs) return cache;

    const content = await readFile(file, 'utf8');
    let orders = [];
    let mapping = {};

    if (kind === 'json') {
      const parsed = JSON.parse(content);
      const list = Array.isArray(parsed) ? parsed : parsed.orders || [];
      // En JSON on attend deja les bons noms de champs.
      orders = list.map((o) => ({
        reference: String(o.reference ?? o.orderId ?? '').trim(),
        buyer: String(o.buyer ?? o.username ?? o.customerName ?? '').trim(),
        status: String(o.status ?? '').trim(),
        totalAmount: o.totalAmount === undefined ? undefined : Number(o.totalAmount),
        carrier: String(o.carrier ?? '').trim(),
        trackingNumber: String(o.trackingNumber ?? '').trim(),
        trackingUrl:
          String(o.trackingUrl ?? '').trim() ||
          trackingUrlFor(String(o.carrier ?? ''), String(o.trackingNumber ?? '')),
        shippedAt: String(o.shippedAt ?? '').trim(),
        shipByDate: String(o.shipByDate ?? '').trim(),
        items: Array.isArray(o.items) ? o.items.join(', ') : String(o.items ?? '').trim(),
        createdAt: String(o.createdAt ?? '').trim(),
      }));
      mapping = { source: 'json' };
    } else {
      const rows = parseCsv(content);
      if (!rows.length) continue;
      mapping = resolveMapping(rows[0]);
      orders = rows.slice(1).map((cells) => toOrder(cells, mapping));
    }

    const { byBuyer, byRef } = indexOrders(orders);
    cache = { mtimeMs: info.mtimeMs, source: file, orders, mapping, byBuyer, byRef };
    return cache;
  }

  // Aucun export present : contexte vide, les intentions qui exigent un suivi
  // partiront en relecture humaine, ce qui est le comportement voulu.
  if (cache.source) cache = { mtimeMs: 0, source: null, orders: [], mapping: {}, byBuyer: new Map(), byRef: new Map() };
  return cache;
}

/**
 * Cherche la commande la plus pertinente.
 * @param {{customerName?: string, reference?: string}} query
 * @returns {Promise<object>} contexte commande, `{}` si rien trouve
 */
export async function lookup({ customerName, reference } = {}) {
  const data = await reload();

  if (reference) {
    const direct = data.byRef.get(String(reference).toLowerCase().trim());
    if (direct) return { ...direct, matchedBy: 'reference' };
    // Le client cite parfois la reference sans prefixe ni tirets.
    const loose = String(reference).toLowerCase().replace(/[^a-z0-9]/g, '');
    for (const [key, order] of data.byRef) {
      if (key.replace(/[^a-z0-9]/g, '') === loose) return { ...order, matchedBy: 'reference' };
    }
  }

  if (customerName) {
    const key = String(customerName).toLowerCase().replace(/^@/, '').trim();
    const list = data.byBuyer.get(key);
    if (list?.length) return { ...list[0], matchedBy: 'buyer' };
  }

  return {};
}

/**
 * Toutes les commandes de l'export pour ce pseudo, de la plus recente a la plus
 * ancienne. C'est l'export qui porte l'identite de l'acheteur, que l'API
 * Whatnot ne renvoie pas : croise avec le catalogue, il rend le rapprochement
 * client <-> commande automatique.
 * @param {{customerName?: string}} query
 * @returns {Promise<object[]>}
 */
export async function lookupAll({ customerName } = {}) {
  if (!customerName) return [];
  const data = await reload();
  const key = String(customerName).toLowerCase().replace(/^@/, '').trim();
  return (data.byBuyer.get(key) || []).map((order) => ({ ...order, matchedBy: 'buyer' }));
}

/** Diagnostic : ce que le relais a compris de l'export. */
export async function describeMapping() {
  const data = await reload();
  return {
    source: data.source,
    orderCount: data.orders.length,
    recognizedFields: Object.keys(data.mapping),
    missingFields: Object.keys(FIELD_ALIASES).filter((f) => !(f in data.mapping)),
  };
}

export { CSV_PATH, JSON_PATH };
