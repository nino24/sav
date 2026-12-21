/** Tests des briques : gabarits, masquage, classifieur, export commandes. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { render, renderAutoReply, firstName, greetingLine, TEMPLATES, placeholdersOf } from '../core/templates.js';
import { redact, luhn } from '../core/redact.js';
import { normalize, OUTPUT_SCHEMA, systemPrompt, userMessage } from '../core/classifier.js';
import { INTENT_KEYS, INTENTS, AUTO_SENDABLE, missingContext, ROUTE } from '../core/intents.js';
import { hourInTimeZone, containsMoneyOrLegal, containsAbuse } from '../core/guardrails.js';
import { parseCsv, resolveMapping, trackingUrlFor } from '../server/orders.js';
import { DEFAULT_REPLIES } from '../core/replies.js';

// ------------------------------------------------------------- gabarits

test('render leve une erreur si une valeur manque', () => {
  assert.throws(
    () => render('Suivi : {{trackingNumber}}', {}),
    /Valeurs manquantes.*trackingNumber/,
  );
});

test('render leve une erreur sur une valeur vide ou blanche', () => {
  assert.throws(() => render('Suivi : {{trackingNumber}}', { trackingNumber: '   ' }));
});

test('render substitue et nettoie les espaces', () => {
  assert.equal(render('Suivi : {{n}}', { n: '  ABC  ' }), 'Suivi : ABC');
});

test('chaque intention AUTO a une reponse enregistree en francais', () => {
  // Sans texte, une intention de la liste blanche tomberait toujours en
  // « reponse automatique impossible ».
  for (const intent of AUTO_SENDABLE) {
    const reply = DEFAULT_REPLIES.find((r) => r.intents.includes(intent));
    assert.ok(reply?.body?.fr, `reponse fr manquante pour ${intent}`);
  }
});

test('les placeholders des gabarits sont tous alimentes par buildValues', () => {
  const known = new Set([
    'greeting',
    'shippedLine',
    'sellerName',
    'shopName',
    'carrier',
    'trackingNumber',
    'trackingUrl',
    'shipByDate',
    'orderRef',
    'nextShowLabel',
    'items',
    'parcelItems',
    'deliveryMode',
    'returnPolicy',
    'shippingSla',
  ]);
  for (const [intent, byLang] of Object.entries(TEMPLATES)) {
    for (const [lang, template] of Object.entries(byLang)) {
      for (const key of placeholdersOf(template)) {
        assert.ok(known.has(key), `placeholder inconnu {{${key}}} dans ${intent}/${lang}`);
      }
    }
  }
});

test('les champs `requires` d\'une intention couvrent les placeholders de son gabarit', () => {
  // Garantit qu'on ne peut pas ajouter {{shipByDate}} a un gabarit sans declarer
  // la dependance, ce qui produirait un plantage de rendu au lieu d'un blocage
  // propre par le garde-fou missing_context.
  const contextDriven = { carrier: 1, trackingNumber: 1, trackingUrl: 1, shipByDate: 1 };
  for (const intent of AUTO_SENDABLE.filter((i) => TEMPLATES[i])) {
    const declared = new Set(INTENTS[intent].requires);
    for (const key of placeholdersOf(TEMPLATES[intent].fr)) {
      if (key in contextDriven) {
        assert.ok(declared.has(key), `${intent} utilise {{${key}}} sans le declarer dans requires`);
      }
    }
  }
});

test('firstName ignore les pseudos non exploitables', () => {
  assert.equal(firstName('marie_lecoq'), 'Marie');
  assert.equal(firstName('jean-paul dupont'), 'Jean');
  assert.equal(firstName('xX_dark_99'), '');
  assert.equal(firstName('a'), '');
  assert.equal(firstName(''), '');
  assert.equal(firstName(undefined), '');
});

test('greetingLine s\'adapte a la langue', () => {
  assert.equal(greetingLine('marie', 'fr'), 'Bonjour Marie,');
  assert.equal(greetingLine('marie', 'en'), 'Hi Marie,');
  assert.equal(greetingLine('42', 'fr'), 'Bonjour,');
  assert.equal(greetingLine('42', 'en'), 'Hello,');
});

test('renderAutoReply retombe sur le francais pour une langue absente', () => {
  const { language } = renderAutoReply({
    intent: 'greeting_thanks',
    language: 'de',
    thread: { customerName: 'Klaus' },
    order: {},
    config: { sellerName: 'Nino' },
  });
  assert.equal(language, 'fr');
});

// -------------------------------------------------------------- masquage

test('luhn accepte un numero de carte valide et rejette une reference', () => {
  assert.equal(luhn('4242424242424242'), true);
  assert.equal(luhn('12345678901234'), false);
});

test('redact masque une carte bancaire', () => {
  const { text, redacted } = redact('Ma carte est 4242 4242 4242 4242 si besoin');
  assert.match(text, /\[CARTE_MASQUEE\]/);
  assert.ok(redacted.includes('card'));
});

test('redact ne masque pas un numero de suivi', () => {
  const { text } = redact('Mon suivi est 8H1234567890123');
  assert.equal(text, 'Mon suivi est 8H1234567890123');
});

test('redact masque un IBAN et un mot de passe', () => {
  const { text, redacted } = redact('IBAN FR7630006000011234567890189 et mot de passe: hunter2');
  assert.match(text, /\[IBAN_MASQUE\]/);
  assert.match(text, /\[MASQUE\]/);
  assert.ok(redacted.includes('iban'));
  assert.ok(redacted.includes('password'));
});

test('redact laisse le reste du message intact', () => {
  const message = 'Bonjour, ou est ma commande WN-1234 ? Je suis au 12 rue des Lilas.';
  assert.equal(redact(message).text, message);
});

// ------------------------------------------------------------ classifieur

test('le schema de sortie couvre exactement les champs requis', () => {
  const props = Object.keys(OUTPUT_SCHEMA.properties);
  assert.deepEqual([...OUTPUT_SCHEMA.required].sort(), [...props].sort());
  assert.equal(OUTPUT_SCHEMA.additionalProperties, false);
});

test('l\'enum du schema liste toutes les intentions de la taxonomie', () => {
  assert.deepEqual(OUTPUT_SCHEMA.properties.intent.enum, INTENT_KEYS);
});

test('normalize borne les valeurs hors plage', () => {
  const out = normalize({
    intent: 'inexistant',
    confidence: 5,
    sentiment: -99,
    urgency: 42,
    language: 'FR-fr-extra',
  });
  assert.equal(out.intent, 'other');
  assert.equal(out.confidence, 1);
  assert.equal(out.sentiment, -2);
  assert.equal(out.urgency, 3);
  assert.equal(out.language, 'fr-fr');
});

test('normalize survit a une reponse vide', () => {
  const out = normalize({});
  assert.equal(out.intent, 'other');
  assert.equal(out.confidence, 0);
  assert.deepEqual(out.missingInformation, []);
  assert.equal(out.isAbusive, false);
});

test('le prompt systeme est stable a contexte constant (cache de prompt)', () => {
  const config = { shopName: 'Nino Cards', returnPolicy: '14 jours' };
  assert.equal(systemPrompt(config), systemPrompt(config));
});

test('le message utilisateur masque les donnees sensibles du fil', () => {
  const message = userMessage({
    thread: {
      messages: [{ author: 'customer', text: 'Ma carte 4242 4242 4242 4242' }],
    },
    order: { reference: 'WN-1', trackingNumber: 'T1' },
  });
  assert.match(message, /\[CARTE_MASQUEE\]/);
  assert.doesNotMatch(message, /4242 4242/);
  assert.match(message, /WN-1/);
});

// -------------------------------------------------------------- taxonomie

test('toute intention a une route valide et un libelle', () => {
  for (const [key, meta] of Object.entries(INTENTS)) {
    assert.ok(Object.values(ROUTE).includes(meta.route), `route invalide pour ${key}`);
    assert.ok(meta.label?.length > 2, `libelle manquant pour ${key}`);
    assert.ok(Array.isArray(meta.requires));
  }
});

test('missingContext detecte les champs vides et inconnus', () => {
  assert.deepEqual(missingContext('order_status', {}), ['carrier', 'trackingNumber', 'trackingUrl']);
  assert.deepEqual(
    missingContext('order_status', { carrier: 'Colissimo', trackingNumber: ' ', trackingUrl: 'https://x' }),
    ['trackingNumber'],
  );
  assert.deepEqual(missingContext('greeting_thanks', {}), []);
});

// -------------------------------------------------------------- garde-fous

test('hourInTimeZone renvoie l\'heure locale du fuseau', () => {
  const ms = Date.parse('2026-03-10T14:00:00Z');
  assert.equal(hourInTimeZone(ms, 'Europe/Paris'), 15); // UTC+1 en mars
  assert.equal(hourInTimeZone(ms, 'UTC'), 14);
});

test('containsMoneyOrLegal reconnait les formulations courantes', () => {
  for (const text of [
    'je veux un remboursement',
    'je vais faire un litige',
    'je contacte mon avocat',
    'PayPal va trancher',
    "c'est une arnaque",
  ]) {
    assert.ok(containsMoneyOrLegal(text), `non detecte : ${text}`);
  }
});

test('containsMoneyOrLegal ne se declenche pas sur un message neutre', () => {
  assert.equal(containsMoneyOrLegal('Bonjour, ou est mon colis ?'), false);
  assert.equal(containsMoneyOrLegal('Merci pour la carte, elle est superbe'), false);
});

test('containsAbuse reste silencieux sur un client simplement presse', () => {
  assert.equal(containsAbuse("Ca fait 3 semaines, c'est long quand meme"), false);
});

// ---------------------------------------------------------- export commandes

test('parseCsv gere les guillemets, separateurs et sauts de ligne', () => {
  const rows = parseCsv('a,b\n"x, avec virgule","y ""cite"""\n');
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['x, avec virgule', 'y "cite"'],
  ]);
});

test('parseCsv accepte le point-virgule (exports FR)', () => {
  assert.deepEqual(parseCsv('a;b\n1;2'), [
    ['a', 'b'],
    ['1', '2'],
  ]);
});

test('resolveMapping reconnait des en-tetes anglais', () => {
  const mapping = resolveMapping(['Order ID', 'Buyer Username', 'Tracking Number', 'Carrier']);
  assert.equal(mapping.reference, 0);
  assert.equal(mapping.buyer, 1);
  assert.equal(mapping.trackingNumber, 2);
  assert.equal(mapping.carrier, 3);
});

test('resolveMapping reconnait des en-tetes francais accentues', () => {
  const mapping = resolveMapping(['Numéro de commande', 'Acheteur', 'Numéro de suivi', 'Transporteur']);
  assert.equal(mapping.reference, 0);
  assert.equal(mapping.buyer, 1);
  assert.equal(mapping.trackingNumber, 2);
  assert.equal(mapping.carrier, 3);
});

test('trackingUrlFor construit un lien pour les transporteurs connus', () => {
  assert.match(trackingUrlFor('Colissimo', '6A123'), /laposte\.fr.*6A123/);
  assert.match(trackingUrlFor('Mondial Relay', '8H1'), /mondialrelay\.fr.*8H1/);
  assert.match(trackingUrlFor('UPS Standard', '1Z999'), /ups\.com.*1Z999/);
});

test('trackingUrlFor rend une chaine vide si le transporteur est inconnu', () => {
  // Champ vide => garde-fou missing_context => relecture humaine. C'est le
  // comportement voulu : jamais de lien devine au hasard.
  assert.equal(trackingUrlFor('Transporteur Maison', '123'), '');
  assert.equal(trackingUrlFor('', '123'), '');
  assert.equal(trackingUrlFor('Colissimo', ''), '');
});

test('trackingUrlFor encode le numero de suivi', () => {
  assert.match(trackingUrlFor('Colissimo', 'A B/C'), /A%20B%2FC/);
});

// =====================================================================
// Briques de l'integration API Whatnot
// =====================================================================

import {
  CARRIERS,
  carrierLabel,
  carrierTrackingUrl,
  serviceKind,
  serviceLabel,
} from '../core/carriers.js';
import {
  buyerUsernameOf,
  normalizeOrder,
  normalizeShipment,
  slugFromUrl,
  fulfillmentOf,
  formatDeadline,
  buildOrderContext,
} from '../core/order-context.js';
import { extractReferences, titleMatchScore, significantTokens } from '../core/references.js';
import { shippedLine } from '../core/templates.js';
import { usesOrderData } from '../core/guardrails.js';

/** Enumeration `carrier` de l'API Whatnot, relevee sur le schema reel. */
const API_CARRIERS = [
  'abf_byol', 'australia_post', 'austrian_post_byol', 'bluegrace_byol', 'canada_post', 'chitchats',
  'chronopost', 'colissimo', 'deutsche_post', 'dhl', 'dhl_au', 'dhl_be_nl', 'dhl_de', 'dhl_fr',
  'dhl_gb', 'dpd_de', 'dpd_uk', 'estes_byol', 'fedex', 'freight_quote_byol', 'gls', 'gofo',
  'hermes_uk', 'kuehne_nagel_byol', 'la_poste', 'mondial_relay', 'post_nl', 'royal_mail', 'uniuni',
  'ups', 'usps', 'xpo_byol',
];

