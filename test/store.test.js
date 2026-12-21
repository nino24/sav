/**
 * Tests du journal d'audit et de l'etat des fils.
 *
 * L'enjeu : le garde-fou `auto_reply_loop` s'appuie sur un compteur reconstruit
 * depuis le journal. S'il se reinitialise au redemarrage du relais, un fil peut
 * recevoir deux reponses automatiques de suite — exactement ce qu'on veut eviter.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { countTrailingCustomerMessages, lastCustomerMessage } from '../core/thread.js';

// DATA_DIR est lu a l'import de config.js : on l'oriente vers un dossier
// temporaire avant de charger les modules qui en dependent.
const dir = await mkdtemp(path.join(tmpdir(), 'sav-test-'));
process.env.SAV_DATA_DIR = dir;

const store = await import('../server/store.js');

test.after(() => rm(dir, { recursive: true, force: true }));

// ------------------------------------------------------------ core/thread

test('countTrailingCustomerMessages compte les relances consecutives', () => {
  assert.equal(countTrailingCustomerMessages([{ author: 'customer' }]), 1);
  assert.equal(
    countTrailingCustomerMessages([
      { author: 'customer' },
      { author: 'shop' },
      { author: 'customer' },
      { author: 'customer' },
      { author: 'customer' },
    ]),
    3,
  );
});

test('countTrailingCustomerMessages renvoie au moins 1', () => {
  assert.equal(countTrailingCustomerMessages([]), 1);
  assert.equal(countTrailingCustomerMessages([{ author: 'shop' }]), 1);
});

test('lastCustomerMessage prend bien le dernier message du client', () => {
  assert.equal(
    lastCustomerMessage([
      { author: 'customer', text: 'premier' },
      { author: 'shop', text: 'reponse' },
      { author: 'customer', text: 'dernier' },
    ]),
    'dernier',
  );
  assert.equal(lastCustomerMessage([{ author: 'shop', text: 'x' }]), '');
});

// ------------------------------------------------------------- etat des fils

test('un fil inconnu part d\'un etat neutre', () => {
  const state = store.threadState('inconnu');
  assert.equal(state.autoRepliesSent, 0);
  assert.equal(state.humanRepliedAfterLastAuto, false);
  assert.equal(state.escalated, false);
});

test('un envoi automatique incremente le compteur du fil et le quota horaire', async () => {
  const now = Date.now();
  await store.record({
    type: 'outcome',
    at: new Date(now).toISOString(),
    decisionId: 'd1',
    threadId: 'fil-A',
    action: 'auto_send',
    status: 'sent',
  });
  assert.equal(store.threadState('fil-A').autoRepliesSent, 1);
  assert.equal(store.counters(now).autoSentThisHour, 1);
});

test('une reponse humaine coupe l\'automatique sur le fil', async () => {
  await store.record({
    type: 'outcome',
    at: new Date().toISOString(),
    decisionId: 'd2',
    threadId: 'fil-A',
    status: 'sent_by_human',
  });
  assert.equal(store.threadState('fil-A').humanRepliedAfterLastAuto, true);
});

test('une decision d\'escalade marque le fil', async () => {
  await store.record({
    type: 'decision',
    at: new Date().toISOString(),
    decisionId: 'd3',
    threadId: 'fil-B',
    action: 'escalate',
    intent: 'legal_threat',
  });
  assert.equal(store.threadState('fil-B').escalated, true);
});

test('hydrate reconstruit l\'etat des fils apres redemarrage', async () => {
  const { lines } = await store.hydrate();
  assert.ok(lines >= 3);
  // Les compteurs survivent au redemarrage : c'est ce qui empeche une seconde
  // reponse automatique sur un fil deja traite.
  assert.equal(store.threadState('fil-A').autoRepliesSent, 1);
  assert.equal(store.threadState('fil-A').humanRepliedAfterLastAuto, true);
  assert.equal(store.threadState('fil-B').escalated, true);
});

test('hydrate est idempotent : deux appels ne doublent pas les compteurs', async () => {
  await store.hydrate();
  const once = store.threadState('fil-A').autoRepliesSent;
  await store.hydrate();
  assert.equal(store.threadState('fil-A').autoRepliesSent, once);
});

test('le quota horaire ignore les envois des heures precedentes', async () => {
  const old = Date.now() - 5 * 3600 * 1000;
  await store.record({
    type: 'outcome',
    at: new Date(old).toISOString(),
    decisionId: 'd4',
    threadId: 'fil-C',
    action: 'auto_send',
    status: 'sent',
  });
  await store.hydrate();
  // fil-C compte pour le fil, mais pas pour le quota de l'heure courante.
  assert.equal(store.threadState('fil-C').autoRepliesSent, 1);
  assert.equal(store.counters(Date.now()).autoSentThisHour, 1); // seul fil-A
});

test('hydrate ignore les lignes corrompues sans planter', async () => {
  const { appendFile } = await import('node:fs/promises');
  await appendFile(store.AUDIT_PATH, 'ceci n\'est pas du json\n', 'utf8');
  const result = await store.hydrate();
  assert.ok(result.lines > 0);
});

test('les decisions en attente sont consommables une seule fois', () => {
  store.stashPending('dx', { threadId: 'fil-D', action: 'auto_send', intent: 'order_status' });
  assert.equal(store.takePending('dx').threadId, 'fil-D');
  assert.equal(store.takePending('dx'), undefined);
});

test('stats agrege actions, intentions et garde-fous', async () => {
  await store.record({
    type: 'decision',
    at: new Date().toISOString(),
    decisionId: 'd5',
    threadId: 'fil-E',
    action: 'draft',
    intent: 'refund_request',
    blockedBy: ['intent_not_allowlisted', 'money_request_flagged'],
  });
  const s = await store.stats();
  assert.ok(s.total >= 2);
  assert.ok(s.byAction.draft >= 1);
  assert.ok(s.byIntent.refund_request.total >= 1);
  assert.ok(s.topBlockers.some((b) => b.id === 'money_request_flagged'));
  assert.ok(s.outcomes.sent >= 1);
});

test('le journal est bien du JSONL, une decision par ligne', async () => {
  const content = await readFile(store.AUDIT_PATH, 'utf8');
  const lines = content.split('\n').filter((l) => l.trim() && l.startsWith('{'));
  for (const line of lines) {
    assert.doesNotThrow(() => JSON.parse(line));
  }
});

test('stats : usage des reponses enregistrees, envoyees telles quelles ou retouchees', async () => {
  const at = new Date().toISOString();
  await store.record({ type: 'outcome', at, decisionId: 'r1', threadId: 'fil-R', status: 'sent', replyId: 'missing_item' });
  await store.record({ type: 'outcome', at, decisionId: 'r2', threadId: 'fil-R', status: 'sent_edited', replyId: 'missing_item' });
  await store.record({ type: 'outcome', at, decisionId: 'r3', threadId: 'fil-R', status: 'cancelled', replyId: 'missing_item' });
  await store.record({ type: 'outcome', at, decisionId: 'r4', threadId: 'fil-R', status: 'sent', replyId: 'ai' });
  const { topReplies } = await store.stats();
  assert.deepEqual(topReplies[0], { id: 'missing_item', count: 2, edited: 1 });
  assert.ok(topReplies.some((r) => r.id === 'ai' && r.count === 1));
});
