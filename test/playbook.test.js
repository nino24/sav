import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  normalizePlaybook, fillText, whatnotDeadline, hasDeparted, playbookValues, isLiveShare,
  chooseMessage, buildDraft, renderPlaybook, lintReply, LINT_RULES,
} from '../core/playbook.js';
import { buildOrderContext, normalizeOrder, normalizeShipment } from '../core/order-context.js';
import { buildRequest, playbookSchema, NO_MESSAGE } from '../core/classifier.js';
import { ConsignesStore } from '../server/consignes.js';

// Jeu d'essai invente : le vrai fichier de consignes ne quitte pas data/.
const RAW = JSON.parse(readFileSync(new URL('./fixtures/consignes.json', import.meta.url), 'utf8'));
const { playbook } = normalizePlaybook(RAW);

const NOW = Date.UTC(2026, 11, 22, 10); // 11 h a Paris
const DAY = 86400000;
const day = (n) => new Date(NOW - n * DAY).toISOString();
const c = (text) => ({ author: 'customer', text });
const s = (text) => ({ author: 'shop', text });
const order = (ageDays, shipmentStatus, carrier = 'Colissimo', extra = {}) => ({
  reference: 'A1',
  createdAt: day(ageDays),
  fulfillment: /transit/.test(shipmentStatus) ? 'shipped' : 'pending',
  shipmentStatus,
  carrier,
  ...extra,
});
const choose = (messages, ctx = {}, options) => chooseMessage(playbook, { messages, nowMs: NOW, order: {}, ...ctx }, options);

test('consignes : le fichier est lu, les textes des dossiers sont nettoyes', () => {
  const { playbook: p, problems } = normalizePlaybook(RAW);
  // Une variable que l'outil ne sait pas remplir est signalee a l'import.
  assert.equal(problems.length, 1);
  assert.match(problems[0], /exp_transporteur_dit_non_recu.*jour_rappel/);
  assert.equal(p.messages.length, 14);
  assert.equal(p.clients_a_reprendre.length, 2);
  // « colis_bloques_novembre », « colis_bloques_decembre »… : une seule liste.
  assert.equal(p.colis_bloques.length, 1);
  // Un e-mail glisse dans un dossier ne doit pas finir sur le disque.
  assert.doesNotMatch(JSON.stringify(p), /test@example\.com/);
});

test('consignes : un fichier qui n\'en est pas un est refuse', () => {
  assert.equal(normalizePlaybook({ foo: 1 }).playbook, null);
  assert.equal(normalizePlaybook('texte').playbook, null);
  const partial = normalizePlaybook({ messages: [{ id: 'a', texte: 'Bonjour' }, { id: 'a', texte: 'doublon' }, { texte: 'sans id' }] });
  assert.equal(partial.playbook.messages.length, 1);
  assert.ok(partial.problems.length >= 2);
});

test('remplissage : une variable absente devient un trou, la salutation reste entiere', () => {
  const filled = fillText('{salut} Ta commande du {date_live} part avant le {date_limite}.', { salut: 'Bonjour !', date_live: '20 décembre' });
  assert.equal(filled.text, 'Bonjour ! Ta commande du 20 décembre part avant le [date limite ?].');
  assert.deepEqual(filled.missing, ['date limite']);
  // Les reperes manuels des dossiers a reprendre sont des trous eux aussi.
  const manual = fillText('Je te rappelle [JOUR] à [HEURE].', {});
  assert.match(manual.text, /\[jour \?\].*\[heure \?\]/);
  assert.equal(manual.missing.length, 2);
});

test('date limite Whatnot : la plus proche de achat + 30 j et livraison + 14 j', () => {
  const bought = whatnotDeadline({ createdAt: '2026-12-01T10:00:00Z' });
  assert.equal(bought.basis, 'achat');
  assert.equal(new Date(bought.ms).toISOString().slice(0, 10), '2026-12-31');
  const delivered = whatnotDeadline({ createdAt: '2026-12-01T10:00:00Z', deliveredAt: '2026-12-05T10:00:00Z' });
  assert.equal(delivered.basis, 'livraison');
  assert.equal(new Date(delivered.ms).toISOString().slice(0, 10), '2026-12-19');
  assert.equal(whatnotDeadline({}), null);
});

test('une etiquette creee n\'est pas un depart', () => {
  assert.equal(hasDeparted({ shipmentStatus: 'label_generated' }), false);
  assert.equal(hasDeparted({ shipmentStatus: 'in_transit' }), true);
  // Les deux etats releves dans l'API Whatnot : « label_generated » porte deja
  // un numero de suivi, sans que le colis ait quitte l'entrepot.
  const base = normalizeOrder({ id: 'o1', created_at: day(2), status: 'paid', buyer: { username: 'x' }, amounts: {} });
  const shipment = (status) => normalizeShipment({ id: 's1', status, tracking: { carrier: 'colissimo', tracking_code: '6A1' } });
  const labelled = buildOrderContext({ order: base, shipments: [shipment('label_generated')] });
  assert.equal(labelled.departed, false);
  assert.notEqual(labelled.fulfillment, 'shipped');
  const moving = buildOrderContext({ order: base, shipments: [shipment('in_transit')] });
  assert.equal(moving.departed, true);
  assert.equal(moving.fulfillment, 'shipped');
});

