/**
 * Faux API Whatnot pour les tests.
 *
 * Les charges utiles reproduisent exactement celles observees sur l'API reelle
 * : memes noms de champs, memes valeurs
 * nulles — `buyer: null`, `recipient: null` — et memes en-tetes de quota.
 * C'est ce qui permet de tester le client sans acces reseau a api.whatnot.com.
 */

export const ORDERS = [
  {
    id: '1700000001',
    url: 'https://www.whatnot.com/dashboard/orders/Aa1Bb2Cc3Dd4Ee5Ff6Gg7H',
    status: 'pending_fulfillment',
    failure_reason: null,
    show_id: '11111111-2222-4333-8444-555555555555',
    transaction_type: 'buy_it_now',
    buyer: null,
    amounts: {
      subtotal: { amount: '4', currency: 'EUR' },
      shipping: { amount: '0', currency: 'EUR' },
      tax: { amount: '0', currency: 'EUR' },
      applied_discount: null,
      total: { amount: '4', currency: 'EUR' },
    },
    created_at: '2026-12-20T21:18:54.874Z',
    updated_at: '2026-12-20T21:18:59.138Z',
    cancelled_at: null,
  },
  {
    id: '1700000002',
    url: 'https://www.whatnot.com/dashboard/orders/Hh8Ii9Jj1Kk2Ll3Mm4Nn5P',
    status: 'shipped',
    failure_reason: null,
    show_id: '11111111-2222-4333-8444-555555555555',
    transaction_type: 'auction',
    buyer: null,
    amounts: {
      subtotal: { amount: '4', currency: 'EUR' },
      shipping: { amount: '0', currency: 'EUR' },
      tax: { amount: '0', currency: 'EUR' },
      applied_discount: null,
      total: { amount: '4', currency: 'EUR' },
    },
    created_at: '2026-12-20T21:17:30.000Z',
    updated_at: '2026-12-20T21:18:00.000Z',
    cancelled_at: null,
  },
  {
    id: '1700000004',
    url: 'https://www.whatnot.com/dashboard/orders/Qq6Rr7Ss8Tt9Uu1Vv2Ww3X',
    status: 'delivered',
    failure_reason: null,
    show_id: '11111111-2222-4333-8444-555555555555',
    transaction_type: 'buy_it_now',
    buyer: null,
    amounts: {
      subtotal: { amount: '180', currency: 'EUR' },
      shipping: { amount: '0', currency: 'EUR' },
      tax: { amount: '0', currency: 'EUR' },
      applied_discount: null,
      total: { amount: '180', currency: 'EUR' },
    },
    created_at: '2026-12-19T10:00:00.000Z',
    updated_at: '2026-12-20T09:00:00.000Z',
    cancelled_at: null,
  },
];

export const ORDER_ITEMS = {
  1700000001: [
    {
      id: '1668290930',
      order_id: '1700000001',
      product_id: '635026620',
      variant_id: null,
      purchased_item: { title: 'peluche Pikachu', description: 'peluche Pikachu 20cm', sku: null },
      quantity: 1,
      unit_price: { amount: '4', currency: 'EUR' },
      price_includes_tax: false,
      shipment_id: null,
    },
  ],
  1700000002: [
    {
      id: '1700100002',
      order_id: '1700000002',
      product_id: '635000011',
      variant_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      purchased_item: { title: 'bol pokémon', description: 'bol pokémon', sku: null },
      quantity: 1,
      unit_price: { amount: '4', currency: 'EUR' },
      price_includes_tax: false,
      shipment_id: '570000001',
    },
  ],
  1700000004: [
    {
      id: '1700100004',
      order_id: '1700000004',
      product_id: '635020001',
      variant_id: null,
      purchased_item: { title: 'carte Dracaufeu PSA 9', description: 'gradée PSA 9', sku: 'PSA-9-DRA' },
      quantity: 1,
      unit_price: { amount: '180', currency: 'EUR' },
      price_includes_tax: false,
      shipment_id: '44000001',
    },
  ],
};

