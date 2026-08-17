/**
 * Taxonomie des demandes SAV Whatnot.
 *
 * Chaque intention porte trois informations decisives :
 *  - `route`    : le traitement par defaut (envoi automatique, brouillon, escalade)
 *  - `requires` : les champs de contexte indispensables pour repondre. Si l'un
 *                 manque, l'envoi automatique est bloque (on ne devine jamais un
 *                 numero de suivi ou une date).
 *  - `label`    : libelle FR affiche dans le panneau et les statistiques.
 *
 * Regle de conception : une intention n'est `AUTO` que si une reponse fausse
 * coute au maximum un message de plus. Des qu'il y a de l'argent, un litige ou
 * une promesse contractuelle en jeu, c'est REVIEW ou ESCALATE.
 */

export const ROUTE = {
  AUTO: 'auto', // reponse envoyee sans intervention (si aucun garde-fou ne bloque)
  REVIEW: 'review', // brouillon prepare, un humain valide
  ESCALATE: 'escalate', // remonte en priorite, jamais d'envoi automatique
};

export const INTENTS = {
  // ---------------------------------------------------------------- AUTO
  order_status: {
    route: ROUTE.AUTO,
    label: 'Suivi de commande',
    // Le lien de suivi est exige parce que le gabarit l'affiche. S'il est absent
    // de l'export, `orders.js` le derive du transporteur ; transporteur inconnu
    // = pas de lien = relecture humaine.
    requires: ['carrier', 'trackingNumber', 'trackingUrl'],
  },
  shipping_delay: {
    route: ROUTE.AUTO,
    label: "Delai d'expedition",
    requires: ['shipByDate'],
  },
  combined_shipping: {
    route: ROUTE.AUTO,
    label: 'Regroupement de colis',
    requires: [],
  },
  invoice_request: {
    route: ROUTE.AUTO,
    label: 'Demande de facture',
    requires: [],
  },
  next_show_question: {
    route: ROUTE.AUTO,
    label: 'Prochain live',
    requires: ['nextShowLabel'],
  },
  giveaway_question: {
    route: ROUTE.AUTO,
    label: 'Question giveaway',
    requires: [],
  },
  greeting_thanks: {
    route: ROUTE.AUTO,
    label: 'Remerciement / salutation',
    requires: [],
  },
  spam_offtopic: {
    route: ROUTE.AUTO,
    label: 'Hors sujet / spam',
    requires: [],
  },

  // -------------------------------------------------------------- REVIEW
  address_change: {
    route: ROUTE.REVIEW,
    label: "Changement d'adresse",
    requires: [],
  },
  item_not_received: {
    route: ROUTE.REVIEW,
    label: 'Colis non recu',
    requires: [],
  },
  item_damaged: {
    route: ROUTE.REVIEW,
    label: 'Article endommage',
    requires: [],
  },
  not_as_described: {
    route: ROUTE.REVIEW,
    label: 'Non conforme a la description',
    requires: [],
  },
  return_request: {
    route: ROUTE.REVIEW,
    label: 'Demande de retour',
    requires: [],
  },
  refund_request: {
    route: ROUTE.REVIEW,
    label: 'Demande de remboursement',
    requires: [],
  },
  cancel_order: {
    route: ROUTE.REVIEW,
    label: 'Annulation de commande',
    requires: [],
  },
  payment_issue: {
    route: ROUTE.REVIEW,
    label: 'Probleme de paiement',
    requires: [],
  },
  authenticity_question: {
    route: ROUTE.REVIEW,
    label: "Question d'authenticite",
    requires: [],
  },
  product_question: {
    route: ROUTE.REVIEW,
    label: 'Question produit',
    requires: [],
  },
  other: {
    route: ROUTE.REVIEW,
    label: 'Autre',
    requires: [],
  },

  // ------------------------------------------------------------ ESCALATE
  abusive: {
    route: ROUTE.ESCALATE,
    label: 'Message agressif',
    requires: [],
  },
  legal_threat: {
    route: ROUTE.ESCALATE,
    label: 'Menace juridique',
    requires: [],
  },
  chargeback_dispute: {
    route: ROUTE.ESCALATE,
    label: 'Litige / chargeback',
    requires: [],
  },
};

/** Liste des cles d'intention, pour l'enum du schema JSON du classifieur. */
export const INTENT_KEYS = Object.keys(INTENTS);

/** Intentions eligibles a l'envoi automatique (avant application des garde-fous). */
export const AUTO_SENDABLE = INTENT_KEYS.filter((k) => INTENTS[k].route === ROUTE.AUTO);

/**
 * @param {string} intent
 * @returns {{route: string, label: string, requires: string[]}}
 */
export function getIntent(intent) {
  return INTENTS[intent] ?? INTENTS.other;
}

/**
 * Champs de contexte manquants pour repondre a cette intention.
 * @param {string} intent
 * @param {Record<string, unknown>} context
 * @returns {string[]}
 */
export function missingContext(intent, context = {}) {
  return getIntent(intent).requires.filter((field) => {
    const value = context[field];
    return value === undefined || value === null || String(value).trim() === '';
  });
}
