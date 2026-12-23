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
import { WhatnotClient } from './whatnot.js';
import { Catalog } from './catalog.js';
import { Links } from './links.js';
import { resolveOrder } from './resolve.js';
import { ReplyStore } from './replies.js';
import { identityKey } from './identity.js';
import { HistoryStore } from './history.js';
import { ProposalStore } from './proposals.js';
import { runAnalysis, lastAnalysis } from './analysis-run.js';
import { redact } from '../core/redact.js';
import { scrubMessage, parseAge } from '../core/history.js';
import { followUp, previewHint } from '../core/followup.js';
import { buildReport, localDay } from '../core/report.js';
import { conversationsCsv, repliesCsv, readJournal, shortId } from './export.js';
import { ConsignesStore, MARKS } from './consignes.js';
import { chooseMessage, buildDraft, renderPlaybook, fillText, messageTitle, playbookValues, LINT_RULES } from '../core/playbook.js';
import { parcelLine, parcelAlerts, FULFILLMENT } from '../core/order-context.js';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { VARIABLES, renderLibrary, renderTemplate, validateTemplate } from '../core/replies.js';
import { buildValues } from '../core/templates.js';
import { classify, historyLlm, RefusalError } from './anthropic.js';
import { decide, ACTION } from '../core/policy.js';
import { INTENTS, AUTO_SENDABLE } from '../core/intents.js';
import { countTrailingCustomerMessages, lastCustomerMessage } from '../core/thread.js';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 256 * 1024;
// Une conversation entiere, avec ses messages anciens, pese plus qu'un triage.
const MAX_HISTORY_BYTES = 6 * 1024 * 1024;

// Node >= 21.7 sait charger un .env sans dependance.
try {
  process.loadEnvFile?.('.env');
} catch {
  // Pas de .env : la cle vient de l'environnement.
}

const config = await configStore.load();

/** Empreinte d'une conversation : la meme dans le journal et dans l'historique. */
const threadKeyOf = (threadId) => identityKey(threadId, configStore.DATA_DIR);
/** Texte pret a etre journalise : ni pseudo, ni prenom, ni e-mail, ni telephone. */
const journalText = (text, pseudo = '', author = 'shop', max = 2000) =>
  truncate(scrubMessage(String(text ?? ''), pseudo, (t) => redact(t).text, { author }), max);

// Un journal ecrit par une version anterieure peut porter des identifiants de
// conversation en clair : on le met en conformite avant toute lecture.
const cleanedJournal = await store.pseudonymizeJournal(threadKeyOf, (text, pseudo) => journalText(text, pseudo, 'customer', 4000));
const hydrated = await store.hydrate();

// API Whatnot : catalogue local des commandes et colis, synchronise en
// arriere-plan. Sans jeton, le relais fonctionne comme avant, sur l'export CSV.
const whatnot = new WhatnotClient(configStore.whatnotEnv());
const catalog = new Catalog({
  client: whatnot,
  dataDir: configStore.DATA_DIR,
  timeZone: config.timeZone,
  window: config.whatnotSyncWindow,
  requestBudget: config.whatnotRequestBudget,
});
const links = new Links({ dataDir: configStore.DATA_DIR });
const replies = new ReplyStore({ dataDir: configStore.DATA_DIR });
await catalog.load();
await links.load();
await replies.load();

// Historique collecte par l'extension, et analyse qui en est tiree.
const history = new HistoryStore({ dataDir: configStore.DATA_DIR });

// Consignes de la boutique (messages types, dossiers a reprendre) et etats de
// traitement marques par l'equipe.
const consignes = await new ConsignesStore({ dataDir: configStore.DATA_DIR }).load();
const proposals = new ProposalStore({ dataDir: configStore.DATA_DIR });
await history.load();
/** Conversations non lues vues a la derniere collecte (anciennetes seules). */
const UNREAD_PATH = path.join(configStore.DATA_DIR, 'unread.json');
let unread = null;
try {
  unread = JSON.parse(await readFile(UNREAD_PATH, 'utf8'));
} catch {
  // Pas encore de collecte.
}

async function saveUnread(ages) {
  const days = ages.map((age) => parseAge(age)).map((ms) => (ms === null ? null : Math.floor(ms / 86400000)));
  const knownDays = days.filter((d) => d !== null);
  unread = {
    at: new Date().toISOString(),
    count: ages.length,
    underOneDay: knownDays.filter((d) => d < 1).length,
    oneToSevenDays: knownDays.filter((d) => d >= 1 && d <= 7).length,
    overSevenDays: knownDays.filter((d) => d > 7).length,
    unknownAge: days.length - knownDays.length,
    oldestDays: knownDays.length ? Math.max(...knownDays) : null,
  };
  await mkdir(configStore.DATA_DIR, { recursive: true });
  await writeFile(UNREAD_PATH, JSON.stringify(unread, null, 2), 'utf8');
}

/** Analyse en cours ou derniere analyse lancee depuis les options. */
const analysisJob = { state: 'idle', progress: '', startedAt: null, finishedAt: null, error: null, summary: null };

function startCatalogSync() {
  if (!catalog.configured) return;
  const run = () =>
    catalog.sync().then((report) => {
      if (report.error) console.warn(`[sav] synchronisation Whatnot en echec : ${report.error}`);
      else {
        console.log(
          `[sav] catalogue Whatnot a jour — ${catalog.orders.size} commande(s), ` +
            `${catalog.shipments.size} colis, ${report.requests} requete(s)`,
        );
      }
    });
  run();
  // unref : la synchronisation ne retient pas le processus a l'arret.
  setInterval(run, config.whatnotSyncMinutes * 60000).unref();
}

const server = createServer((req, res) => {
  handle(req, res).catch((err) => {
    // Requete mal formee ou trop grosse : une erreur du client, pas du relais.
    if (err.status === 400 || err.status === 413) {
      return send(res, err.status, { error: err.status === 413 ? 'too_large' : 'bad_request', message: err.message });
    }
    console.error('[sav] erreur non geree', err);
    send(res, 500, { error: 'internal_error', message: err.message });
  });
});