export const SHIPMENTS = {
  570000001: {
    id: '570000001',
    url: 'https://www.whatnot.com/dashboard/shipments/U2hpcG1lbnROb2RlOjU3MDAwMDAwMQ==',
    status: 'created',
    fulfillment_method: 'shipping',
    recipient: null,
    weight: { value: 253, unit: 'gram' },
    dimensions: { length: 50, width: 50, height: 50, unit: 'centimeter' },
    signature_required: false,
    hazardous_material: 'not_hazardous',
    tracking: {
      carrier: 'colissimo',
      service: 'colissimo_pick_up_point',
      tracking_code: null,
      last_mile_tracking_code: null,
    },
    documents: null,
    insurance: null,
    seller_paid_shipping_cost: { amount: '0', currency: 'EUR' },
    required_actions: [],
    dropoff_due: '2026-12-21T23:00:00.000Z',
    ship_after: null,
    replacement_shipment_id: null,
    created_at: '2026-12-20T21:16:36.142Z',
    updated_at: '2026-12-20T21:18:00.335Z',
  },
  44000001: {
    id: '44000001',
    url: 'https://www.whatnot.com/dashboard/shipments/U2hpcG1lbnROb2RlOjQ0MDAwMDAx',
    status: 'delivered',
    fulfillment_method: 'shipping',
    recipient: null,
    weight: { value: 1485, unit: 'gram' },
    dimensions: { length: 50, width: 50, height: 50, unit: 'centimeter' },
    signature_required: false,
    hazardous_material: 'not_hazardous',
    tracking: {
      carrier: 'colissimo',
      service: 'colissimo_home_c2c',
      tracking_code: '8J00000000017',
      last_mile_tracking_code: null,
    },
    documents: null,
    insurance: null,
    seller_paid_shipping_cost: { amount: '0', currency: 'EUR' },
    required_actions: [],
    dropoff_due: null,
    ship_after: null,
    replacement_shipment_id: null,
    created_at: '2024-02-09T20:06:27.065Z',
    updated_at: '2024-06-11T01:42:09.576Z',
  },
};

export const SHIPMENT_ITEMS = {
  570000001: [
    {
      id: '1468000011',
      shipment_id: '570000001',
      order_id: '1700000002',
      order_item_id: '1700100002',
      dimension_profile: {
        id: '9000001',
        name: 'colis standard',
        weight: { value: 251, unit: 'gram' },
        dimensions: null,
        ownership: 'seller',
        active: true,
      },
      hazardous_material: 'not_hazardous',
      country_of_origin: null,
      created_at: '2026-12-20T21:18:00.152Z',
      updated_at: '2026-12-20T21:18:00.152Z',
    },
  ],
  44000001: [
    {
      id: '1468000001',
      shipment_id: '44000001',
      order_id: '1700000004',
      order_item_id: '1700100004',
      dimension_profile: null,
      hazardous_material: 'not_hazardous',
      country_of_origin: null,
      created_at: '2024-02-09T20:06:27.065Z',
      updated_at: '2024-02-09T20:06:27.065Z',
    },
  ],
};

const ME = {
  id: '9000000',
  username: 'maboutique',
  display_name: 'MABOUTIQUE',
  seller_currency: 'EUR',
  country_code: 'FR',
  can_go_live: true,
};

/** En-tete de quota exactement tel que l'API reelle le renvoie. */
export const REAL_RATE_LIMIT = '2, 2;w=1';

/** Copie profonde du jeu de donnees, modifiable par un test sans effet de bord. */
export function dataset() {
  return structuredClone({
    orders: ORDERS,
    orderItems: ORDER_ITEMS,
    shipments: SHIPMENTS,
    shipmentItems: SHIPMENT_ITEMS,
  });
}

/**
 * Construit un faux `fetch` servant les fixtures.
 * @param {object} options
 * @param {object[]} [options.log]       journal des appels recus
 * @param {number} [options.failTimes]   fait echouer les N premiers appels
 * @param {number} [options.failStatus]  statut de ces echecs (429 par defaut)
 * @param {object} [options.data]        jeu de donnees (voir `dataset()`)
 * @param {string} [options.rateLimit]   en-tete ratelimit-limit ; les tests
 *   passent une valeur large pour ne pas attendre, sauf ceux qui portent
 *   justement sur le quota.
 * @param {string} [options.reset]       en-tete ratelimit-reset, en secondes
 */
export function makeFetch({
  log = [],
  failTimes = 0,
  failStatus = 429,
  data = dataset(),
  rateLimit = '1000, 1000;w=1',
  reset = '0',
} = {}) {
  let failures = 0;

  const json = (body, status = 200) => {
    const map = new Map([
      ['content-type', 'application/json'],
      ['ratelimit-limit', rateLimit],
      ['ratelimit-remaining', '1'],
      ['ratelimit-reset', reset],
    ]);
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k) => map.get(String(k).toLowerCase()) ?? null },
      text: async () => JSON.stringify(body),
    };
  };

  return async function fakeFetch(urlString, init = {}) {
    const url = new URL(urlString);
    log.push({ at: Date.now(), path: url.pathname, query: Object.fromEntries(url.searchParams), init });

    if (failures < failTimes) {
      failures += 1;
      return json({ message: 'unavailable' }, failStatus);
    }

    // Les tests n'imposent pas de prefixe : on retire tout ce qui precede la
    // version (/v1, /seller-api/rest/v2…).
    const p = url.pathname.replace(/^.*?\/v\d+(?=\/)/, '');
    const limit = Number(url.searchParams.get('limit')) || 10;
    const cursor = url.searchParams.get('cursor');

    if (p === '/me') return json(ME);

    if (p === '/orders') return json(page(data.orders, limit, cursor));
    let m = p.match(/^\/orders\/(\d+)$/);
    if (m) {
      const order = data.orders.find((o) => o.id === m[1]);
      return order ? json(order) : json({ message: 'not found' }, 404);
    }
    m = p.match(/^\/orders\/(\d+)\/items$/);
    if (m) return json(page(data.orderItems[m[1]] || [], limit, cursor));

    if (p === '/shipments') return json(page(Object.values(data.shipments), limit, cursor));
    m = p.match(/^\/shipments\/(\d+)$/);
    if (m) {
      const shipment = data.shipments[m[1]];
      return shipment ? json(shipment) : json({ message: 'not found' }, 404);
    }
    m = p.match(/^\/shipments\/(\d+)\/items$/);
    if (m) return json(page(data.shipmentItems[m[1]] || [], limit, cursor));

    return json({ message: `no fixture for ${p}` }, 404);
  };
}