test('transporteurs : chaque code de l\'API a un libelle', () => {
  for (const code of API_CARRIERS) {
    assert.ok(CARRIERS[code]?.label, `libelle manquant pour ${code}`);
  }
});

test('transporteurs : les transporteurs francais courants ont un lien de suivi', () => {
  for (const code of ['colissimo', 'la_poste', 'mondial_relay', 'chronopost', 'gls', 'ups', 'dhl_fr']) {
    assert.match(carrierTrackingUrl(code, 'ABC123'), /^https:\/\/.+ABC123/, code);
  }
});

test('transporteurs : pas de lien invente pour le fret ou un code inconnu', () => {
  assert.equal(carrierTrackingUrl('xpo_byol', '1'), '');
  assert.equal(carrierTrackingUrl('transporteur_futur', '1'), '');
  assert.equal(carrierTrackingUrl('colissimo', ''), '');
  assert.equal(carrierTrackingUrl('', '1'), '');
});

test('transporteurs : le numero de suivi est encode dans l\'URL', () => {
  assert.match(carrierTrackingUrl('colissimo', 'A B/C'), /A%20B%2FC/);
});

test('transporteurs : un code inconnu reste lisible', () => {
  assert.equal(carrierLabel('nouveau_transporteur'), 'Nouveau Transporteur');
  assert.equal(carrierLabel('xyz_byol'), 'XYZ');
  assert.equal(carrierLabel(''), '');
});

