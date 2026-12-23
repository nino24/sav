import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildReport, localDay } from '../core/report.js';
import { buildOrderContext, parcelLine, parcelAlerts } from '../core/order-context.js';

const TZ = 'Europe/Paris';
// 23 decembre 2026, 17 h a Paris.
const NOW = Date.UTC(2026, 11, 23, 16, 0);
const at = (hourUtc, minute = 0, day = 23) => new Date(Date.UTC(2026, 11, day, hourUtc, minute)).toISOString();
const A = 'aaaaaaaa11111111';
const B = 'bbbbbbbb22222222';
const C = 'cccccccc33333333';
const refOf = (id) => String(id || '').slice(0, 8);

const JOURNAL = [
  // hier : ne compte pas
  { type: 'decision', decisionId: 'd0', at: at(9, 0, 22), threadId: C, intentLabel: 'Hier', replyText: 'x' },
  { type: 'outcome', decisionId: 'd0', at: at(9, 1, 22), threadId: C, status: 'sent', sentText: 'réponse d\'hier' },
  // aujourd'hui
  { type: 'decision', decisionId: 'd1', at: at(8, 10), threadId: A, intent: 'reprise', intentLabel: 'À reprendre · Bouilloire manquante', replyText: 'Bonjour, désolé.' },
  { type: 'outcome', decisionId: 'd1', at: at(8, 12), threadId: A, status: 'sent_edited', sentText: 'Bonjour, vraiment désolé pour l\'attente.' },
  { type: 'mark', at: at(8, 12), threadId: A, state: 'traite' },
  { type: 'mark', at: at(9, 0), threadId: B, state: 'traite' },
  { type: 'mark', at: at(9, 30), threadId: C, state: 'traite' },
  { type: 'mark', at: at(9, 31), threadId: C, state: 'n1' },
  { type: 'decision', decisionId: 'd2', at: at(10, 0), threadId: B, intentLabel: 'Suivi', replyText: 'Votre colis' },
  { type: 'outcome', decisionId: 'd2', at: at(10, 1), threadId: B, status: 'failed', error: 'champ introuvable' },
  { type: 'link', at: at(11, 0), action: 'link', orderId: '1' },
  { type: 'export', at: at(12, 0), what: 'conversations' },
];

const PENDING = [
  { ref: 'cccccccc', since: at(9, 31), priorite: 2, sujet: 'Colis jamais reçu', raison: 'Relancée deux fois', verification: 'Chercher le colis', colis: 'En route · Colissimo 8J1', lastCustomer: 'Toujours   rien…', reponse: 'Bonjour,\nje fais chercher ton colis.' },
  { ref: 'dddddddd', since: at(7, 0, 20), priorite: 1, sujet: 'Remboursement demandé', reponse: '' },
];

test('jour civil dans le fuseau de la boutique', () => {
  assert.equal(localDay(Date.UTC(2026, 11, 23, 22, 59), TZ), '2026-12-23');
  // 23 h 30 UTC, c'est deja le lendemain a Paris.
  assert.equal(localDay(Date.UTC(2026, 11, 23, 23, 30), TZ), '2026-12-24');
  assert.equal(localDay('pas une date', TZ), '');
});

