/**
 * Relais local.
 *
 * Il tourne sur le poste du salarie et n'ecoute que sur 127.0.0.1. Son role :
 *  - detenir la cle API (elle n'entre jamais dans le navigateur)
 *  - appliquer la politique de decision, de facon centralisee et identique pour
 *    l'extension et pour le runner Playwright
 *  - tenir le journal d'audit et les quotas
 *
 * Zero dependance hors SDK Anthropic : `node:http` suffit pour un service local
 * a quelques requetes par minute.
 */

import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import * as configStore from './config.js';
import * as store from './store.js';
import * as orders from './orders.js';
import { classify, RefusalError } from './anthropic.js';
import { decide, ACTION } from '../core/policy.js';
import { INTENTS, AUTO_SENDABLE } from '../core/intents.js';
import { countTrailingCustomerMessages, lastCustomerMessage } from '../core/thread.js';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 256 * 1024;

// Node >= 21.7 sait charger un .env sans dependance.
try {
  process.loadEnvFile?.('.env');
} catch {
  // Pas de .env : la cle vient de l'environnement.
}

const config = await configStore.load();
const hydrated = await store.hydrate();

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[sav] erreur non geree', err);
    send(res, 500, { error: 'internal_error', message: err.message });
  });
});

server.listen(config.port, HOST, () => {
  console.log(`[sav] relais pret sur http://${HOST}:${config.port}`);
  console.log(`[sav] journal d'audit : ${store.AUDIT_PATH} (${hydrated.lines} ligne(s) relues)`);
  console.log(`[sav] jeton d'acces  : ${config.token}`);
  console.log('[sav] Copiez ce jeton dans les options de l\'extension Chrome.');
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.warn(
      '[sav] ANTHROPIC_API_KEY absent de l\'environnement : le SDK tentera un profil `ant auth login`.',
    );
  }
});

async function handle(req, res) {
  const url = new URL(req.url, `http://${HOST}`);
  cors(req, res);

  if (req.method === 'OPTIONS') return send(res, 204, null);
  if (url.pathname === '/health') {
    return send(res, 200, { ok: true, version: 1 });
  }

  const current = await configStore.load();
  if (req.headers['x-sav-token'] !== current.token) {
    return send(res, 401, { error: 'unauthorized', message: 'Jeton absent ou invalide' });
  }

  const routeKey = `${req.method} ${url.pathname}`;
  switch (routeKey) {
    case 'POST /v1/triage':
      return triage(req, res, current);
    case 'POST /v1/outcome':
      return outcome(req, res);
    case 'GET /v1/config':
      return send(res, 200, publicConfig(current));
    case 'POST /v1/config': {
      const patch = await readJson(req);
      const updated = await configStore.update(patch);
      await store.record({
        type: 'config_change',
        at: new Date().toISOString(),
        patch: Object.keys(patch),
        killSwitch: updated.killSwitch,
      });
      return send(res, 200, publicConfig(updated));
    }
    case 'GET /v1/audit':
      return send(res, 200, { entries: await store.tail(Number(url.searchParams.get('limit')) || 50) });
    case 'GET /v1/stats':
      return send(res, 200, await store.stats());
    case 'GET /v1/intents':
      return send(res, 200, { intents: INTENTS, autoSendable: AUTO_SENDABLE });
    case 'GET /v1/orders':
      // Diagnostic de l'export commandes : combien de lignes, quelles colonnes
      // reconnues. C'est le premier endroit a regarder si « suivi de commande »
      // ne s'envoie jamais seul.
      return send(res, 200, await orders.describeMapping());
    default:
      return send(res, 404, { error: 'not_found', path: url.pathname });
  }
}

/**
 * Triage d'une conversation : classification puis decision.
 * Corps attendu : { threadId, thread: {customerName, messages[]}, order? }
 */
