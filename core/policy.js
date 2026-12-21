/**
 * Decision : que fait-on de cette conversation ?
 *
 * Fonction pure. Aucune I/O, aucune horloge implicite : les memes entrees
 * donnent toujours la meme sortie, ce qui rend la politique testable et
 * l'audit rejouable.
 *
 * Sortie : { action, reasons, reply, ... } ou action vaut
 *  - 'auto_send' : la reponse peut partir seule
 *  - 'draft'     : brouillon a valider par un salarie
 *  - 'escalate'  : file prioritaire, jamais d'envoi automatique
 */

import { ROUTE, getIntent, missingContext } from './intents.js';
import { evaluate } from './guardrails.js';
import { DEFAULT_REPLIES, pickReply, renderReply } from './replies.js';

export const ACTION = {
  AUTO_SEND: 'auto_send',
  DRAFT: 'draft',
  ESCALATE: 'escalate',
};

/**
 * @param {object} params
 * @param {object} params.classification sortie normalisee du classifieur
 * @param {object} params.thread         etat de la conversation
 * @param {object} params.order          contexte commande (peut etre vide)
 * @param {object} params.counters       compteurs de quota
 * @param {object} params.config         configuration effective
 * @param {number} params.nowMs          horodatage injecte
 */
export function decide(input) {
  const decision = decideInner(input);
  const rerouted = reroute(input.classification, input.order || {});
  if (rerouted.intent !== input.classification.intent) {
    decision.reroutedFrom = input.classification.intent;
  }
  return decision;
}

/**
 * Intention effective, compte tenu de l'etat reel de la commande.
 * Seul cas : une question de suivi alors que le colis n'est pas encore parti et
 * que la date limite d'expedition est connue.
 */
export function reroute(classification, order = {}) {
  if (
    classification.intent === 'order_status' &&
    order.fulfillment === 'pending' &&
    !order.trackingNumber &&
    (order.shipByDateIso || order.shipByDate)
  ) {
    return { ...classification, intent: 'shipping_delay' };
  }
  return classification;
}

function decideInner({ classification, thread, order = {}, counters = {}, config, nowMs }) {
  // « Ou est ma commande ? » pose avant l'expedition appelle la reponse « elle
  // part au plus tard le … », pas un numero de suivi qui n'existe pas encore.
  classification = reroute(classification, order);

  const intentMeta = getIntent(classification.intent);
  const ctx = {
    classification,
    thread: withThreadDefaults(thread),
    order,
    counters: { autoSentThisHour: 0, ...counters },
    config,
    nowMs,
  };

  const blocks = evaluate(ctx);
  const escalating = blocks.filter((b) => b.severity === 'escalate');

  // Escalade : un seul motif suffit, et il prime sur tout le reste.
  if (escalating.length > 0 || intentMeta.route === ROUTE.ESCALATE) {
    return {
      action: ACTION.ESCALATE,
      intent: classification.intent,
      intentLabel: intentMeta.label,
      reasons: escalating.length
        ? escalating.map((b) => b.reason)
        : [`L'intention « ${intentMeta.label} » est toujours escaladée`],
      blockedBy: blocks.map((b) => b.id),
      reply: null,
      draft: classification.draftReply || null,
      missingInformation: dedupe([
        ...classification.missingInformation,
        ...missingContext(classification.intent, order).map(contextLabel),
      ]),
      priority: 'high',
    };
  }

  // Brouillon : au moins un garde-fou bloque l'envoi automatique.
  if (blocks.length > 0) {
    return {
      action: ACTION.DRAFT,
      intent: classification.intent,
      intentLabel: intentMeta.label,
      reasons: blocks.map((b) => b.reason),
      blockedBy: blocks.map((b) => b.id),
      reply: null,
      ...draftFor({ classification, thread: ctx.thread, order, config }),
      missingInformation: dedupe([
        ...classification.missingInformation,
        ...missingContext(classification.intent, order).map(contextLabel),
      ]),
      priority: priorityFrom(classification),
    };
  }

  // Envoi automatique : la reponse enregistree doit se rendre completement.
  try {
    const reply = pickReply(libraryOf(config), classification.intent, order);
    if (!reply) throw new Error(`Aucune réponse enregistrée pour « ${intentMeta.label} »`);
    // Une commande dont l'appartenance au client n'est pas etablie ne fournit
    // AUCUNE donnee a un envoi automatique : ni suivi, ni contenu du colis.
    const trusted = order.verified === false ? {} : order;
    const { text, language, id } = renderReply(reply, {
      language: classification.language,
      thread: ctx.thread,
      order: trusted,
      config,
      strict: true,
    });
    return {
      action: ACTION.AUTO_SEND,
      intent: classification.intent,
      intentLabel: intentMeta.label,
      reasons: [],
      blockedBy: [],
      reply: { text, language, source: 'template', id },
      draft: null,
      missingInformation: [],
      priority: 'normal',
    };
  } catch (err) {
    // Une reponse qui ne se rend pas est un manque de contexte, pas une panne :
    // la conversation part en relecture avec le motif exact.
    return {
      action: ACTION.DRAFT,
      intent: classification.intent,
      intentLabel: intentMeta.label,
      reasons: [`Réponse automatique impossible : ${err.message}`],
      blockedBy: ['template_render_failed'],
      reply: null,
      ...draftFor({ classification, thread: ctx.thread, order, config }),
      missingInformation: dedupe([...classification.missingInformation, err.message]),
      priority: priorityFrom(classification),
    };
  }
}

/** Bibliotheque de reponses : celle de la boutique si fournie, sinon les defauts. */
function libraryOf(config) {
  return Array.isArray(config?.replies) && config.replies.length ? config.replies : DEFAULT_REPLIES;
}

/**
 * Brouillon propose au salarie.
 *
 * Une reponse enregistree prime sur la redaction du modele : c'est le texte que
 * la boutique a valide, rempli avec les donnees reelles. Le rendu est souple —
 * une donnee manquante apparait entre crochets, a completer avant envoi. La
 * redaction du modele reste disponible dans `aiDraft`.
 */
function draftFor({ classification, thread, order, config }) {
  const aiDraft = classification.draftReply || null;
  const reply = pickReply(libraryOf(config), classification.intent, order);
  if (!reply) return { draft: aiDraft, draftSource: aiDraft ? 'ai' : null, aiDraft };
  try {
    const rendered = renderReply(reply, { language: classification.language, thread, order, config });
    return { draft: rendered.text, draftSource: 'library', replyId: rendered.id, aiDraft };
  } catch {
    return { draft: aiDraft, draftSource: aiDraft ? 'ai' : null, aiDraft };
  }
}

function withThreadDefaults(thread = {}) {
  return {
    customerName: '',
    lastCustomerMessage: '',
    messages: [],
    unansweredCustomerMessages: 1,
    autoRepliesSent: 0,
    humanRepliedAfterLastAuto: false,
    escalated: false,
    ...thread,
  };
}

function priorityFrom(classification) {
  if (classification.urgency >= 3 || classification.sentiment <= -2) return 'high';
  if (classification.urgency === 2 || classification.sentiment <= -1) return 'normal';
  return 'low';
}

const CONTEXT_LABELS = {
  carrier: 'transporteur',
  trackingNumber: 'numéro de suivi',
  trackingUrl: 'lien de suivi',
  shipByDate: "date limite d'expédition",
  nextShowLabel: 'date du prochain live',
};

function contextLabel(field) {
  return CONTEXT_LABELS[field] || field;
}

function dedupe(list) {
  return [...new Set(list.filter((x) => x && String(x).trim() !== ''))];
}