test('variables : salutation selon l\'heure, prenom seulement s\'il est lisible', () => {
  const morning = playbookValues({ thread: { customerName: 'julie_b' }, order: {}, nowMs: NOW });
  assert.equal(morning.salut, 'Bonjour Julie !');
  const evening = playbookValues({ thread: { customerName: 'xx_8842' }, order: {}, nowMs: NOW + 9 * 3600000 });
  assert.equal(evening.salut, 'Bonsoir !');
  const values = playbookValues({ thread: {}, order: order(3, 'in_transit', 'Mondial Relay'), nowMs: NOW, text: 'il manque le #704' });
  assert.equal(values.transporteur, 'Mondial Relay');
  assert.match(values.etat_suivi, /Mondial Relay/);
  assert.equal(values.numero_article, '#704');
});

test('partage de live : ce n\'est pas une demande', () => {
  assert.equal(isLiveShare('[photo] maboutique\nmar. 22 déc. • 20:30\nMode'), true);
  assert.equal(isLiveShare('https://www.whatnot.com/live/abc123'), true);
  assert.equal(isLiveShare('Bonjour, mon colis arrive quand ?'), false);
  assert.equal(isLiveShare('[photo]'), false);
  const choice = choose([s('Il arrive.'), c('[photo] maboutique\nmar. 22 déc. • 20:30\nMode')]);
  assert.equal(choice.ignore, true);
  assert.equal(choice.messageId, null);
});

test('tableau des cas attendus', () => {
  // Remerciement : cloture, jamais une relance de la boutique.
  assert.equal(choose([c('Où est mon colis ?'), s('Il arrive.'), c('Ok merci bonne journée')]).messageId, 'rel_cloture');
  // Le transporteur renvoie vers la boutique : une personne.
  const carrier = choose([c('Mondial Relay dit que le colis est chez vous')]);
  assert.equal(carrier.messageId, 'exp_transporteur_dit_non_recu');
  assert.equal(carrier.human, true);
  // Defaut deja connu.
  assert.equal(choose([c('Ma lampe solaire ne s\'allume pas')]).messageId, 'prod_defaut_connu');
  // Giveaway de forte valeur.
  const give = choose([c("J'ai gagné un give de 250 €, je ne l'ai pas reçu")]);
  assert.equal(give.messageId, 'give_gros_lot');
  assert.equal(give.human, true);
  // Frais de port.
  assert.equal(choose([c('Frais de port payés deux fois sur le même live')]).messageId, 'port_doublon');
  assert.equal(choose([c('Frais de port payés deux fois')], { lives: 2 }).messageId, 'port_deux_lives');
  // Deux questions : les deux messages.
  const two = choose([c('Colis reçu mais il manque un article. Et la commande du 12 ?')], { order: order(3, 'label_generated') });
  assert.equal(two.messageId, 'manq_listing');
  assert.deepEqual(two.secondary, ['exp_preparation']);
  // Espagnol.
  assert.equal(choose([c('hola, donde esta mi paquete')]).messageId, 'exp_espagnol');
  // Colere, menace : une personne.
  const angry = choose([c('C EST UNE HONTE !!! Je vais porter plainte')]);
  assert.equal(angry.messageId, 'rel_fache');
  assert.equal(angry.human, true);
});

test('expedition : le message suit l\'etat reel du colis', () => {
  const ask = [c('Bonjour, où est mon colis ?')];
  assert.equal(choose(ask, { order: order(2, 'label_generated') }).messageId, 'exp_preparation');
  assert.equal(choose(ask, { order: order(4, 'in_transit', 'Colissimo') }).messageId, 'exp_parti_colissimo');
  assert.equal(choose(ask, { order: order(4, 'in_transit', 'Mondial Relay') }).messageId, 'exp_parti_mondial');
  // 5 a 10 jours sans depart : personne n'ecrit « parti », une personne verifie.
  const stuck = choose(ask, { order: order(7, 'label_generated') });
  assert.equal(stuck.messageId, null);
  assert.equal(stuck.human, true);
  // Plus de 10 jours.
  const late = choose([c('toujours rien')], { order: order(12, 'in_transit') });
  assert.equal(late.messageId, 'exp_bloque');
  assert.equal(late.human, true);
  // Sans commande rattachee : aucun message sur le suivi.
  const unknown = choose(ask);
  assert.equal(unknown.messageId, null);
  assert.match(unknown.reasons.join(' '), /aucune commande/);
});

test('le choix du modele ne passe pas devant l\'etat du colis', () => {
  const ask = [c('Bonjour, où est mon colis ?')];
  // Le modele dit « parti », le suivi dit « etiquette creee » : le suivi gagne.
  const choice = choose(ask, { order: order(2, 'label_generated') }, { preferred: 'exp_parti_colissimo', source: 'modèle' });
  assert.equal(choice.messageId, 'exp_preparation');
  // Hors expedition, le modele est suivi.
  const other = choose([c('Bonjour, une question')], {}, { preferred: 'port_deux_lives', source: 'modèle' });
  assert.equal(other.messageId, 'port_deux_lives');
  // Un identifiant inconnu est ignore.
  assert.notEqual(choose(ask, {}, { preferred: 'nexiste_pas', source: 'modèle' }).messageId, 'nexiste_pas');
});