test('rapport : ce qui a ete fait aujourd\'hui, et seulement aujourd\'hui', () => {
  const report = buildReport({ entries: JOURNAL, nowMs: NOW, timeZone: TZ, refOf, pending: PENDING, counts: { todo: 4, resume: 9 }, names: { aaaaaaaa: 'marc_dupre', cccccccc: 'julie_r' } });
  assert.equal(report.day, '2026-12-23');
  assert.deepEqual(report.summary, { sent: 1, edited: 1, classified: 1, handedOver: 1, waiting: 2, failed: 1 });
  assert.match(report.text, /rapport du mercredi 23 décembre 2026/);
  assert.match(report.text, /1 réponse envoyée \(dont 1 retouchée avant envoi\)/);
  assert.match(report.text, /Reste à faire : 4 à traiter, 9 à reprendre/);
  assert.match(report.text, /1 envoi n'a pas abouti/);
  // La reponse d'hier n'y est pas.
  assert.doesNotMatch(report.text, /réponse d'hier/);
  // Heure de Paris, pseudo fourni par l'ecran, sujet sans le prefixe.
  assert.match(report.text, /09:12 {2}marc_dupre — Bouilloire manquante \(dossier repris, retouchée\)/);
  assert.match(report.subject, /rapport du 23\/12 : 1 réponse, 2 à décider/);
});

test('rapport : un dossier repondu n\'est pas compte comme classe sans reponse', () => {
  const report = buildReport({ entries: JOURNAL, nowMs: NOW, timeZone: TZ, refOf });
  const section = report.text.split('DOSSIERS CLASSÉS SANS RÉPONSE')[1];
  assert.match(section, /conversation bbbbbbbb/);
  assert.doesNotMatch(section, /aaaaaaaa/);
  // Marque « traite » puis « N+1 » le meme jour : seule la derniere compte.
  assert.doesNotMatch(section, /cccccccc/);
});

test('rapport : les dossiers du responsable, les plus urgents d\'abord, avec la reponse proposee', () => {
  const report = buildReport({ entries: JOURNAL, nowMs: NOW, timeZone: TZ, refOf, pending: PENDING, names: { cccccccc: 'julie_r' } });
  const section = report.text.split('À DÉCIDER PAR LE RESPONSABLE (2)')[1].split('RÉPONSES ENVOYÉES')[0];
  assert.ok(section.indexOf('Remboursement demandé') < section.indexOf('Colis jamais reçu'), 'P1 avant P2');
  assert.match(section, /1\. conversation dddddddd — Remboursement demandé {2}\[P1 · transmis le 20\/12\]/);
  assert.match(section, /Pas de réponse préparée : à rédiger\./);
  assert.match(section, /2\. julie_r — Colis jamais reçu/);
  assert.match(section, /Colis \(Whatnot\) : En route · Colissimo 8J1/);
  assert.match(section, /Dernier message du client : « Toujours rien… »/);
  assert.match(section, /\| Bonjour,\n {3}\| je fais chercher ton colis\./);
  assert.match(section, /Décision : /);
});

test('rapport : sans pseudo fourni, aucune identite n\'apparait', () => {
  const report = buildReport({ entries: JOURNAL, nowMs: NOW, timeZone: TZ, refOf, pending: PENDING });
  assert.doesNotMatch(report.text, /marc_dupre|julie_r/);
  assert.match(report.text, /conversation aaaaaaaa/);
});

test('rapport : les prenoms masques par le journal sont expliques', () => {
  const entries = [
    { type: 'decision', decisionId: 'd9', at: at(8), threadId: A, intentLabel: 'Suivi', replyText: 'x' },
    { type: 'outcome', decisionId: 'd9', at: at(8, 1), threadId: A, status: 'sent', sentText: 'Bonjour [PRENOM], ton colis arrive.' },
  ];
  assert.match(buildReport({ entries, nowMs: NOW, timeZone: TZ, refOf }).text, /\[PRENOM\] : prénom du client, masqué/);
  assert.doesNotMatch(buildReport({ entries: JOURNAL, nowMs: NOW, timeZone: TZ, refOf }).text, /masqué dans le journal/);
});

test('rapport : journee vide', () => {
  const report = buildReport({ entries: [], nowMs: NOW, timeZone: TZ });
  assert.match(report.text, /0 réponse envoyée/);
  assert.match(report.text, /Aucun dossier en attente\./);
  assert.match(report.text, /RÉPONSES ENVOYÉES \(0\)\nAucune\./);
});

// ------------------------------------------------------------ etat du colis

const order = (extra = {}) => ({ id: '1700000001', status: 'pending_fulfillment', createdAt: '2026-12-10T10:00:00Z', ...extra });
const shipment = (extra = {}) => ({ id: 's1', status: 'created', carrierCode: 'colissimo', service: 'home', trackingCode: null, requiredActions: [], orderIds: [], ...extra });
const context = (o, s) => buildOrderContext({ order: o, shipments: s ? [s] : [], timeZone: TZ });

test('etat du colis en une ligne', () => {
  assert.equal(parcelLine({}), '');
  assert.equal(parcelLine(context(order())), 'Pas encore expédié');
  assert.match(parcelLine(context(order(), shipment({ dropoffDue: '2026-12-21T23:00:00Z' }))), /^Étiquette créée, pas encore pris en charge/);
  assert.match(parcelLine(context(order({ status: 'shipped' }), shipment({ status: 'in_transit', trackingCode: '8J1' }))), /^En route · .*8J1$/);
  assert.match(parcelLine(context(order({ status: 'delivered' }), shipment({ status: 'delivered', trackingCode: '8J1', updatedAt: '2026-12-14T09:00:00Z' }))), /^Livré le 14 décembre · .*8J1$/);
  assert.equal(parcelLine(context(order({ cancelledAt: '2026-12-11T00:00:00Z' }))), 'Commande annulée');
});

test('alertes colis : ce qui peut rendre fausse une reponse preparee a l\'avance', () => {
  assert.deepEqual(parcelAlerts({}), []);
  assert.deepEqual(parcelAlerts(context(order({ status: 'shipped' }), shipment({ status: 'in_transit', trackingCode: '8J1' })), NOW), []);
  assert.match(parcelAlerts(context(order({ status: 'delivered' }), shipment({ status: 'delivered', trackingCode: '8J1' })), NOW)[0], /comme livré/);
  assert.match(parcelAlerts(context(order({ cancelledAt: '2026-12-11T00:00:00Z' })), NOW)[0], /annulée/);
  // Date limite de depot depassee, colis pas parti.
  assert.match(parcelAlerts(context(order(), shipment({ dropoffDue: '2026-12-21T23:00:00Z' })), NOW)[0], /date limite de dépôt/);
  assert.deepEqual(parcelAlerts(context(order(), shipment({ dropoffDue: '2026-12-30T23:00:00Z' })), NOW), []);
});