server.listen(config.port, HOST, () => {
  console.log(`[sav] relais pret sur http://${HOST}:${config.port}`);
  console.log(`[sav] journal d'audit : ${store.AUDIT_PATH} (${hydrated.lines} ligne(s) relues)`);
  if (cleanedJournal.rewritten) {
    console.log(`[sav] journal : ${cleanedJournal.rewritten} ancienne(s) ligne(s) nettoyee(s) (identifiants de conversation remplaces par des empreintes)`);
  }
  console.log(`[sav] jeton d'acces  : ${config.token}`);
  console.log('[sav] Copiez ce jeton dans les options de l\'extension Chrome.');
  if (catalog.configured) {
    console.log(`[sav] API Whatnot : cle presente (lecture seule), synchronisation toutes les ${config.whatnotSyncMinutes} min`);
  } else {
    console.log('[sav] API Whatnot : WHATNOT_API_KEY absente, contexte commande lu dans data/orders.csv uniquement');
  }
  startCatalogSync();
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
      // Avec les consignes de la boutique, tout est propose en brouillon.
      // `ready` : ce qui est branche cote relais, sans rien dire des cles.
      return send(res, 200, {
        ...publicConfig(current),
        consignes: Boolean(consignes.get()),
        ready: {
          whatnotApi: Boolean(catalog.configured),
          llm: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
        },
      });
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
    case 'GET /v1/whatnot':
      // Etat de la connexion a l'API Whatnot et du catalogue local.
      return send(res, 200, { ...catalog.status(), links: links.size });
    case 'POST /v1/whatnot/sync':
      return send(res, 200, await catalog.sync());
    case 'POST /v1/link':
      return linkOrder(req, res);
    case 'POST /v1/customer/orders':
      return customerOrders(req, res);
    case 'POST /v1/unlink': {
      const body = await readJson(req);
      await links.unlink(body.customerName, body.reference);
      await store.record({
        type: 'link',
        at: new Date().toISOString(),
        action: 'unlink',
        customerKey: customerKey(body.customerName),
        orderId: String(body.reference || ''),
      });
      return send(res, 200, { ok: true });
    }
    case 'GET /v1/replies':
      // Bibliotheque de reponses + ce qu'il faut a l'editeur des options.
      return send(res, 200, {
        replies: replies.library(),
        variables: VARIABLES,
        intents: Object.fromEntries(Object.entries(INTENTS).map(([key, meta]) => [key, meta.label])),
      });
    case 'POST /v1/replies':
      return saveReply(req, res);
    case 'POST /v1/replies/delete': {
      const body = await readJson(req);
      const outcomeOfRemoval = await replies.remove(String(body.id || ''));
      if (outcomeOfRemoval === 'not_found') {
        return send(res, 404, {
          error: 'not_found',
          message: 'Cette réponse est une réponse par défaut non modifiée : elle ne peut pas être supprimée',
        });
      }
      await store.record({ type: 'reply_change', at: new Date().toISOString(), action: outcomeOfRemoval, replyId: body.id });
      return send(res, 200, { ok: true, result: outcomeOfRemoval });
    }
    case 'POST /v1/replies/preview':
      return previewReply(req, res, current);
    case 'GET /v1/history':
      return send(res, 200, { ...history.status(), analysis: publicJob() });
    case 'POST /v1/history': {
      // Une conversation lue par le collecteur. Seuls des messages nettoyes
      // sont ecrits ; le pseudo ne sert qu'au nettoyage.
      const body = await readJson(req, MAX_HISTORY_BYTES);
      if (!String(body.threadId || '').trim()) {
        return send(res, 400, { error: 'bad_request', message: 'threadId requis' });
      }
      return send(res, 200, await history.save(body));
    }
    case 'POST /v1/history/reset': {
      if (analysisJob.state === 'running') {
        return send(res, 409, { error: 'analysis_running', message: 'Une analyse est en cours : attendez sa fin' });
      }
      const cleared = await history.clear();
      await store.record({ type: 'history_reset', at: new Date().toISOString(), threads: cleared });
      return send(res, 200, { ok: true, cleared });
    }
    case 'POST /v1/history/unread': {
      // Conversations non lues croisees pendant une collecte : jamais ouvertes,
      // on ne garde que leur anciennete.
      const body = await readJson(req);
      await saveUnread(Array.isArray(body.ages) ? body.ages.slice(0, 2000) : []);
      return send(res, 200, { ok: true, unread });
    }
    case 'POST /v1/followup/lookup': {
      // Les noms recus ne servent qu'a retrouver des empreintes : rien n'est ecrit.
      const body = await readJson(req);
      const rows = Array.isArray(body.rows) ? body.rows.slice(0, 400) : [];
      const nowMs = Date.now();
      return send(res, 200, {
        rows: history.followLookup(rows, nowMs).map((row, index) => ({
          ...publicLookup(row, rows[index]?.name, nowMs),
          // Qui a ecrit en dernier, d'apres l'apercu de la liste (« nom | apercu »).
          hint: previewHint(listPreview(rows[index])),
        })),
        consignes: Boolean(consignes.get()),
        whatnotApi: Boolean(catalog.configured),
      });
    }
    case 'POST /v1/followup/mark': {
      // « Traite », « en attente du responsable (N+1) », ou retour a « a traiter ».
      const body = await readJson(req);
      const [row] = history.followLookup([{ name: body.name, key: body.key }], Date.now());
      if (!row?.threadKey) return send(res, 400, { error: 'bad_request', message: 'conversation non identifiée' });
      const state = MARKS.includes(body.state) ? body.state : 'a_traiter';
      const mark = await consignes.setMark(row.threadKey, state, row.listKey);
      await store.record({ type: 'mark', at: new Date().toISOString(), threadId: row.threadKey, state });
      return send(res, 200, { ok: true, mark });
    }
    case 'GET /v1/consignes':
      return send(res, 200, consignesView());
    case 'POST /v1/consignes': {
      const body = await readJson(req, MAX_HISTORY_BYTES);
      const result = await consignes.save(body.content);
      if (!result.saved) return send(res, 400, { error: 'bad_request', message: result.problems.join(' ') || 'Fichier non reconnu.' });
      await store.record({ type: 'consignes_import', at: new Date().toISOString(), messages: consignes.get().messages.length });
      return send(res, 200, consignesView());
    }
    case 'POST /v1/consignes/reset': {
      await consignes.clear();
      await store.record({ type: 'consignes_reset', at: new Date().toISOString() });
      return send(res, 200, consignesView());
    }
    case 'POST /v1/consignes/case':
      return resumeCase(req, res, current);
    case 'GET /v1/day':
      return send(res, 200, await dayView(current));
    case 'POST /v1/report':
      return dayReport(req, res, current);
    case 'POST /v1/report/done': {
      // Le salarie a copie le rapport ou ouvert l'e-mail : c'est la qu'il compte comme fait.
      // Au journal : des chiffres seulement, jamais le texte du rapport.
      const body = await readJson(req);
      const n = (value) => Math.max(0, Math.min(100000, Math.floor(Number(value) || 0)));
      const summary = body.summary && typeof body.summary === 'object' ? body.summary : {};
      await store.record({
        type: 'report',
        at: new Date().toISOString(),
        day: localDay(Date.now(), current.timeZone),
        via: body.via === 'mail' ? 'mail' : 'copy',
        sent: n(summary.sent),
        classified: n(summary.classified),
        waiting: n(summary.waiting),
      });
      return send(res, 200, { ok: true });
    }
    case 'POST /v1/history/done': {
      // Fin d'une collecte : meme si rien de nouveau n'a ete lu, l'historique
      // est a jour a cet instant. Des compteurs seulement, aucun contenu.
      const body = await readJson(req);
      const n = (value) => Math.max(0, Math.min(100000, Math.floor(Number(value) || 0)));
      await store.record({
        type: 'history_run',
        at: new Date().toISOString(),
        reason: ['window', 'end_of_list', 'max', 'stopped', 'guard'].includes(body.reason) ? body.reason : 'error',
        read: n(body.read),
        saved: n(body.saved),
        alreadyKnown: n(body.alreadyKnown),
        unread: n(body.unread),
      });
      return send(res, 200, { ok: true });
    }
    case 'GET /v1/followup':
      return send(res, 200, { ...followUp(history.all(), Date.now(), { months: Number(url.searchParams.get('months')) || 6 }), unread });
    case 'GET /v1/export': {
      const what = url.searchParams.get('what') === 'replies' ? 'replies' : 'conversations';
      const day = new Date().toISOString().slice(0, 10);
      const content =
        what === 'replies' ? repliesCsv(await readJournal(store.AUDIT_PATH)) : conversationsCsv(history.all(), Date.now());
      await store.record({ type: 'export', at: new Date().toISOString(), what });
      return send(res, 200, {
        filename: `sav-${what === 'replies' ? 'reponses' : 'conversations'}-${day}.csv`,
        rows: content.split('\r\n').length - 2,
        content,
      });
    }
    case 'POST /v1/history/known': {
      const body = await readJson(req, MAX_HISTORY_BYTES);
      const listKeys = Array.isArray(body.listKeys) ? body.listKeys.map(String) : [];
      return send(res, 200, history.lookup(listKeys));
    }
    case 'POST /v1/history/preview':
      return send(res, 200, history.preview(await readJson(req, MAX_HISTORY_BYTES)));
    case 'POST /v1/history/analyze':
      return startAnalysis(req, res, current);
    case 'GET /v1/history/analysis':
      return send(res, 200, { job: publicJob(), analysis: await lastAnalysis(configStore.DATA_DIR) });
    case 'GET /v1/replies/proposals':
      return send(res, 200, await proposals.list());
    case 'POST /v1/replies/proposals/dismiss': {
      const body = await readJson(req);
      const done = await proposals.dismiss(String(body.id || ''));
      if (!done) return send(res, 404, { error: 'not_found', message: 'Proposition introuvable' });
      await store.record({
        type: 'reply_change',
        at: new Date().toISOString(),
        action: body.adopted ? 'proposal_adopted' : 'proposal_dismissed',
        replyId: String(body.id),
      });
      return send(res, 200, { ok: true });
    }
    case 'GET /v1/orders':
      // Diagnostic de l'export commandes : combien de lignes, quelles colonnes
      // reconnues. C'est le premier endroit a regarder si « suivi de commande »
      // ne s'envoie jamais seul.
      return send(res, 200, await orders.describeMapping());
    default:
      return send(res, 404, { error: 'not_found', path: url.pathname });
  }
}