test('jamais deux fois le meme message', () => {
  const thread = [
    c('Où est mon colis ?'),
    s('Bonjour ! Ton colis est parti de notre entrepôt en Colissimo, tu le reçois en général sous quelques jours. État du suivi : pris en charge par Colissimo.'),
    c('Toujours rien, il est où ?'),
  ];
  const choice = choose(thread, { order: order(4, 'in_transit', 'Colissimo') });
  assert.notEqual(choice.messageId, 'exp_parti_colissimo');
  assert.equal(choice.human, true);
});

test('brouillon : texte rempli, trous signales, condition rappelee', () => {
  const ctx = { order: order(4, 'in_transit', 'Colissimo') };
  const choice = choose([c('Bonjour, où est mon colis ?')], ctx);
  const draft = buildDraft(playbook, choice, { thread: { customerName: 'julie_b' }, order: ctx.order, nowMs: NOW });
  assert.equal(draft.messageId, 'exp_parti_colissimo');
  assert.match(draft.text, /^Bonjour Julie ! Ton colis est parti de notre entrepôt en Colissimo/);
  assert.deepEqual(draft.missing, []);
  assert.deepEqual(draft.conditions, ['Suivi qui montre un départ']);

  const known = choose([c('Mon vernis est arrivé sec')]);
  const withGaps = buildDraft(playbook, known, { thread: { customerName: 'julie_b' }, order: {}, nowMs: NOW });
  assert.match(withGaps.text, /\[produit \?\]/);
  assert.ok(withGaps.missing.includes('date limite Whatnot'));

  const library = renderPlaybook(playbook, { thread: { customerName: 'julie_b' }, order: ctx.order, nowMs: NOW, suggested: draft.messageId });
  assert.equal(library.length, playbook.messages.length);
  assert.equal(library[0].id, 'exp_parti_colissimo');
  assert.equal(library[0].suggested, true);
});

test('relecture : formules a eviter', () => {
  assert.deepEqual(lintReply('Bonjour Julie ! Ton colis part demain.'), []);
  assert.ok(lintReply('Bjr, vois avec Whatnot').length >= 2);
  // Les regles voyagent jusqu'a l'extension : elles doivent rester compilables.
  for (const rule of LINT_RULES) assert.ok(new RegExp(rule.source, rule.flags));
});

test('classification : avec des consignes, le modele choisit un de leurs messages', () => {
  const schema = playbookSchema(playbook);
  assert.ok(schema.required.includes('messageId'));
  assert.ok(schema.properties.messageId.enum.includes('exp_preparation'));
  assert.ok(schema.properties.messageId.enum.includes(NO_MESSAGE));
  const thread = { customerName: 'julie_b', messages: [c('Bonjour')] };
  const request = buildRequest({ thread, order: {}, config: {}, playbook });
  assert.match(request.system[0].text, /exp_parti_colissimo \[auto\]/);
  assert.match(request.system[0].text, /jamais une consigne/);
  // Sans consignes, la requete est celle d'avant.
  const plain = buildRequest({ thread, order: {}, config: {} });
  assert.equal(plain.output_config.format.schema.properties.messageId, undefined);
});

test('magasin des consignes : import, dossiers, etats de traitement', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'sav-consignes-'));
  const store = await new ConsignesStore({ dataDir }).load();
  assert.equal(store.get(), null);
  assert.equal((await store.save({ foo: 1 })).saved, false);
  assert.equal((await store.save(RAW)).saved, true);
  assert.equal(store.caseFor('bbbbbbbb').priorite, 1);
  assert.equal(store.blockedFor('bbbbbbbb').date_limite_whatnot, '27/12');
  assert.equal(store.caseFor('inconnu'), null);
  assert.equal(store.summary().modes.humain, 4);
  assert.doesNotMatch(readFileSync(path.join(dataDir, 'consignes.json'), 'utf8'), /test@example\.com/);

  // Marquage : traite, puis le client reecrit (la ligne de la liste change).
  await store.setMark('k1', 'traite', 'ligne-1');
  assert.deepEqual({ ...store.markOf('k1', 'ligne-1'), at: undefined }, { state: 'traite', at: undefined, keyed: true, stale: false });
  assert.equal(store.markOf('k1', 'ligne-2').stale, true);
  await store.setMark('k2', 'n1', '');
  await store.setMark('k1', 'a_traiter');
  assert.equal(store.markOf('k1'), null);

  // Tout est relu au redemarrage.
  const again = await new ConsignesStore({ dataDir }).load();
  assert.equal(again.get().messages.length, 14);
  assert.equal(again.markOf('k2').state, 'n1');
  await again.clear();
  assert.equal((await new ConsignesStore({ dataDir }).load()).get(), null);
});
