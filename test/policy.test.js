/**
 * Tests du moteur de decision.
 *
 * Ce fichier est le filet de securite du produit : chaque test decrit un cas ou
 * un envoi automatique serait une faute. Si l'un d'eux passe au vert alors qu'il
 * devrait bloquer, c'est un message errone envoye a un vrai client.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { decide, ACTION } from '../core/policy.js';
import { DEFAULTS, validate } from '../server/config.js';

const NOW = Date.parse('2026-03-10T14:00:00Z'); // un mardi, 15h a Paris

const CONFIG = validate({
  ...DEFAULTS,
  sellerName: 'Nino',
  shopName: 'Nino Cards',
  nextShowLabel: 'jeudi 20 h',
  autoSendIntents: [
    'order_status',
    'shipping_delay',
    'combined_shipping',
    'invoice_request',
    'greeting_thanks',
  ],
});

/** Classification « propre » : suivi de commande, client neutre, haute confiance. */
function classification(overrides = {}) {
  return {
    intent: 'order_status',
    confidence: 0.96,
    language: 'fr',
    sentiment: 0,
    urgency: 1,
    isMultiIntent: false,
    containsMoneyRequest: false,
    containsLegalThreat: false,
    isAbusive: false,
    orderReference: 'WN-1234',
    summary: 'Le client demande ou en est sa commande.',
    missingInformation: [],
    draftReply: 'Bonjour, votre colis est en route.',
    ...overrides,
  };
}

function thread(overrides = {}) {
  return {
    customerName: 'marie_lecoq',
    lastCustomerMessage: 'Bonjour, ou en est ma commande ?',
    messages: [{ author: 'customer', text: 'Bonjour, ou en est ma commande ?' }],
    unansweredCustomerMessages: 1,
    autoRepliesSent: 0,
    humanRepliedAfterLastAuto: false,
    escalated: false,
    ...overrides,
  };
}

function order(overrides = {}) {
  return {
    reference: 'WN-1234',
    carrier: 'Mondial Relay',
    trackingNumber: '8H1234567890',
    trackingUrl: 'https://www.mondialrelay.fr/suivi/8H1234567890',
    totalAmount: 42,
    ...overrides,
  };
}

function run(overrides = {}) {
  return decide({
    classification: classification(overrides.classification),
    thread: thread(overrides.thread),
    order: order(overrides.order),
    counters: { autoSentThisHour: 0, ...overrides.counters },
    config: validate({ ...CONFIG, ...overrides.config }),
    nowMs: overrides.nowMs ?? NOW,
  });
}

// -------------------------------------------------------- cas nominal

test('cas nominal : suivi de commande complet -> envoi automatique', () => {
  const decision = run();
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.deepEqual(decision.reasons, []);
  assert.match(decision.reply.text, /Mondial Relay/);
  assert.match(decision.reply.text, /8H1234567890/);
  assert.match(decision.reply.text, /Bonjour Marie,/);
  assert.equal(decision.reply.source, 'template');
});

test('le gabarit ne laisse jamais de placeholder non resolu', () => {
  const decision = run();
  assert.doesNotMatch(decision.reply.text, /\{\{|\}\}/);
});

test('un pseudo sans prenom exploitable donne une salutation neutre', () => {
  const decision = run({ thread: { customerName: 'xX_dark_99' } });
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.match(decision.reply.text, /^Bonjour,/);
});

test('un client anglophone recoit le gabarit anglais', () => {
  const decision = run({ classification: { language: 'en' } });
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.equal(decision.reply.language, 'en');
  assert.match(decision.reply.text, /Your order has shipped/);
});

// ------------------------------------------------ blocages -> brouillon