test('transporteurs : nature du service de livraison', () => {
  assert.equal(serviceKind('colissimo_pick_up_point'), 'pickup_point');
  assert.equal(serviceKind('mondial_relay_pick_up_point'), 'pickup_point');
  assert.equal(serviceKind('colissimo_home_c2c'), 'home');
  assert.equal(serviceKind('express'), '');
  assert.equal(serviceLabel('colissimo_pick_up_point'), 'en point relais');
  assert.equal(serviceLabel(''), '');
});

test('contexte : d\'un acheteur, seul le pseudo est lu', () => {
  assert.equal(buyerUsernameOf(null), '');
  assert.equal(buyerUsernameOf({}), '');
  assert.equal(buyerUsernameOf({ id: 7, username: 'marie' }), 'marie');
  // Nom, adresse, e-mail : jamais extraits.
  assert.equal(buyerUsernameOf({ display_name: 'Marie L.', email: 'm@x.fr', address: '1 rue X' }), '');
});

test('contexte : aucune donnee acheteur dans une commande ou un colis normalises', () => {
  const buyer = { id: 7, username: 'marie', display_name: 'Marie L.', email: 'marie@exemple.fr' };
  const recipient = { full_name: 'Marie Lecoq', address: { line1: '12 rue des Lilas', city: 'Lyon' } };
  const order = normalizeOrder({ id: '1', buyer, amounts: {} });
  const shipment = normalizeShipment({ id: '2', recipient, tracking: {} });
  const context = buildOrderContext({ order, shipments: [shipment] });
  for (const value of [order, shipment, context]) {
    const dump = JSON.stringify(value);
    assert.doesNotMatch(dump, /marie|Lecoq|Lilas|Lyon|exemple\.fr/i);
  }
});

