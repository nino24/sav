/**
 * Garde-fous : les conditions qui interdisent un envoi automatique.
 *
 * Chaque regle est une fonction pure `(ctx) => string | null`. Elle renvoie une
 * explication en francais si elle bloque, sinon `null`. Aucune regle ne lit
 * l'horloge ni le reseau : tout arrive par `ctx`, ce qui les rend testables.
 *
 * `severity` determine ou part la conversation quand la regle declenche :
 *  - 'review'   : brouillon a valider par un salarie
 *  - 'escalate' : file prioritaire (client en colere, litige, juridique)
 */

import { ROUTE, getIntent, missingContext } from './intents.js';

/** Motifs qui signalent de l'argent, un litige ou du juridique dans le message. */
const MONEY_LEGAL_PATTERNS = [
  /\brembours\w*/i,
  /\bremboursez\b/i,
  /\bavoir\b\s+(commercial|un\s+geste)/i,
  /\bchargeback\b/i,
  /\bpaypal\b/i,
  /\blitige\b/i,
  /\bdispute\b/i,
  /\bavocat\b/i,
  /\blawyer\b/i,
  /\bmise\s+en\s+demeure\b/i,
  /\bplainte\b/i,
  /\bpolice\b/i,
  /\bgendarmerie\b/i,
  /\btribunal\b/i,
  /\bsmall\s+claims\b/i,
  /\bdgccrf\b/i,
  /\bsignalement\b/i,
  /\bfraude\b/i,
  /\barnaque\b/i,
  /\bscam\b/i,
  /\bescroc\w*/i,
  /\bcontest\w*\s+(le|la|ce|cette|mon|ma)\b/i,
];

/** Motifs d'agressivite. Volontairement court : le classifieur fait le reste. */
const ABUSE_PATTERNS = [
  /\b(connard|salope|enculé|encule|fdp|ta\s+gueule|ferme\s+ta)\b/i,
  /\b(fuck|asshole|bitch|bastard)\b/i,
  /\bmenac\w*\s+(de|te|vous)\b/i,
];

/** Champs de contexte qui viennent d'une commande precise. */
const ORDER_FIELDS = new Set(['carrier', 'trackingNumber', 'trackingUrl', 'shipByDate']);

/** L'intention divulgue-t-elle des donnees propres a UNE commande ? */
export function usesOrderData(intent) {
  return getIntent(intent).requires.some((field) => ORDER_FIELDS.has(field));
}

export function containsMoneyOrLegal(text = '') {
  return MONEY_LEGAL_PATTERNS.some((re) => re.test(text));
}

export function containsAbuse(text = '') {
  return ABUSE_PATTERNS.some((re) => re.test(text));
}

/**
 * @typedef {object} GuardrailContext
 * @property {object} classification  sortie du classifieur
 * @property {object} thread          conversation lue dans le dashboard
 * @property {object} order           contexte commande connu (peut etre vide)
 * @property {object} counters        compteurs de la periode courante
 * @property {object} config          configuration effective
 * @property {number} nowMs           horodatage injecte (jamais Date.now() ici)
 */