async function triage(req, res, current) {
  const body = await readJson(req);
  const threadId = String(body.threadId || '').trim();
  if (!threadId) return send(res, 400, { error: 'bad_request', message: 'threadId requis' });

  const messages = Array.isArray(body.thread?.messages) ? body.thread.messages : [];
  if (messages.length === 0) {
    return send(res, 400, { error: 'bad_request', message: 'thread.messages vide' });
  }

  const lastCustomer = lastCustomerMessage(messages);
  if (!lastCustomer) {
    return send(res, 400, { error: 'bad_request', message: 'aucun message client dans le fil' });
  }

  const nowMs = Date.now();
  const persisted = store.threadState(threadId);
  const thread = {
    customerName: body.thread?.customerName || '',
    messages,
    lastCustomerMessage: lastCustomer,
    unansweredCustomerMessages: countTrailingCustomerMessages(messages),
    autoRepliesSent: persisted.autoRepliesSent,
    humanRepliedAfterLastAuto: persisted.humanRepliedAfterLastAuto,
    escalated: persisted.escalated || Boolean(body.thread?.escalated),
  };
  // Contexte commande : celui fourni par l'appelant a priorite, sinon on le
  // cherche dans l'export Whatnot depose dans data/.
  let order = body.order && Object.keys(body.order).length
    ? body.order
    : await orders.lookup({ customerName: thread.customerName });

  let classified;
  try {
    classified = await classify({ thread, order, config: current });
  } catch (err) {
    // Aucune classification : on ne devine pas, la conversation part en
    // relecture humaine avec le motif technique.
    const decision = {
      action: ACTION.DRAFT,
      intent: 'other',
      intentLabel: 'Autre',
      reasons: [
        err instanceof RefusalError
          ? 'Le modele a decline la classification de ce message'
          : `Classification indisponible : ${err.message}`,
      ],
      blockedBy: ['classifier_unavailable'],
      reply: null,
      draft: null,
      missingInformation: [],
      priority: 'normal',
    };
    const decisionId = randomUUID();
    await store.record({
      type: 'decision',
      decisionId,
      at: new Date(nowMs).toISOString(),
      threadId,
      ...summarizeDecision(decision),
      error: err.message,
    });
    return send(res, 200, { decisionId, ...decision, autoSendDelayMs: 0 });
  }

  // Si le client cite une reference precise, elle prime sur la commande la plus
  // recente devinee a partir de son pseudo.
  const citedRef = classified.classification.orderReference;
  if (citedRef && citedRef !== order.reference) {
    const byRef = await orders.lookup({ reference: citedRef });
    if (byRef.reference) order = byRef;
  }

  const decision = decide({
    classification: classified.classification,
    thread,
    order,
    counters: store.counters(nowMs),
    config: current,
    nowMs,
  });

  const decisionId = randomUUID();
  store.stashPending(decisionId, { threadId, action: decision.action, intent: decision.intent });

  await store.record({
    type: 'decision',
    decisionId,
    at: new Date(nowMs).toISOString(),
    threadId,
    customerName: thread.customerName,
    lastCustomerMessage: truncate(thread.lastCustomerMessage, 500),
    ...summarizeDecision(decision),
    classification: classified.classification,
    order: { reference: order.reference, matchedBy: order.matchedBy, status: order.status },
    usage: classified.usage,
    model: classified.model,
  });

  return send(res, 200, {
    decisionId,
    ...decision,
    classification: classified.classification,
    autoSendDelayMs: decision.action === ACTION.AUTO_SEND ? current.autoSendDelayMs : 0,
  });
}

/**
 * Resultat effectif d'une decision, remonte par l'extension.
 * Corps : { decisionId, status, sentText? }
 * status : sent | sent_edited | sent_by_human | cancelled | failed
 */
async function outcome(req, res) {
  const body = await readJson(req);
  const decisionId = String(body.decisionId || '').trim();
  const status = String(body.status || '').trim();
  const allowed = ['sent', 'sent_edited', 'sent_by_human', 'cancelled', 'failed'];
  if (!decisionId || !allowed.includes(status)) {
    return send(res, 400, {
      error: 'bad_request',
      message: `decisionId requis et status dans ${allowed.join('|')}`,
    });
  }

  const stashed = store.takePending(decisionId) || {};
  const threadId = body.threadId || stashed.threadId;

  await store.record({
    type: 'outcome',
    at: new Date().toISOString(),
    decisionId,
    threadId,
    action: stashed.action,
    intent: stashed.intent,
    status,
    sentText: body.sentText ? truncate(body.sentText, 2000) : undefined,
    error: body.error,
  });

  return send(res, 200, { ok: true });
}

function summarizeDecision(decision) {
  return {
    action: decision.action,
    intent: decision.intent,
    intentLabel: decision.intentLabel,
    reasons: decision.reasons,
    blockedBy: decision.blockedBy,
    priority: decision.priority,
    replyText: decision.reply?.text,
  };
}

/** Configuration exposee au navigateur : sans le jeton ni la cle. */
function publicConfig(c) {
  const { token, ...rest } = c;
  return rest;
}

function cors(req, res) {
  const origin = req.headers.origin || '';
  // Seule l'extension (et les outils locaux) ont besoin d'appeler ce relais.
  if (origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://')) {
    res.setHeader('Access-Control-Allow-Origin', origin);
  }
  res.setHeader('Access-Control-Allow-Headers', 'content-type, x-sav-token');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Vary', 'Origin');
}

function send(res, status, payload) {
  if (payload === null) {
    res.writeHead(status);
    return res.end();
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  return res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Corps de requete trop volumineux'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`JSON invalide : ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