test('contexte : normalisation d\'une commande et d\'un colis reels', () => {
  const order = normalizeOrder({
    id: '1700000001',
    url: 'https://www.whatnot.com/dashboard/orders/Aa1Bb2Cc3Dd4Ee5Ff6Gg7H',
    status: 'pending_fulfillment',
    buyer: null,
    amounts: { total: { amount: '4', currency: 'EUR' } },
    created_at: '2026-12-20T21:18:54.874Z',
    cancelled_at: null,
  });
  assert.equal(order.slug, 'Aa1Bb2Cc3Dd4Ee5Ff6Gg7H');
  assert.equal(order.totalAmount, 4);
  assert.equal('buyer' in order, false);

  const shipment = normalizeShipment({
    id: '44000001',
    status: 'delivered',
    recipient: null,
    tracking: { carrier: 'colissimo', service: 'colissimo_home_c2c', tracking_code: '8J00000000017' },
    required_actions: [],
  });
  assert.equal(shipment.trackingCode, '8J00000000017');
  assert.equal(shipment.carrierCode, 'colissimo');
});

test('contexte : identifiant extrait de l\'URL du dashboard', () => {
  assert.equal(slugFromUrl('https://www.whatnot.com/dashboard/orders/Aa1Bb2Cc3Dd4Ee5Ff6Gg7H'), 'Aa1Bb2Cc3Dd4Ee5Ff6Gg7H');
  assert.equal(slugFromUrl('https://www.whatnot.com/dashboard/orders/abc12345?tab=1'), 'abc12345');
  assert.equal(slugFromUrl(''), '');
  assert.equal(slugFromUrl('https://www.whatnot.com/dashboard/shipments/xyz'), '');
});