/** @type {{id: string, severity: 'review'|'escalate', test: (ctx: GuardrailContext) => string|null}[]} */
export const RULES = [
  {
    id: 'kill_switch',
    severity: 'review',
    test: ({ config }) =>
      config.killSwitch ? "Coupe-circuit active : tous les envois automatiques sont suspendus" : null,
  },
  {
    id: 'auto_send_disabled',
    severity: 'review',
    test: ({ config }) =>
      config.autoSendEnabled ? null : "L'envoi automatique est desactive dans la configuration",
  },
  {
    id: 'intent_not_allowlisted',
    severity: 'review',
    test: ({ classification, config }) => {
      const intent = classification.intent;
      if (getIntent(intent).route !== ROUTE.AUTO) {
        return `L'intention « ${getIntent(intent).label} » n'est jamais envoyee automatiquement`;
      }
      if (!config.autoSendIntents.includes(intent)) {
        return `L'intention « ${getIntent(intent).label} » n'est pas dans la liste blanche configuree`;
      }
      return null;
    },
  },
  {
    id: 'low_confidence',
    severity: 'review',
    test: ({ classification, config }) =>
      classification.confidence < config.minConfidence
        ? `Confiance de classification trop faible (${classification.confidence.toFixed(2)} < ${config.minConfidence})`
        : null,
  },
  {
    id: 'multi_intent',
    severity: 'review',
    test: ({ classification }) =>
      classification.isMultiIntent
        ? 'Le message contient plusieurs demandes distinctes'
        : null,
  },
  {
    id: 'missing_context',
    severity: 'review',
    test: ({ classification, order }) => {
      const missing = missingContext(classification.intent, order);
      return missing.length
        ? `Contexte commande incomplet : ${missing.join(', ')}`
        : null;
    },
  },
  {
    // L'API Whatnot ne renvoie pas l'acheteur : une commande retrouvee grace au
    // numero cite par le client n'est pas PROUVEE comme etant la sienne. Or un
    // suivi revele ou et quand le colis est livre. On ne l'envoie donc pas seul.
    id: 'unverified_order_match',
    severity: 'review',
    test: ({ classification, order }) =>
      order.verified === false && usesOrderData(classification.intent)
        ? "Commande retrouvee par le numero cite, mais rien ne prouve qu'elle appartient a ce client : a confirmer"
        : null,
  },
  {
    id: 'ambiguous_orders',
    severity: 'review',
    test: ({ classification, order }) =>
      order.ambiguous && usesOrderData(classification.intent)
        ? 'Ce client a plusieurs colis en cours : impossible de savoir duquel il parle'
        : null,
  },
  {
    id: 'multiple_shipments',
    severity: 'review',
    test: ({ classification, order }) =>
      order.multipleShipments && usesOrderData(classification.intent)
        ? 'La commande est repartie sur plusieurs colis'
        : null,
  },
  {
    id: 'order_cancelled',
    severity: 'review',
    test: ({ classification, order }) =>
      order.fulfillment === 'cancelled' && usesOrderData(classification.intent)
        ? 'La commande est annulee'
        : null,
  },
  {
    id: 'order_failed',
    severity: 'review',
    test: ({ classification, order }) =>
      order.failureReason && usesOrderData(classification.intent)
        ? `La commande est en echec cote Whatnot (${order.failureReason})`
        : null,
  },
  {
    // « Ou est mon colis ? » alors que le transporteur l'annonce livre : ce
    // n'est plus une question de suivi, c'est un possible colis non recu.
    id: 'delivered_but_asking',
    severity: 'review',
    test: ({ classification, order }) =>
      order.fulfillment === 'delivered' && classification.intent === 'order_status'
        ? 'Le suivi indique « livre » : possible colis non recu, a traiter par un salarie'
        : null,
  },
  {
    id: 'unsupported_language',
    severity: 'review',
    test: ({ classification, config }) =>
      config.supportedLanguages.includes(classification.language)
        ? null
        : `Langue non prise en charge pour l'envoi automatique (${classification.language})`,
  },
  {
    id: 'money_or_legal_content',
    severity: 'review',
    test: ({ thread }) =>
      containsMoneyOrLegal(thread.lastCustomerMessage)
        ? 'Le message evoque de l\'argent, un litige ou une procedure'
        : null,
  },
  {
    id: 'money_request_flagged',
    severity: 'review',
    test: ({ classification }) =>
      classification.containsMoneyRequest
        ? 'Le classifieur a detecte une demande financiere'
        : null,
  },
  {
    id: 'legal_threat_flagged',
    severity: 'escalate',
    test: ({ classification }) =>
      classification.containsLegalThreat ? 'Menace juridique detectee' : null,
  },
  {
    id: 'abusive_content',
    severity: 'escalate',
    test: ({ classification, thread }) =>
      classification.isAbusive || containsAbuse(thread.lastCustomerMessage)
        ? 'Message agressif : traitement humain obligatoire'
        : null,
  },
  {
    id: 'negative_sentiment',
    severity: 'review',
    test: ({ classification, config }) =>
      classification.sentiment <= config.minSentiment
        ? `Client mecontent (sentiment ${classification.sentiment} <= ${config.minSentiment})`
        : null,
  },
  {
    id: 'high_urgency',
    severity: 'escalate',
    test: ({ classification, config }) =>
      classification.urgency >= config.escalateUrgency
        ? `Urgence elevee (${classification.urgency})`
        : null,
  },
  {
    id: 'thread_flagged',
    severity: 'escalate',
    test: ({ thread }) =>
      thread.escalated ? 'Conversation deja marquee comme escaladee' : null,
  },
  {
    id: 'human_took_over',
    severity: 'review',
    test: ({ thread }) =>
      thread.humanRepliedAfterLastAuto
        ? 'Un salarie a repris la main sur cette conversation'
        : null,
  },
  {
    id: 'repeated_customer_messages',
    severity: 'review',
    test: ({ thread, config }) =>
      thread.unansweredCustomerMessages >= config.maxUnansweredBeforeHuman
        ? `Le client a relance ${thread.unansweredCustomerMessages} fois sans reponse humaine`
        : null,
  },
  {
    id: 'auto_reply_loop',
    severity: 'review',
    test: ({ thread, config }) =>
      thread.autoRepliesSent >= config.maxAutoRepliesPerThread
        ? `Deja ${thread.autoRepliesSent} reponse(s) automatique(s) sur ce fil`
        : null,
  },
  {
    id: 'order_value_too_high',
    severity: 'review',
    test: ({ order, config }) => {
      const value = Number(order.totalAmount);
      return Number.isFinite(value) && value > config.maxAutoOrderValue
        ? `Montant de commande superieur au plafond (${value} > ${config.maxAutoOrderValue})`
        : null;
    },
  },
  {
    id: 'message_too_long',
    severity: 'review',
    test: ({ thread, config }) =>
      (thread.lastCustomerMessage || '').length > config.maxMessageLength
        ? 'Message trop long pour une reponse automatique'
        : null,
  },
  {
    id: 'hourly_quota_exhausted',
    severity: 'review',
    test: ({ counters, config }) =>
      counters.autoSentThisHour >= config.maxAutoSendsPerHour
        ? `Quota horaire d'envois automatiques atteint (${config.maxAutoSendsPerHour}/h)`
        : null,
  },
  {
    id: 'outside_business_hours',
    severity: 'review',
    test: ({ nowMs, config }) => {
      if (!config.businessHours) return null;
      const { startHour, endHour, timeZone } = config.businessHours;
      const hour = hourInTimeZone(nowMs, timeZone);
      return hour >= startHour && hour < endHour
        ? null
        : `Hors plage horaire autorisee (${startHour}h-${endHour}h ${timeZone})`;
    },
  },
];

/**
 * Heure locale (0-23) dans un fuseau donne, sans dependance externe.
 * @param {number} ms
 * @param {string} timeZone
 */
export function hourInTimeZone(ms, timeZone) {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    hour12: false,
  }).format(new Date(ms));
  return Number.parseInt(formatted, 10);
}

/**
 * Evalue toutes les regles et renvoie les blocages.
 * @param {GuardrailContext} ctx
 * @returns {{id: string, severity: string, reason: string}[]}
 */
export function evaluate(ctx) {
  const blocks = [];
  for (const rule of RULES) {
    let reason;
    try {
      reason = rule.test(ctx);
    } catch (err) {
      // Une regle qui plante bloque : on ne relache jamais un garde-fou casse.
      reason = `Garde-fou « ${rule.id} » en erreur : ${err.message}`;
    }
    if (reason) blocks.push({ id: rule.id, severity: rule.severity, reason });
  }
  return blocks;
}