// ------------------------------------------------------------ historique

function publicJob() {
  return { ...analysisJob };
}

/**
 * Lance l'analyse de l'historique en tache de fond : elle dure de quelques
 * secondes a plusieurs minutes, trop pour une requete de l'extension. L'etat se
 * lit sur GET /v1/history/analysis.
 * Corps : { months?: 3..6, minCluster?: number, llm?: boolean }
 */
async function startAnalysis(req, res, current) {
  const body = await readJson(req);
  if (analysisJob.state === 'running') {
    return send(res, 409, { error: 'already_running', message: 'Une analyse est déjà en cours' });
  }
  const months = Number.isInteger(body.months) && body.months >= 1 && body.months <= 24 ? body.months : 6;
  const minCluster = Number.isInteger(body.minCluster) && body.minCluster >= 2 ? body.minCluster : 3;
  if (history.all().length === 0) {
    return send(res, 400, {
      error: 'empty_history',
      message: 'Aucune conversation collectée : lancez d\'abord la collecte depuis le panneau (bouton « ⋯ », « Collecter l\'historique »)',
    });
  }

  Object.assign(analysisJob, {
    state: 'running',
    progress: 'démarrage',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    summary: null,
  });

  runAnalysis({
    dataDir: configStore.DATA_DIR,
    months,
    minCluster,
    llm: body.llm === false ? null : historyLlm(current),
    onProgress: (message) => {
      analysisJob.progress = message;
    },
  })
    .then(async ({ analysis, pendingProposals }) => {
      Object.assign(analysisJob, {
        state: 'done',
        progress: 'terminé',
        finishedAt: new Date().toISOString(),
        summary: { ...analysis.counts, classified: analysis.classified, pendingProposals },
      });
      await store.record({
        type: 'history_analysis',
        at: analysisJob.finishedAt,
        months,
        threads: analysis.counts.threads,
        exchanges: analysis.counts.exchanges,
        proposals: pendingProposals,
      });
    })
    .catch((err) => {
      console.error('[sav] analyse de l\'historique en echec', err.message);
      Object.assign(analysisJob, {
        state: 'failed',
        finishedAt: new Date().toISOString(),
        error: describeLlmError(err),
      });
    });

  return send(res, 202, { job: publicJob() });
}

/** Cause d'une classification indisponible, en un mot pour le journal. */
function llmCause(err) {
  const message = String(err?.message || err);
  if (err instanceof RefusalError) return 'refus_modele';
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) return 'cle_absente';
  if (/credit balance|billing/i.test(message)) return 'credit_epuise';
  if (err?.status === 401 || err?.status === 403 || /api[_ -]?key|authentication|x-api-key/i.test(message)) return 'cle_refusee';
  if (err?.status === 429 || /rate.?limit|quota/i.test(message)) return 'quota';
  if (/timeout|timed out|ETIMEDOUT|abort/i.test(message)) return 'delai';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|fetch failed|network|socket|connection/i.test(message)) return 'reseau';
  if (err?.status >= 500) return 'service_indisponible';
  return 'erreur';
}

const LLM_CAUSE_LABELS = {
  cle_absente: 'clé Anthropic absente',
  cle_refusee: 'clé Anthropic refusée',
  credit_epuise: 'crédit Anthropic épuisé',
  quota: 'quota Anthropic atteint',
  delai: 'le modèle n\'a pas répondu à temps',
  reseau: 'pas de connexion au modèle',
  service_indisponible: 'service du modèle indisponible',
  refus_modele: 'le modèle a décliné ce message',
  erreur: 'modèle indisponible',
};

/**
 * Commandes dont on SAIT qu'elles sont a ce client, d'apres ce que le relais a
 * deja en memoire : aucun appel a l'API. Les plus recentes d'abord.
 * @returns {string[]} identifiants de commande
 */