test('contexte incomplet : pas de numero de suivi -> brouillon', () => {
  const decision = run({ order: { trackingNumber: '' } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('missing_context'));
  assert.ok(decision.missingInformation.includes('numéro de suivi'));
});

test('confiance insuffisante -> brouillon', () => {
  const decision = run({ classification: { confidence: 0.6 } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('low_confidence'));
});

test('demande de remboursement dans le texte -> brouillon meme si l\'intention est benigne', () => {
  const decision = run({
    thread: { lastCustomerMessage: 'Ou est ma commande ? Sinon je veux un remboursement.' },
  });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('money_or_legal_content'));
});

test('drapeau financier du classifieur -> brouillon', () => {
  const decision = run({ classification: { containsMoneyRequest: true } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('money_request_flagged'));
});

test('client mecontent -> brouillon', () => {
  const decision = run({ classification: { sentiment: -1 } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('negative_sentiment'));
});

test('demandes multiples -> brouillon', () => {
  const decision = run({ classification: { isMultiIntent: true } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('multi_intent'));
});

test('relances repetees sans reponse humaine -> brouillon', () => {
  const decision = run({ thread: { unansweredCustomerMessages: 3 } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('repeated_customer_messages'));
});

test('une reponse automatique a deja ete envoyee sur ce fil -> brouillon', () => {
  const decision = run({ thread: { autoRepliesSent: 1 } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('auto_reply_loop'));
});

test('un salarie a repris la main -> brouillon', () => {
  const decision = run({ thread: { humanRepliedAfterLastAuto: true } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('human_took_over'));
});

test('commande au-dessus du plafond -> brouillon', () => {
  const decision = run({ order: { totalAmount: 900 } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('order_value_too_high'));
});

test('quota horaire epuise -> brouillon', () => {
  const decision = run({ counters: { autoSentThisHour: 20 } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('hourly_quota_exhausted'));
});

test('langue non prise en charge -> brouillon', () => {
  const decision = run({ classification: { language: 'es' } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('unsupported_language'));
});

test('message tres long -> brouillon', () => {
  const decision = run({ thread: { lastCustomerMessage: 'a'.repeat(1200) } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('message_too_long'));
});

test('coupe-circuit -> brouillon, quelles que soient les autres conditions', () => {
  const decision = run({ config: { killSwitch: true } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('kill_switch'));
});

test('envoi automatique desactive -> brouillon', () => {
  const decision = run({ config: { autoSendEnabled: false } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('auto_send_disabled'));
});

test('intention retiree de la liste blanche -> brouillon', () => {
  const decision = run({ config: { autoSendIntents: ['greeting_thanks'] } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('intent_not_allowlisted'));
});

test('hors plage horaire -> brouillon', () => {
  const decision = run({
    config: { businessHours: { startHour: 9, endHour: 12, timeZone: 'Europe/Paris' } },
  });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('outside_business_hours'));
});

test('dans la plage horaire -> envoi automatique', () => {
  const decision = run({
    config: { businessHours: { startHour: 9, endHour: 20, timeZone: 'Europe/Paris' } },
  });
  assert.equal(decision.action, ACTION.AUTO_SEND);
});

// ------------------------------------------------------------ escalades

test('menace juridique -> escalade prioritaire', () => {
  const decision = run({ classification: { containsLegalThreat: true } });
  assert.equal(decision.action, ACTION.ESCALATE);
  assert.equal(decision.priority, 'high');
});

test('message agressif -> escalade', () => {
  const decision = run({ classification: { isAbusive: true } });
  assert.equal(decision.action, ACTION.ESCALATE);
});

test('insulte detectee dans le texte meme sans drapeau du modele -> escalade', () => {
  const decision = run({ thread: { lastCustomerMessage: 'Ta gueule, envoie mon colis' } });
  assert.equal(decision.action, ACTION.ESCALATE);
});

test('urgence maximale -> escalade', () => {
  const decision = run({ classification: { urgency: 3 } });
  assert.equal(decision.action, ACTION.ESCALATE);
});

test('intention litige -> escalade, jamais de reponse automatique', () => {
  const decision = run({ classification: { intent: 'chargeback_dispute' } });
  assert.equal(decision.action, ACTION.ESCALATE);
  assert.equal(decision.reply, null);
});

test('l\'escalade prime sur le coupe-circuit (elle n\'envoie rien de toute facon)', () => {
  const decision = run({
    classification: { isAbusive: true },
    config: { killSwitch: true },
  });
  assert.equal(decision.action, ACTION.ESCALATE);
});

// ------------------------------------------------- intentions REVIEW

test('remboursement demande -> brouillon avec le texte du modele', () => {
  const decision = run({
    classification: {
      intent: 'refund_request',
      containsMoneyRequest: true,
      draftReply: 'Bonjour, je regarde votre demande.',
    },
  });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.equal(decision.draft, 'Bonjour, je regarde votre demande.');
  assert.equal(decision.reply, null);
});

test('colis non recu -> brouillon, jamais automatique', () => {
  const decision = run({ classification: { intent: 'item_not_received' } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('intent_not_allowlisted'));
});

// ------------------------------------------------------ proprietes generales

test('aucune intention hors liste blanche ne peut produire un envoi automatique', () => {
  const risky = [
    'item_not_received',
    'item_damaged',
    'not_as_described',
    'return_request',
    'refund_request',
    'cancel_order',
    'payment_issue',
    'authenticity_question',
    'address_change',
    'abusive',
    'legal_threat',
    'chargeback_dispute',
    'other',
  ];
  for (const intent of risky) {
    const decision = run({ classification: { intent } });
    assert.notEqual(
      decision.action,
      ACTION.AUTO_SEND,
      `l'intention ${intent} ne doit jamais partir automatiquement`,
    );
  }
});

test('la decision est deterministe pour des entrees identiques', () => {
  const a = run();
  const b = run();
  assert.deepEqual(a, b);
});

test('une configuration mutable ne peut pas autoriser une intention non AUTO', () => {
  // Meme si quelqu'un ecrit refund_request dans la liste blanche, la taxonomie
  // filtre a la validation : la config effective ne le contient pas.
  const config = validate({ ...CONFIG, autoSendIntents: ['refund_request', 'order_status'] });
  assert.deepEqual(config.autoSendIntents, ['order_status']);
});

// =====================================================================
// Contexte commande issu de l'API Whatnot
// =====================================================================

/** Commande expediee en point relais, telle que la produit le catalogue. */
function apiOrder(overrides = {}) {
  return {
    source: 'whatnot_api',
    reference: '1668280000',
    fulfillment: 'shipped',
    totalAmount: 25,
    carrier: 'Mondial Relay',
    carrierCode: 'mondial_relay',
    trackingNumber: '31234567',
    trackingUrl: 'https://www.mondialrelay.fr/suivi-de-colis/?numeroExpedition=31234567',
    deliveryKind: 'pickup_point',
    deliveryMode: 'en point relais',
    matchedBy: 'link',
    verified: true,
    ...overrides,
  };
}

function runApi(orderOverrides = {}, overrides = {}) {
  return decide({
    classification: classification(overrides.classification),
    thread: thread(overrides.thread),
    order: apiOrder(orderOverrides),
    counters: { autoSentThisHour: 0 },
    config: validate({ ...CONFIG, ...overrides.config }),
    nowMs: NOW,
  });
}

test('API : commande verifiee et expediee -> envoi automatique avec le mode de livraison', () => {
  const decision = runApi();
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.match(decision.reply.text, /en livraison en point relais/);
  assert.match(decision.reply.text, /Mondial Relay — 31234567/);
  assert.doesNotMatch(decision.reply.text, /\{\{|\}\}/);
});

test('API : livraison a domicile -> formulation adaptee', () => {
  const decision = runApi({ deliveryKind: 'home' });
  assert.match(decision.reply.text, /en livraison à domicile/);
});

test('API : mode de livraison inconnu -> phrase neutre, pas de trou', () => {
  const decision = runApi({ deliveryKind: '' });
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.match(decision.reply.text, /Votre commande est bien partie\. Vous pouvez/);
});

test('API : numero cite mais appartenance non prouvee -> jamais d\'envoi automatique', () => {
  // C'est le garde-fou de confidentialite : un suivi dit ou et quand un colis
  // est livre. On ne l'envoie pas a quelqu'un dont on n'a pas etabli l'identite.
  const decision = runApi({ matchedBy: 'reference', verified: false });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('unverified_order_match'));
});

test('API : l\'identite non verifiee ne bloque pas une reponse sans donnee de commande', () => {
  const decision = runApi(
    { matchedBy: 'reference', verified: false },
    { classification: { intent: 'greeting_thanks' } },
  );
  assert.equal(decision.action, ACTION.AUTO_SEND);
});

test('API : plusieurs colis en cours pour ce client -> brouillon', () => {
  const decision = runApi({ ambiguous: true });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('ambiguous_orders'));
});

test('API : commande repartie sur plusieurs colis -> brouillon', () => {
  const decision = runApi({ multipleShipments: true });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('multiple_shipments'));
});

test('API : commande annulee -> brouillon', () => {
  const decision = runApi({ fulfillment: 'cancelled' });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('order_cancelled'));
});

test('API : commande en echec cote Whatnot -> brouillon', () => {
  const decision = runApi({ failureReason: 'payment_failed' });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('order_failed'));
});

test('API : « ou est mon colis ? » alors qu\'il est annonce livre -> brouillon', () => {
  const decision = runApi({ fulfillment: 'delivered' });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('delivered_but_asking'));
});

test('API : transporteur sans lien de suivi connu -> brouillon', () => {
  const decision = runApi({ carrier: 'GOFO', trackingUrl: '' });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('missing_context'));
});

// ---------------------------------------------------------- reroutage

const PENDING = {
  fulfillment: 'pending',
  trackingNumber: '',
  trackingUrl: '',
  shipByDateIso: '2026-12-21T23:00:00.000Z',
  shipByDate: 'lundi 21 décembre',
};

test('API : question de suivi avant expedition -> reponse « part au plus tard le … »', () => {
  const decision = runApi(PENDING);
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.equal(decision.intent, 'shipping_delay');
  assert.equal(decision.reroutedFrom, 'order_status');
  assert.match(decision.reply.text, /part au plus tard le lundi 21 décembre/);
  assert.doesNotMatch(decision.reply.text, /suivre le colis/);
});

test('API : la date limite est ecrite dans la langue du client', () => {
  const decision = runApi(PENDING, { classification: { language: 'en' } });
  assert.equal(decision.action, ACTION.AUTO_SEND);
  assert.match(decision.reply.text, /ships by Monday 21 December/);
});

test('API : le reroutage respecte la liste blanche', () => {
  const decision = runApi(PENDING, { config: { autoSendIntents: ['order_status'] } });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('intent_not_allowlisted'));
});

test('API : le reroutage respecte aussi le garde-fou d\'identite', () => {
  const decision = runApi({ ...PENDING, matchedBy: 'reference', verified: false });
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('unverified_order_match'));
});

test('API : pas de reroutage sans date limite connue', () => {
  const decision = runApi({ ...PENDING, shipByDateIso: '', shipByDate: '' });
  assert.equal(decision.intent, 'order_status');
  assert.equal(decision.reroutedFrom, undefined);
  assert.equal(decision.action, ACTION.DRAFT);
  assert.ok(decision.blockedBy.includes('missing_context'));
});

test('API : une commande deja expediee n\'est pas reroutee', () => {
  const decision = runApi();
  assert.equal(decision.intent, 'order_status');
  assert.equal(decision.reroutedFrom, undefined);
});

test('les garde-fous d\'identite n\'affectent pas un contexte sans provenance (appelant, CSV)', () => {
  // `verified` absent = contexte fourni par l'appelant : comportement inchange.
  const decision = run();
  assert.equal(decision.action, ACTION.AUTO_SEND);
});