test('contexte : avancement deduit des faits, pas des libelles', () => {
  assert.equal(fulfillmentOf({ cancelledAt: '2026-01-01' }, { trackingCode: 'X' }), 'cancelled');
  assert.equal(fulfillmentOf({ status: 'cancelled' }, null), 'cancelled');
  assert.equal(fulfillmentOf({}, { status: 'delivered', trackingCode: 'X' }), 'delivered');
  assert.equal(fulfillmentOf({}, { status: 'statut_inconnu', trackingCode: 'X' }), 'shipped');
  assert.equal(fulfillmentOf({}, { status: 'created', trackingCode: '' }), 'pending');
  assert.equal(fulfillmentOf({ status: 'pending_fulfillment' }, null), 'pending');
});

test('contexte : la date limite designe le bon jour', () => {
  // 23:00 UTC = minuit a Paris : c'est la FIN du lundi 21, pas le mardi 22.
  assert.equal(formatDeadline('2026-12-21T23:00:00.000Z', 'fr'), 'lundi 21 décembre');
  assert.equal(formatDeadline('2026-12-21T23:00:00.000Z', 'en'), 'Monday 21 December');
  // Heure d'ete : minuit a Paris = 22:00 UTC.
  assert.equal(formatDeadline('2026-07-14T22:00:00.000Z', 'fr'), 'mardi 14 juillet');
  assert.equal(formatDeadline('pas une date', 'fr'), '');
});