function knownOrderIds(name) {
  if (!name || (!catalog.configured && catalog.orders.size === 0)) return [];
  const ids = new Set(catalog.ordersForBuyer(name).map((order) => order.id));
  for (const id of links.ordersFor(name)) {
    const order = catalog.find(id);
    if (order) ids.add(order.id);
  }
  for (const id of [...ids]) for (const sibling of catalog.siblings(id)) ids.add(sibling);
  return [...ids].sort((a, b) => (Date.parse(catalog.find(b)?.createdAt) || 0) - (Date.parse(catalog.find(a)?.createdAt) || 0));
}

/**
 * La commande de ce client qui compte aujourd'hui (le colis pas encore
 * arrive, sinon la plus recente), d'apres le catalogue local.
 * @returns {{order: object, count: number}|null}
 */
function activeOrderFor(name) {
  const contexts = knownOrderIds(name).map((id) => catalog.contextFor(id)).filter(Boolean);
  if (!contexts.length) return null;
  const order = contexts.find((c) => c.fulfillment === FULFILLMENT.PENDING || c.fulfillment === FULFILLMENT.SHIPPED) || contexts[0];
  return { order, count: contexts.length };
}

/** Ou en est le colis, pour une ligne de la liste des dossiers ou le rapport. */
function parcelSummary(active, nowMs) {
  if (!active) return null;
  return {
    reference: active.order.reference,
    state: active.order.fulfillment,
    text: parcelLine(active.order, { timeZone: config.timeZone }),
    alert: parcelAlerts(active.order, nowMs)[0] || '',
    orders: active.count,
  };
}

const parcelFor = (name, nowMs) => parcelSummary(activeOrderFor(name), nowMs);

/** Apercu du dernier message dans une ligne de la liste : la cle est « nom | apercu ». */
function listPreview(row) {
  const key = String(row?.key || '').slice(0, 400);
  const cut = key.indexOf(' | ');
  return cut >= 0 ? key.slice(cut + 3) : '';
}

/** Ce que le navigateur recoit pour une ligne de la liste : jamais l'empreinte entiere. */
function publicLookup(row, name = '', nowMs = Date.now()) {
  const { threadKey, listKey, ...rest } = row;
  const ref = threadKey ? shortId(threadKey) : '';
  const entry = row.known ? consignes.caseFor(ref) : null;
  const blocked = row.known ? consignes.blockedFor(ref) : null;
  const customerName = String(name || '').trim();
  const active = activeOrderFor(customerName);
  // La reponse preparee, telle qu'elle sera proposee (commande et suivi
  // reportes) : le salarie voit dans la liste si elle est prete a partir ou
  // s'il reste un element a completer.
  const prepared = entry
    ? fillText(entry.reponse, playbookValues({ thread: { customerName }, order: active?.order || {}, nowMs, timeZone: config.timeZone }))
    : null;
  return {
    ...rest,
    ref,
    mark: threadKey ? consignes.markOf(threadKey, listKey) : null,
    resume: entry
      ? {
          priorite: entry.priorite,
          sujet: entry.sujet,
          raison: entry.raison,
          verification: entry.verification,
          dernier_message: entry.dernier_message,
          apercu: prepared.text.replace(/\s+/g, ' ').slice(0, 170),
          aCompleter: prepared.missing,
        }
      : null,
    blocked: blocked ? { commande: blocked.commande, date_limite_whatnot: blocked.date_limite_whatnot, situation: blocked.situation } : null,
    parcel: parcelSummary(active, nowMs),
  };
}

/** Dossiers en attente du responsable, avec ce qu'il lui faut pour decider. */
function pendingForManager(entries, names = {}, nowMs = Date.now()) {
  // Derniere reponse proposee par conversation : elle sert quand le dossier
  // ne vient pas du fichier de consignes.
  const lastDraft = new Map();
  for (const entry of entries) if (entry.type === 'decision' && entry.replyText) lastDraft.set(entry.threadId, entry);
  const pending = [];
  for (const [threadKey, mark] of Object.entries(consignes.marks || {})) {
    if (mark.state !== 'n1') continue;
    const ref = shortId(threadKey);
    const entry = consignes.caseFor(ref);
    const thread = history.threads.get(threadKey);
    const lastCustomer = [...(thread?.messages || [])].reverse().find((m) => m.author === 'customer');
    const draft = lastDraft.get(threadKey);
    // La reponse telle qu'elle a ete proposee au salarie (commande et suivi
    // deja reportes) vaut mieux que le texte brut du fichier.
    const prepared = entry ? fillText(entry.reponse, {}) : null;
    const reponse = prepared && (!prepared.missing.length || draft?.intent !== 'reprise') ? prepared.text : draft?.replyText || prepared?.text || '';
    const parcel = names[ref] ? parcelFor(names[ref], nowMs) : null;
    pending.push({
      ref,
      since: mark.at,
      priorite: entry?.priorite,
      sujet: entry?.sujet || String(draft?.intentLabel || '').replace(/^À reprendre · /, ''),
      raison: entry?.raison || '',
      verification: entry?.verification || '',
      lastCustomer: lastCustomer?.text || draft?.lastCustomerMessage || '',
      reponse,
      colis: parcel?.text || '',
    });
  }
  return pending;
}

/**
 * Ou en est la journee : de quoi afficher le parcours quotidien du panneau.
 * Aucun pseudo, aucune coordonnee : des dates et des compteurs.
 */
async function dayView(current) {
  const nowMs = Date.now();
  const timeZone = current.timeZone;
  const today = localDay(nowMs, timeZone);
  const entries = await readJournal(store.AUDIT_PATH);
  const last = (type, test = () => true) => [...entries].reverse().find((entry) => entry.type === type && test(entry))?.at || '';
  // Derniere collecte menee a son terme (meme sans rien de nouveau a lire),
  // ou a defaut la conversation collectee le plus recemment.
  let historyAt = last('history_run', (entry) => ['window', 'end_of_list', 'max'].includes(entry.reason));
  for (const thread of history.all()) if ((thread.harvestedAt || '') > historyAt) historyAt = thread.harvestedAt;
  const sentToday = entries.filter(
    (entry) => entry.type === 'outcome' && (entry.status === 'sent' || entry.status === 'sent_edited') && localDay(entry.at, timeZone) === today,
  ).length;
  const summary = consignes.summary();
  return {
    today,
    historyAt,
    historyToday: Boolean(historyAt) && localDay(historyAt, timeZone) === today,
    historyThreads: history.all().length,
    consignes: summary.loaded ? { importedAt: summary.importedAt, version: summary.version, cases: summary.cases } : null,
    exportAt: last('export', (entry) => entry.what !== 'replies'),
    reportAt: last('report'),
    reportToday: localDay(last('report'), timeZone) === today,
    sentToday,
    waitingManager: Object.values(consignes.marks || {}).filter((mark) => mark.state === 'n1').length,
    ready: {
      whatnotApi: Boolean(catalog.configured),
      llm: Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN),
    },
  };
}

