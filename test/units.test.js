/** Tests des briques : gabarits, masquage, classifieur, export commandes. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { render, renderAutoReply, firstName, greetingLine, TEMPLATES, placeholdersOf } from '../core/templates.js';
import { redact, luhn } from '../core/redact.js';
import { normalize, OUTPUT_SCHEMA, systemPrompt, userMessage } from '../core/classifier.js';
import { INTENT_KEYS, INTENTS, AUTO_SENDABLE, missingContext, ROUTE } from '../core/intents.js';
import { hourInTimeZone, containsMoneyOrLegal, containsAbuse } from '../core/guardrails.js';
import { parseCsv, resolveMapping, trackingUrlFor } from '../server/orders.js';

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

test('chaque gabarit AUTO existe en francais', () => {
  for (const intent of AUTO_SENDABLE) {
    assert.ok(TEMPLATES[intent]?.fr, `gabarit fr manquant pour ${intent}`);
  }
});

test('les placeholders des gabarits sont tous alimentes par buildValues', () => {
  const known = new Set([
    'greeting',
    'sellerName',
    'shopName',
    'carrier',
    'trackingNumber',
    'trackingUrl',
    'shipByDate',
    'orderRef',
    'nextShowLabel',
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
  for (const intent of AUTO_SENDABLE) {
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