test('contexte : la date limite disparait une fois le colis parti', () => {
  const order = { id: '1', items: [] };
  const base = { id: 's', carrierCode: 'colissimo', service: '', requiredActions: [], dropoffDue: '2026-12-21T23:00:00.000Z' };
  const pending = buildOrderContext({ order, shipments: [{ ...base, status: 'created', trackingCode: '' }] });
  assert.equal(pending.shipByDate, 'lundi 21 décembre');
  const shipped = buildOrderContext({ order, shipments: [{ ...base, status: 'x', trackingCode: 'T1' }] });
  assert.equal(shipped.shipByDate, '');
  assert.equal(shipped.trackingNumber, 'T1');
});

test('contexte : quantites dans le resume des articles', () => {
  const context = buildOrderContext({
    order: { id: '1' },
    items: [{ title: 'mug Evoli', quantity: 2 }, { title: 'bol', quantity: 1 }],
  });
  assert.equal(context.items, '2 × mug Evoli, bol');
});

test('references : numero de commande, lien du dashboard, identifiant opaque', () => {
  assert.deepEqual(extractReferences('ma commande 1700000001 svp'), ['1700000001']);
  assert.deepEqual(
    extractReferences('voir https://www.whatnot.com/dashboard/orders/Aa1Bb2Cc3Dd4Ee5Ff6Gg7H'),
    ['Aa1Bb2Cc3Dd4Ee5Ff6Gg7H'],
  );
  assert.deepEqual(extractReferences('ref Aa1Bb2Cc3Dd4Ee5Ff6Gg7H merci'), ['Aa1Bb2Cc3Dd4Ee5Ff6Gg7H']);
});

test('references : un numero de telephone ou un prix n\'est pas une commande', () => {
  assert.deepEqual(extractReferences('appelez-moi au 0612345678'), []);
  assert.deepEqual(extractReferences('j\'ai paye 12,50 euros le 21/12/2026'), []);
  assert.deepEqual(extractReferences(''), []);
  assert.deepEqual(extractReferences(undefined), []);
});

test('references : pas de doublon', () => {
  assert.deepEqual(extractReferences('1700000001 oui la 1700000001'), ['1700000001']);
});

test('references : ressemblance entre un titre d\'article et un message', () => {
  assert.equal(titleMatchScore('bol pokémon', 'mon BOL Pokemon est cassé'), 1);
  assert.equal(titleMatchScore('carte Dracaufeu PSA 9', 'ou est mon colis'), 0);
  assert.equal(titleMatchScore('', 'quoi que ce soit'), 0);
  assert.deepEqual(significantTokens('Le lot de 3 cartes pour mon fils'), ['cartes', 'fils']);
});

test('gabarits : phrase d\'expedition selon le mode de livraison et la langue', () => {
  assert.match(shippedLine('pickup_point', 'fr'), /point relais/);
  assert.match(shippedLine('home', 'fr'), /à domicile/);
  assert.equal(shippedLine('', 'fr'), 'Votre commande est bien partie.');
  assert.match(shippedLine('pickup_point', 'en'), /pickup point/);
  assert.equal(shippedLine(undefined, 'en'), 'Your order has shipped.');
});

test('garde-fous : quelles intentions divulguent des donnees de commande', () => {
  assert.equal(usesOrderData('order_status'), true);
  assert.equal(usesOrderData('shipping_delay'), true);
  assert.equal(usesOrderData('greeting_thanks'), false);
  assert.equal(usesOrderData('invoice_request'), false);
  assert.equal(usesOrderData('combined_shipping'), false);
});