/**
 * Rapport de la journee pour le responsable.
 * Corps : { day?, counts?: {todo, resume}, names?: {reference: pseudo} }
 *
 * Les pseudos viennent de la liste affichee dans le navigateur : ils servent a
 * composer le texte renvoye et ne sont ni gardes ni journalises.
 */
async function dayReport(req, res, current) {
  const body = await readJson(req);
  const nowMs = Date.now();
  const entries = await readJournal(store.AUDIT_PATH);
  const names = {};
  for (const [ref, name] of Object.entries(body.names && typeof body.names === 'object' ? body.names : {}).slice(0, 1000)) {
    if (/^[0-9a-f]{8}$/.test(ref) && typeof name === 'string') names[ref] = name.slice(0, 60);
  }
  const counts = body.counts && typeof body.counts === 'object'
    ? { todo: Number(body.counts.todo) || 0, resume: Number(body.counts.resume) || 0 }
    : null;
  const report = buildReport({
    entries,
    nowMs,
    day: /^\d{4}-\d{2}-\d{2}$/.test(String(body.day || '')) ? body.day : undefined,
    timeZone: current.timeZone,
    refOf: (threadId) => (threadId ? shortId(threadId) : ''),
    pending: pendingForManager(entries, names, nowMs),
    counts,
    names,
  });
  // Afficher le rapport ne le rend pas « fait » : voir /v1/report/done.
  return send(res, 200, report);
}

/** Etat des consignes pour les options : resume, et dossiers a reprendre sans pseudo. */
function consignesView() {
  const summary = consignes.summary();
  if (!summary.loaded) return summary;
  const byRef = new Map(history.all().map((thread) => [shortId(thread.threadKey), thread]));
  const playbook = consignes.get();
  const blockedByRef = new Map(playbook.colis_bloques.map((b) => [b.conversation, b]));
  return {
    ...summary,
    caseList: [...playbook.clients_a_reprendre].sort((a, b) => a.priorite - b.priorite).map((entry) => {
      const thread = byRef.get(entry.conversation);
      return {
        ...entry,
        collected: Boolean(thread),
        mark: thread ? consignes.markOf(thread.threadKey)?.state || null : null,
        date_limite_whatnot: blockedByRef.get(entry.conversation)?.date_limite_whatnot || '',
      };
    }),
    blockedList: playbook.colis_bloques.map((entry) => {
      const thread = byRef.get(entry.conversation);
      return { ...entry, mark: thread ? consignes.markOf(thread.threadKey)?.state || null : null };
    }),
    messageList: playbook.messages.map((m) => ({ id: m.id, categorie: m.categorie, quand: m.quand, condition: m.condition, mode: m.mode, texte: m.texte })),
  };
}

/**
 * Triage avec les consignes de la boutique : un de ses messages, rempli avec
 * les donnees de la commande, propose en brouillon. Rien ne part seul.
 */
async function playbookTriage({ res, playbook, thread, threadId, order, resolution, current, nowMs, classified, llmError }) {
  // Nombre de lives distincts parmi les commandes recentes du client : c'est
  // ce qui distingue « port paye deux fois » de « deux lives ».
  const recent = [order, ...(resolution.candidates || [])].filter((o) => o?.reference && o.showId);
  const lives = recent.length >= 2 ? new Set(recent.map((o) => o.showId)).size : null;

  const preferred = classified?.classification.messageId || '';
  const choice = chooseMessage(
    playbook,
    { messages: thread.messages, order, nowMs, lives },
    classified ? { preferred, source: 'modèle' } : { source: 'mots-clés' },
  );

  // Rien a repondre (partage de live, dernier mot a la boutique) : pas de
  // brouillon, pas de ligne au journal.
  if (choice.ignore && !choice.messageId) {
    return send(res, 200, { action: 'ignore', reasons: choice.reasons });
  }

  const draft = buildDraft(playbook, choice, { thread, order, nowMs, timeZone: current.timeZone });
  const cause = llmError ? llmCause(llmError) : null;
  const reasons = [...choice.reasons];
  if (cause) {
    // Sans message retenu, annoncer « message choisi » contredirait l'ecran.
    reasons.push(
      draft.text
        ? `Message choisi par mots-clés (${LLM_CAUSE_LABELS[cause]}) : à relire.`
        : `Aucun message reconnu par mots-clés (${LLM_CAUSE_LABELS[cause]}) : choisissez-le dans la liste, ou écrivez la réponse.`,
    );
  }
  if (draft.mode === 'auto') reasons.push('Cas simple : brouillon tant que l\'envoi automatique n\'est pas ouvert.');

  const decision = {
    action: draft.mode === 'humain' ? ACTION.ESCALATE : ACTION.DRAFT,
    intent: draft.messageId || 'aucun',
    intentLabel: draft.title,
    reasons,
    blockedBy: [
      'mode_brouillon',
      ...(draft.mode === 'humain' ? ['mode_humain'] : []),
      ...(draft.missing.length ? ['variables_manquantes'] : []),
      ...(cause ? ['classifier_keywords', `llm_${cause}`] : []),
    ],
    reply: null,
    draft: draft.text,
    draftSource: draft.text ? 'consignes' : null,
    replyId: draft.messageId || undefined,
    aiDraft: classified?.classification.draftReply || null,
    missingInformation: [
      ...draft.conditions.map((c) => `À vérifier : ${c}`),
      ...draft.missing.map((m) => `À compléter : ${m}`),
      ...(choice.alternative ? [`Autre message possible : ${messageTitle(playbook.messages.find((m) => m.id === choice.alternative))}`] : []),
    ],
    alerts: choice.alerts,
    playbook: { messageId: draft.messageId, mode: draft.mode, source: choice.source, secondary: choice.secondary },
    priority: draft.mode === 'humain' ? 'high' : 'normal',
  };

  const decisionId = randomUUID();
  store.stashPending(decisionId, { threadId, action: decision.action, intent: decision.intent, pseudo: thread.customerName });
  await store.record({
    type: 'decision',
    decisionId,
    at: new Date(nowMs).toISOString(),
    threadId,
    customerKey: customerKey(thread.customerName),
    lastCustomerMessage: journalText(choice.pendingText || thread.lastCustomerMessage, thread.customerName, 'customer', 800),
    ...summarizeDecision(decision, thread.customerName),
    classification: classified?.classification,
    order: auditOrder(order),
    usage: classified?.usage,
    model: classified?.model,
    error: llmError ? llmError.message : undefined,
  });

  return send(res, 200, {
    decisionId,
    ...decision,
    classification: classified?.classification,
    order: orderCard(order),
    candidates: (resolution.candidates || []).map(orderCard),
    library: renderPlaybook(playbook, { thread, order, nowMs, timeZone: current.timeZone, suggested: draft.messageId, text: choice.pendingText }),
    lint: LINT_RULES,
    autoSendDelayMs: 0,
  });
}