/** Pagination par curseur, comme l'API (curseur opaque = index encode). */
function page(items, limit, cursor) {
  const start = cursor ? Number(Buffer.from(cursor, 'base64').toString('utf8')) : 0;
  const slice = items.slice(start, start + limit);
  const nextIndex = start + slice.length;
  return {
    data: slice,
    next_cursor:
      nextIndex < items.length ? Buffer.from(String(nextIndex), 'utf8').toString('base64') : null,
  };
}

// ---------------------------------------------------------------------------
// Cas ajoutes pour couvrir ce que l'echantillon reel ne montrait pas :
// un colis en cours d'acheminement, et deux commandes regroupees dans un colis.
// Le libelle 'in_transit' est une supposition ; le code ne s'appuie d'ailleurs
// pas dessus, mais sur la presence d'un numero de suivi.
// ---------------------------------------------------------------------------

function order(id, slug, createdAt, total, status = 'pending_fulfillment') {
  return {
    id,
    url: `https://www.whatnot.com/dashboard/orders/${slug}`,
    status,
    failure_reason: null,
    show_id: '11111111-2222-4333-8444-555555555555',
    transaction_type: 'auction',
    buyer: null,
    amounts: {
      subtotal: { amount: String(total), currency: 'EUR' },
      shipping: { amount: '0', currency: 'EUR' },
      tax: { amount: '0', currency: 'EUR' },
      applied_discount: null,
      total: { amount: String(total), currency: 'EUR' },
    },
    created_at: createdAt,
    updated_at: createdAt,
    cancelled_at: null,
  };
}

ORDERS.push(
  order('1700000003', 'Ab3dE5gH7jK9mN1pQ3sT5v', '2026-12-20T21:17:20.000Z', 6),
  order('1668280000', 'Zz9yX8wV7uT6sR5qP4oN3m', '2026-12-18T19:00:00.000Z', 25, 'shipped'),
  { ...order('1668270000', 'Cc1dD2eE3fF4gG5hH6iI7j', '2026-12-17T19:00:00.000Z', 12), cancelled_at: '2026-12-17T20:00:00.000Z', status: 'cancelled' },
);

ORDER_ITEMS[1700000003] = [
  {
    id: '1700100003',
    order_id: '1700000003',
    product_id: '635026612',
    variant_id: null,
    purchased_item: { title: 'mug Evoli', description: 'mug Evoli', sku: null },
    quantity: 2,
    unit_price: { amount: '3', currency: 'EUR' },
    price_includes_tax: false,
    shipment_id: '570000001',
  },
];
ORDER_ITEMS[1668280000] = [
  {
    id: '1668279000',
    order_id: '1668280000',
    product_id: '635026000',
    variant_id: null,
    purchased_item: { title: 'display boosters Écarlate', description: '', sku: null },
    quantity: 1,
    unit_price: { amount: '25', currency: 'EUR' },
    price_includes_tax: false,
    shipment_id: '570200000',
  },
];
ORDER_ITEMS[1668270000] = [];

SHIPMENTS[570200000] = {
  ...SHIPMENTS[570000001],
  id: '570200000',
  url: 'https://www.whatnot.com/dashboard/shipments/U2hpcG1lbnROb2RlOjU3MDIwMDAwMA==',
  status: 'in_transit',
  tracking: {
    carrier: 'mondial_relay',
    service: 'mondial_relay_pick_up_point',
    tracking_code: '31234567',
    last_mile_tracking_code: null,
  },
  dropoff_due: null,
  created_at: '2026-12-18T19:05:00.000Z',
  updated_at: '2026-12-19T08:00:00.000Z',
};

SHIPMENT_ITEMS[570000001].push({
  ...SHIPMENT_ITEMS[570000001][0],
  id: '1468000012',
  order_id: '1700000003',
  order_item_id: '1700100003',
});
SHIPMENT_ITEMS[570200000] = [
  { ...SHIPMENT_ITEMS[570000001][0], id: '1468700000', shipment_id: '570200000', order_id: '1668280000', order_item_id: '1668279000' },
];