/**
 * Dossier « a reprendre » des consignes, ouvert depuis l'onglet Dossiers : la
 * reponse preparee, ce qu'il faut verifier avant, en brouillon.
 * Corps : { name, key } — la ligne de la liste, lue dans la page.
 */
async function resumeCase(req, res, current) {
  const body = await readJson(req);
  const nowMs = Date.now();
  const [row] = history.followLookup([{ name: body.name, key: body.key, age: body.age }], nowMs);
  const playbook = consignes.get();
  const entry = row?.known && playbook ? consignes.caseFor(shortId(row.threadKey)) : null;
  if (!entry) return send(res, 404, { error: 'not_found', message: 'Aucun dossier à reprendre pour cette conversation.' });

  const blocked = consignes.blockedFor(entry.conversation);
  const thread = { customerName: String(body.name || ''), messages: [] };
  // Ce que le client a ecrit, lu a l'instant dans la page : on y cherche un
  // numero de commande. Le texte n'est ni garde ni journalise.
  const customerText = String(body.text || '').slice(0, 20000);
  const resolution = await resolveSafely({ customerName: thread.customerName, text: customerText });
  // Une commande seulement citee par son numero (peut-etre mal tape) ne remplit
  // rien : la reponse garde ses trous tant qu'elle n'est pas rattachee.
  const cited = Boolean(resolution.order?.reference) && resolution.order.verified === false;
  const order = resolution.order && !cited ? resolution.order : {};
  // La reponse a ete ecrite d'apres l'export : les donnees de la commande
  // (transporteur, etat du suivi) sont celles d'aujourd'hui.
  const filled = fillText(entry.reponse, playbookValues({ thread, order, nowMs, timeZone: current.timeZone, text: customerText }));
  const parcel = order.verified ? parcelLine(order, { timeZone: current.timeZone }) : '';
  const decision = {
    action: ACTION.DRAFT,
    intent: 'reprise',
    intentLabel: `À reprendre · ${entry.sujet}`,
    reasons: [
      entry.raison,
      row.unchanged ? null : 'La conversation a bougé depuis la collecte : relire le fil avant d\'envoyer.',
      parcel ? `Colis vérifié à l'instant auprès de Whatnot : ${parcel}.` : null,
      cited ? 'Commande retrouvée par son numéro : confirmez qu\'elle est bien à ce client (« Oui, la rattacher ») pour compléter la réponse.' : null,
      'Réponse préparée à partir de l\'export : rien n\'est envoyé sans validation.',
    ].filter(Boolean),
    blockedBy: ['mode_brouillon', 'reprise'],
    reply: null,
    draft: filled.text,
    draftSource: 'consignes',
    replyId: 'reprise',
    aiDraft: null,
    missingInformation: [
      entry.verification ? `À vérifier : ${entry.verification}` : null,
      blocked?.date_limite_whatnot ? `Limite Whatnot : ${blocked.date_limite_whatnot}` : null,
      ...filled.missing.map((m) => `À compléter : ${m}`),
    ].filter(Boolean),
    alerts: order.verified ? parcelAlerts(order, nowMs) : [],
    playbook: { messageId: 'reprise', mode: 'brouillon', source: 'dossier à reprendre', secondary: [] },
    priority: entry.priorite === 1 ? 'high' : 'normal',
  };
  const decisionId = randomUUID();
  store.stashPending(decisionId, { threadId: row.threadKey, action: decision.action, intent: decision.intent, pseudo: thread.customerName });
  await store.record({
    type: 'decision',
    decisionId,
    at: new Date(nowMs).toISOString(),
    threadId: row.threadKey,
    ...summarizeDecision(decision, thread.customerName),
    order: auditOrder(resolution.order),
  });
  return send(res, 200, {
    decisionId,
    ...decision,
    order: orderCard(resolution.order),
    candidates: (resolution.candidates || []).map(orderCard),
    whatnotApi: Boolean(catalog.configured),
    library: renderPlaybook(playbook, { thread, order, nowMs, timeZone: current.timeZone, text: customerText }),
    lint: LINT_RULES,
    autoSendDelayMs: 0,
  });
}

/** Message d'erreur exploitable par un salarie, pas une trace technique. */
function describeLlmError(err) {
  const message = String(err?.message || err);
  const fallback = ' En attendant, l\'analyse « sans modèle » donne au moins les réponses récurrentes.';
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    return `Clé API Anthropic absente : double-cliquez « Configurer-cle-Anthropic » dans le dossier de l'outil, puis fermez et relancez le relais.${fallback}`;
  }
  if (/credit balance|billing/i.test(message)) {
    return `Le compte Anthropic n'a plus de crédit : ajoutez-en sur console.anthropic.com (menu « Billing »), puis relancez l'analyse.${fallback}`;
  }
  if (err?.status === 401 || err?.status === 403 || /api[_ -]?key|authentication|x-api-key|auth/i.test(message)) {
    return `Clé API Anthropic refusée (mal copiée, supprimée ou désactivée) : relancez « Configurer-cle-Anthropic » avec une clé valide, puis fermez et relancez le relais.${fallback}`;
  }
  return message;
}

/**
 * Triage d'une conversation : classification puis decision.
 * Corps attendu : { threadId, thread: {customerName, messages[]}, order? }
 */
async function triage(req, res, current) {
  const body = await readJson(req);
  const rawThreadId = String(body.threadId || '').trim();
  if (!rawThreadId) return send(res, 400, { error: 'bad_request', message: 'threadId requis' });
  // L'identifiant lu dans la page peut contenir le pseudo du client : tout le
  // relais travaille sur son empreinte.
  const threadId = threadKeyOf(rawThreadId);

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
  // Contexte commande : celui fourni par l'appelant a priorite ; sinon on
  // rapproche le client d'une commande (API Whatnot, liens, export CSV).
  const provided = body.order && Object.keys(body.order).length ? body.order : null;
  const customerText = messages
    .filter((m) => m.author === 'customer')
    .map((m) => m.text)
    .join('\n');
  let resolution = provided
    ? { order: provided, candidates: [] }
    : await resolveSafely({ customerName: thread.customerName, text: customerText });
  let order = resolution.order;

  const library = replies.library();

  const playbook = consignes.get();
  let classified;
  try {
    classified = await classify({ thread, order, config: current, playbook });
  } catch (err) {
    // Avec les consignes de la boutique, l'absence de modele n'arrete rien : le
    // message est choisi par mots-cles et d'apres l'etat de la commande.
    if (playbook) {
      return playbookTriage({ res, playbook, thread, threadId, order, resolution, current, nowMs, classified: null, llmError: err });
    }
    // Aucune classification : on ne devine pas, la conversation part en
    // relecture humaine avec le motif technique.
    const decision = {
      action: ACTION.DRAFT,
      intent: 'other',
      intentLabel: 'Autre',
      // Le motif est dit en clair ; le message technique reste au journal.
      reasons: [
        `Classification indisponible (${LLM_CAUSE_LABELS[llmCause(err)]}) : choisissez un message dans la liste, ou écrivez la réponse.`,
      ],
      blockedBy: ['classifier_unavailable', `llm_${llmCause(err)}`],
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
      customerKey: customerKey(thread.customerName),
      lastCustomerMessage: journalText(thread.lastCustomerMessage, thread.customerName, 'customer', 500),
      ...summarizeDecision(decision, thread.customerName),
      order: auditOrder(order),
      error: err.message,
    });
    return send(res, 200, {
      decisionId,
      ...decision,
      // Le rapprochement ne depend pas du modele : meme sans classification, le
      // salarie voit la commande et son suivi.
      order: orderCard(order),
      candidates: (resolution.candidates || []).map(orderCard),
      // Sans classification, on ne sait pas quelle reponse suggerer, mais la
      // bibliotheque reste utilisable a la main.
      library: renderLibrary(library, { intent: 'other', language: 'fr', thread, order, config: current }),
      autoSendDelayMs: 0,
    });
  }

  // Le classifieur repere parfois une reference que les motifs ont manquee
  // (« ma commande du live de mardi, la 1668… »). On retente avec elle.
  const citedRef = classified.classification.orderReference;
  if (!provided && citedRef && citedRef !== order.reference && citedRef !== order.slug) {
    const again = await resolveSafely({
      customerName: thread.customerName,
      text: customerText,
      citedReference: citedRef,
    });
    if (again.order.reference) {
      resolution = again;
      order = again.order;
    }
  }

  if (playbook) {
    return playbookTriage({ res, playbook, thread, threadId, order, resolution, current, nowMs, classified, llmError: null });
  }

  const decision = decide({
    classification: classified.classification,
    thread,
    order,
    counters: store.counters(nowMs),
    config: { ...current, replies: library },
    nowMs,
  });

  const decisionId = randomUUID();
  store.stashPending(decisionId, { threadId, action: decision.action, intent: decision.intent, pseudo: thread.customerName });

  await store.record({
    type: 'decision',
    decisionId,
    at: new Date(nowMs).toISOString(),
    threadId,
    // Le journal dit « le meme client », jamais son pseudo ; l'extrait du
    // message est masque (e-mail, telephone, moyens de paiement).
    customerKey: customerKey(thread.customerName),
    lastCustomerMessage: journalText(thread.lastCustomerMessage, thread.customerName, 'customer', 500),
    ...summarizeDecision(decision, thread.customerName),
    classification: classified.classification,
    order: auditOrder(order),
    usage: classified.usage,
    model: classified.model,
  });

  return send(res, 200, {
    decisionId,
    ...decision,
    classification: classified.classification,
    order: orderCard(order),
    candidates: (resolution.candidates || []).map(orderCard),
    // Toutes les reponses enregistrees, deja remplies avec les donnees de cette
    // conversation : le salarie pioche dedans sans aller-retour avec le relais.
    library: renderLibrary(library, {
      intent: decision.intent,
      language: classified.classification.language,
      thread,
      order,
      config: current,
    }),
    autoSendDelayMs: decision.action === ACTION.AUTO_SEND ? current.autoSendDelayMs : 0,
  });
}

/** Cree ou modifie une reponse enregistree. */
async function saveReply(req, res) {
  const body = await readJson(req);
  try {
    const saved = await replies.save(body);
    await store.record({ type: 'reply_change', at: new Date().toISOString(), action: 'saved', replyId: saved.id });
    return send(res, 200, { ok: true, reply: saved });
  } catch (err) {
    if (err.problems) {
      return send(res, 400, { error: 'invalid_reply', message: err.message, problems: err.problems });
    }
    throw err;
  }
}

/** Commande d'exemple pour l'apercu de l'editeur, selon l'etat choisi. */
function sampleOrder(state = 'shipped') {
  const base = {
    reference: '1700000002',
    items: 'bol pokémon',
    parcelItems: 'bol pokémon, 2 × mug Evoli',
    carrier: 'Colissimo',
    deliveryKind: 'pickup_point',
    deliveryMode: 'en point relais',
    fulfillment: state,
  };
  if (state === 'pending') return { ...base, shipByDateIso: '2026-12-21T23:00:00.000Z' };
  if (state === 'cancelled') return base;
  return {
    ...base,
    trackingNumber: '8J00000000017',
    trackingUrl: 'https://www.laposte.fr/outils/suivre-vos-envois?code=8J00000000017',
  };
}

/**
 * Apercu d'un texte en cours d'ecriture, rendu avec une commande d'exemple.
 * Corps : { body, language?, state?, withOrder? }
 */
async function previewReply(req, res, current) {
  const body = await readJson(req);
  const problems = validateTemplate(body.body);
  if (problems.length) return send(res, 200, { ok: false, problems });
  const language = body.language === 'en' ? 'en' : 'fr';
  const order = body.withOrder === false ? {} : sampleOrder(body.state);
  const values = buildValues({
    thread: { customerName: 'marie_lecoq' },
    order,
    config: { ...current, sellerName: current.sellerName || 'La boutique' },
    language,
  });
  const { text, missing } = renderTemplate(body.body, values);
  return send(res, 200, { ok: true, text, missing });
}

/**
 * Rapprochement tolerant aux pannes : si l'API Whatnot ne repond pas, le
 * triage continue sans contexte commande (donc en relecture humaine pour tout
 * ce qui touche a une commande) au lieu d'echouer.
 */
async function resolveSafely(query) {
  try {
    return await resolveOrder({ ...query, catalog, links, csvLookupAll: orders.lookupAll });
  } catch (err) {
    console.warn(`[sav] rapprochement commande impossible : ${err.message}`);
    return { order: {}, candidates: [] };
  }
}

/** Empreinte d'un client pour le journal (voir identity.js). */
function customerKey(name) {
  return identityKey(name, configStore.DATA_DIR);
}

/** Trace d'audit du rapprochement : quelle commande, et sur quelle base. */
function auditOrder(order) {
  return {
    reference: order.reference,
    source: order.source,
    matchedBy: order.matchedBy,
    verified: order.verified,
    fulfillment: order.fulfillment,
    status: order.status,
  };
}

/** Resume d'une commande pour l'affichage dans le panneau. */
function orderCard(order) {
  if (!order?.reference) return null;
  return {
    reference: order.reference,
    url: order.url,
    source: order.source,
    matchedBy: order.matchedBy,
    verified: order.verified,
    ambiguous: order.ambiguous,
    fulfillment: order.fulfillment,
    status: order.status,
    items: order.items,
    totalAmount: order.totalAmount,
    currency: order.currency,
    createdAt: order.createdAt,
    carrier: order.carrier,
    trackingNumber: order.trackingNumber,
    trackingUrl: order.trackingUrl,
    deliveryMode: order.deliveryMode,
    shipByDate: order.shipByDate,
    siblingOrders: order.siblingOrders,
    otherOrders: Array.isArray(order.otherOrders) ? order.otherOrders.length : 0,
    parcel: parcelLine(order, { timeZone: config.timeZone }),
    deliveredAt: order.deliveredAt,
    score: order.score,
  };
}

/**
 * Toutes les commandes d'un client, avec leur suivi relu a l'instant.
 * Corps : { customerName, refresh? }
 *
 * Ne renvoie que les commandes dont l'appartenance est etablie (acheteur
 * identifie par Whatnot, rattachement par un salarie, export) : une commande
 * simplement citee n'y figure pas.
 */
async function customerOrders(req, res) {
  const body = await readJson(req);
  const name = String(body.customerName || '').trim();
  if (!name) return send(res, 400, { error: 'bad_request', message: 'customerName requis' });
  if (!catalog.configured && catalog.orders.size === 0) {
    return send(res, 200, { configured: false, orders: [], more: 0 });
  }
  const nowMs = Date.now();
  const sources = new Map();
  for (const order of catalog.ordersForBuyer(name)) sources.set(order.id, 'buyer');
  try {
    for (const id of links.ordersFor(name)) {
      const order = await catalog.fetch(id);
      if (order && !sources.has(order.id)) sources.set(order.id, 'link');
    }
    for (const row of await orders.lookupAll({ customerName: name })) {
      const order = row.reference ? await catalog.fetch(row.reference) : null;
      if (order && !sources.has(order.id)) sources.set(order.id, 'csv');
    }
  } catch (err) {
    return send(res, 502, { error: 'whatnot_unreachable', message: err.message });
  }
  for (const [id, source] of [...sources]) {
    for (const sibling of catalog.siblings(id)) if (!sources.has(sibling)) sources.set(sibling, source);
  }
  const ids = [...sources.keys()].sort(
    (a, b) => (Date.parse(catalog.find(b)?.createdAt) || 0) - (Date.parse(catalog.find(a)?.createdAt) || 0),
  );
  // Le suivi de chaque commande coute jusqu'a trois appels : on plafonne.
  const shown = ids.slice(0, 6);
  let stale = false;
  for (const id of shown) {
    try {
      await catalog.ensureDetails(id, { force: Boolean(body.refresh) });
    } catch {
      // Whatnot ne repond pas : on montre le dernier etat connu, en le disant.
      stale = true;
    }
  }
  await store.record({ type: 'orders_lookup', at: new Date(nowMs).toISOString(), customerKey: customerKey(name), orders: shown.length });
  return send(res, 200, {
    configured: Boolean(catalog.configured),
    stale,
    checkedAt: new Date(nowMs).toISOString(),
    orders: shown.map((id) => {
      const context = catalog.contextFor(id);
      return { ...orderCard({ ...context, matchedBy: sources.get(id), verified: true }), alert: parcelAlerts(context, nowMs)[0] || '' };
    }),
    more: ids.length - shown.length,
  });
}

/**
 * Rattache un pseudo client a une commande.
 * Corps : { customerName, reference }
 *
 * C'est l'acte par lequel un salarie affirme « cette commande est a ce
 * client ». Il est journalise : c'est lui qui autorise ensuite l'envoi
 * automatique d'un numero de suivi.
 */
async function linkOrder(req, res) {
  const body = await readJson(req);
  const customerName = String(body.customerName || '').trim();
  const reference = String(body.reference || '').trim();
  if (!customerName || !reference) {
    return send(res, 400, { error: 'bad_request', message: 'customerName et reference requis' });
  }
  if (!catalog.configured && catalog.orders.size === 0) {
    return send(res, 409, {
      error: 'whatnot_not_configured',
      message: 'API Whatnot non configuree : definissez la variable d\'environnement WHATNOT_API_KEY',
    });
  }

  let order;
  try {
    order = await catalog.fetch(reference);
  } catch (err) {
    return send(res, 502, { error: 'whatnot_unreachable', message: err.message });
  }
  if (!order) {
    return send(res, 404, {
      error: 'order_not_found',
      message: `Aucune commande « ${reference} » dans cette boutique`,
    });
  }

  const created = await links.link(customerName, order.id, 'manual');
  await catalog.ensureDetails(order.id).catch(() => {});
  await store.record({
    type: 'link',
    at: new Date().toISOString(),
    action: created ? 'link' : 'link_exists',
    customerKey: customerKey(customerName),
    orderId: order.id,
  });
  return send(res, 200, {
    ok: true,
    created,
    order: orderCard({ ...catalog.contextFor(order.id), matchedBy: 'link', verified: true }),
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
  const threadId = stashed.threadId || (body.threadId ? threadKeyOf(String(body.threadId)) : undefined);

  await store.record({
    type: 'outcome',
    at: new Date().toISOString(),
    decisionId,
    threadId,
    action: stashed.action,
    intent: stashed.intent,
    status,
    // Le pseudo (garde en memoire depuis la decision, ou rappele par
    // l'extension) sert a masquer le prenom partout dans le texte : il n'est
    // pas ecrit.
    sentText: body.sentText ? journalText(body.sentText, stashed.pseudo || String(body.customerName || '').slice(0, 80)) : undefined,
    // Reponse enregistree choisie par le salarie (ou 'ai' pour la redaction
    // du modele) : c'est ce qui dira quels textes servent vraiment.
    replyId: body.replyId ? String(body.replyId).slice(0, 80) : undefined,
    error: body.error,
  });

  return send(res, 200, { ok: true });
}

function summarizeDecision(decision, customerName = '') {
  return {
    action: decision.action,
    intent: decision.intent,
    intentLabel: decision.intentLabel,
    reasons: decision.reasons,
    blockedBy: decision.blockedBy,
    priority: decision.priority,
    // Le texte propose, qu'il parte seul ou qu'il soit un brouillon : c'est lui
    // qu'on compare ensuite a ce qui a ete envoye.
    replyText: decision.reply?.text || decision.draft ? journalText(decision.reply?.text || decision.draft, customerName) : undefined,
    playbook: decision.playbook
      ? { messageId: decision.playbook.messageId, mode: decision.playbook.mode, source: decision.playbook.source, secondary: decision.playbook.secondary }
      : undefined,
    replyId: decision.reply?.id || decision.replyId,
    draftSource: decision.draftSource,
    reroutedFrom: decision.reroutedFrom,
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

function readJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      // Au-dela de la limite on cesse d'accumuler, mais on laisse la requete
      // se terminer : couper la connexion empecherait de repondre proprement.
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const err = new Error('Corps de requete trop volumineux');
        err.status = 413;
        return reject(err);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        err.message = `JSON invalide : ${err.message}`;
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function truncate(text, max) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
