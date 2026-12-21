/**
 * Bibliotheque de reponses enregistrees.
 *
 * Une reponse enregistree est un texte que la boutique envoie deja, ecrit une
 * fois, avec des emplacements que le relais remplit a partir des donnees
 * reelles : prenom du client, contenu du colis, transporteur, numero de suivi,
 * etat de livraison. C'est la meme bibliotheque qui sert :
 *
 *  - aux envois automatiques (rendu STRICT : une donnee manquante bloque) ;
 *  - aux brouillons proposes au salarie (rendu SOUPLE : la donnee manquante
 *    apparait entre crochets, « [numero de suivi ?] », et l'envoi est refuse
 *    tant qu'il en reste) ;
 *  - a la liste dans laquelle le salarie pioche depuis le panneau.
 *
 * Syntaxe d'un texte :
 *    {{greeting}}                      une variable
 *    {{#if trackingNumber}}…{{/if}}    bloc affiche si la variable est renseignee
 *    {{#if isDelivered}}…{{else}}…{{/if}}
 *    {{#unless hasOrder}}…{{/unless}}  bloc affiche si elle est vide
 * Les blocs ne s'imbriquent pas : c'est volontaire, un texte client doit rester
 * lisible par la personne qui le maintient.
 *
 * Les reponses par defaut ci-dessous sont un point de depart. La boutique les
 * remplace ou les complete par les siennes (data/replies.json, editable depuis
 * les options de l'extension) : une reponse de meme identifiant prend la place
 * de celle par defaut.
 */

import { INTENTS } from './intents.js';
import { TEMPLATES, buildValues } from './templates.js';

/** Variables disponibles dans un texte, avec leur libelle pour les salaries. */
export const VARIABLES = {
  greeting: 'salutation (« Bonjour Marie, »)',
  sellerName: 'signature',
  shopName: 'nom de la boutique',
  orderRef: 'numéro de commande',
  items: 'articles de la commande',
  parcelItems: 'contenu complet du colis',
  carrier: 'transporteur',
  trackingNumber: 'numéro de suivi',
  trackingUrl: 'lien de suivi',
  shippedLine: 'phrase « votre commande est partie »',
  deliveryMode: 'mode de livraison (« en point relais », « à domicile »)',
  shipByDate: "date limite d'expédition",
  nextShowLabel: 'date du prochain live',
  returnPolicy: 'politique de retour',
  shippingSla: "délai d'expédition annoncé",
  hasOrder: 'vrai si une commande est rattachée',
  isPending: 'vrai si le colis n\'est pas encore parti',
  isShipped: 'vrai si le colis est en cours d\'acheminement',
  isDelivered: 'vrai si le colis est annoncé livré',
  isCancelled: 'vrai si la commande est annulée',
  isPickupPoint: 'vrai si livraison en point relais',
  isHomeDelivery: 'vrai si livraison à domicile',
};

const FR = 'fr';
const BLOCK = /\{\{#(if|unless)\s+([a-zA-Z0-9_]+)\s*\}\}([\s\S]*?)\{\{\/\1\}\}/g;
const ELSE = /\{\{else\}\}/;
const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;
/** Marqueur laisse par le rendu souple a la place d'une donnee manquante. */
export const GAP = /\[[^\[\]\n]{1,60} \?\]/;

const filled = (value) => value !== undefined && value !== null && String(value).trim() !== '';

/**
 * Rend un texte.
 * @param {string} body
 * @param {Record<string, unknown>} values
 * @param {{strict?: boolean}} options strict : leve une erreur si une donnee manque
 * @returns {{text: string, missing: string[]}}
 */
export function renderTemplate(body, values = {}, { strict = false } = {}) {
  const missing = [];

  const withBlocks = String(body).replace(BLOCK, (_, kind, key, inner) => {
    const [whenTrue, whenFalse = ''] = inner.split(ELSE);
    const truthy = filled(values[key]);
    return (kind === 'if' ? truthy : !truthy) ? whenTrue : whenFalse;
  });

  const text = withBlocks.replace(PLACEHOLDER, (_, key) => {
    if (filled(values[key])) return String(values[key]).trim();
    missing.push(key);
    return strict ? '' : `[${shortLabel(key)} ?]`;
  });

  const unique = [...new Set(missing)];
  if (strict && unique.length) {
    throw new Error(`Valeurs manquantes pour le gabarit : ${unique.join(', ')}`);
  }
  return { text: tidy(text), missing: unique };
}

/** Un bloc conditionnel vide ne doit pas laisser trois lignes blanches. */
function tidy(text) {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function shortLabel(key) {
  return (VARIABLES[key] || key).split(' (')[0];
}

/**
 * Verifie qu'un texte est rendable : variables connues, blocs bien fermes.
 * @param {string} body
 * @returns {string[]} problemes, en francais ; vide si le texte est valide
 */
export function validateTemplate(body) {
  const problems = [];
  const source = String(body ?? '');
  if (!source.trim()) return ['Le texte est vide'];

  const stripped = source.replace(BLOCK, (_, kind, key, inner) => {
    if (!(key in VARIABLES)) problems.push(`Variable inconnue dans un bloc : ${key}`);
    if (/\{\{#(if|unless)/.test(inner)) problems.push('Les blocs {{#if}} ne peuvent pas être imbriqués');
    return inner.replace(ELSE, '');
  });
  if (/\{\{[#/]|\{\{else\}\}/.test(stripped)) {
    problems.push('Bloc {{#if}} / {{#unless}} mal fermé');
  }
  for (const match of stripped.matchAll(PLACEHOLDER)) {
    if (!(match[1] in VARIABLES)) problems.push(`Variable inconnue : {{${match[1]}}}`);
  }
  // Une accolade orpheline partirait telle quelle chez le client.
  const leftovers = stripped.replace(PLACEHOLDER, '');
  if (/\{\{|\}\}/.test(leftovers)) problems.push('Accolades {{ }} mal formées');
  return [...new Set(problems)];
}

/**
 * Verifie une reponse complete avant de l'enregistrer.
 * @returns {string[]} problemes ; vide si valide
 */
export function validateReply(reply) {
  const problems = [];
  if (!reply || typeof reply !== 'object') return ['Réponse invalide'];
  if (!String(reply.title ?? '').trim()) problems.push('Le titre est obligatoire');
  if (!reply.body || typeof reply.body !== 'object' || !filled(reply.body.fr)) {
    problems.push('Le texte français est obligatoire');
  }
  for (const [language, body] of Object.entries(reply.body || {})) {
    if (!filled(body)) continue;
    for (const problem of validateTemplate(body)) problems.push(`${language} : ${problem}`);
  }
  for (const intent of reply.intents || []) {
    if (!(intent in INTENTS)) problems.push(`Type de demande inconnu : ${intent}`);
  }
  for (const state of reply.when?.fulfillment || []) {
    if (!['pending', 'shipped', 'delivered', 'cancelled'].includes(state)) {
      problems.push(`État de commande inconnu : ${state}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- textes

const SIGN_FR = `Bonne journée,
{{sellerName}}`;
const SIGN_EN = `Best,
{{sellerName}}`;

/**
 * Reponses propres au SAV, en plus des gabarits historiques.
 * L'ordre compte : pour une meme demande, la premiere dont les conditions
 * correspondent est proposee. Les variantes les plus precises viennent d'abord.
 */
const SAV_REPLIES = [
  {
    // Procedure de la boutique : toute declaration de produit manquant donne
    // lieu a la meme demande de pieces avant verification.
    id: 'missing_item',
    title: 'Produit manquant — demande du bordereau et des photos',
    intents: ['missing_item'],
    body: {
      fr: `{{greeting}}

Merci de nous avoir prévenus, nous allons vérifier cela.

Pour lancer la vérification, pouvez-vous nous envoyer :
1. une photo du bordereau d'envoi qui se trouve à l'intérieur de votre colis ;
2. une photo de tous les produits reçus, avec le numéro inscrit sur chaque produit bien visible.
{{#if parcelItems}}
D'après notre préparation, votre colis contenait : {{parcelItems}}.
{{/if}}
Dès réception de ces éléments, nous comparons avec notre préparation et nous revenons vers vous.

${SIGN_FR}`,
      en: `{{greeting}}

Thanks for letting us know, we'll look into it.

To start the check, could you send us:
1. a photo of the packing slip that was inside your parcel;
2. a photo of all the items you received, with the number written on each item clearly visible.
{{#if parcelItems}}
According to our packing record, your parcel contained: {{parcelItems}}.
{{/if}}
As soon as we have these, we'll compare them with our packing record and get back to you.

${SIGN_EN}`,
    },
  },
  {
    id: 'wrong_item',
    title: 'Mauvais produit reçu — demande du bordereau et des photos',
    intents: ['not_as_described'],
    body: {
      fr: `{{greeting}}

Merci de nous avoir prévenus, nous allons vérifier cela.

Pour comprendre ce qui s'est passé, pouvez-vous nous envoyer :
1. une photo du produit reçu, avec le numéro inscrit dessus bien visible ;
2. une photo du bordereau d'envoi qui se trouve à l'intérieur de votre colis.

Dès réception, nous comparons avec notre préparation et nous revenons vers vous.

${SIGN_FR}`,
    },
  },
  {
    id: 'item_damaged',
    title: 'Article endommagé — demande de photos',
    intents: ['item_damaged'],
    body: {
      fr: `{{greeting}}

Nous sommes désolés que votre article soit arrivé abîmé.

Pour traiter votre demande, pouvez-vous nous envoyer :
1. une photo du produit endommagé, avec le numéro inscrit dessus bien visible ;
2. une photo du colis et de son emballage ;
3. une photo du bordereau d'envoi qui se trouve à l'intérieur du colis.

Dès réception, nous revenons vers vous.

${SIGN_FR}`,
      en: `{{greeting}}

We're sorry your item arrived damaged.

To handle your request, could you send us:
1. a photo of the damaged item, with the number written on it clearly visible;
2. a photo of the parcel and its packaging;
3. a photo of the packing slip that was inside the parcel.

We'll get back to you as soon as we have them.

${SIGN_EN}`,
    },
  },
  {
    id: 'not_received_delivered',
    title: 'Colis non reçu — le suivi indique « livré »',
    intents: ['item_not_received'],
    when: { fulfillment: ['delivered'] },
    body: {
      fr: `{{greeting}}

D'après le suivi {{carrier}}, votre colis est indiqué comme livré{{#if isPickupPoint}} (livraison en point relais){{/if}} :
{{trackingNumber}}
{{trackingUrl}}

Pouvez-vous vérifier {{#if isPickupPoint}}auprès du point relais indiqué sur le suivi{{else}}votre boîte aux lettres, ainsi qu'auprès de vos voisins ou de votre gardien{{/if}} ?

Si le colis reste introuvable, répondez à ce message : nous ouvrons une réclamation auprès du transporteur.

${SIGN_FR}`,
    },
  },
  {
    id: 'not_received_in_transit',
    title: 'Colis non reçu — encore en cours d\'acheminement',
    intents: ['item_not_received'],
    when: { fulfillment: ['shipped'] },
    body: {
      fr: `{{greeting}}

Votre colis est en cours d'acheminement{{#if deliveryMode}}, en livraison {{deliveryMode}}{{/if}}. Vous pouvez le suivre ici :
{{carrier}} — {{trackingNumber}}
{{trackingUrl}}

Si le suivi n'évolue plus pendant plus de 5 jours ouvrés, répondez à ce message et nous ouvrons une réclamation auprès du transporteur.

${SIGN_FR}`,
    },
  },
  {
    id: 'not_received_pending',
    title: 'Colis non reçu — pas encore expédié',
    intents: ['item_not_received'],
    when: { fulfillment: ['pending'] },
    body: {
      fr: `{{greeting}}

Votre commande n'a pas encore été remise au transporteur{{#if shipByDate}} : elle part au plus tard le {{shipByDate}}{{/if}}.
Vous recevrez le numéro de suivi par notification Whatnot dès que le colis est pris en charge.

${SIGN_FR}`,
    },
  },
];

/** Gabarits historiques (envois automatiques) exposes comme reponses. */
const TEMPLATE_REPLIES = Object.entries(TEMPLATES).map(([intent, body]) => ({
  id: intent,
  title: INTENTS[intent]?.label || intent,
  intents: [intent],
  body,
}));

/** Bibliotheque par defaut, dans l'ordre de priorite. */
export const DEFAULT_REPLIES = [...SAV_REPLIES, ...TEMPLATE_REPLIES].map((reply) => ({
  when: {},
  ...reply,
  builtin: true,
}));

// ---------------------------------------------------------------- selection

/**
 * Fusionne les reponses de la boutique avec celles par defaut.
 * Les reponses de la boutique passent d'abord ; une reponse de meme identifiant
 * qu'une reponse par defaut la remplace, a la meme place.
 * @param {object[]} custom
 */
export function mergeLibrary(custom = []) {
  const byId = new Map(custom.map((reply) => [reply.id, reply]));
  const additions = custom
    .filter((reply) => !DEFAULT_REPLIES.some((d) => d.id === reply.id))
    .map((reply) => ({ when: {}, intents: [], ...reply, builtin: false, overridden: false }));
  const defaults = DEFAULT_REPLIES.map((reply) =>
    byId.has(reply.id)
      ? { when: {}, intents: [], ...byId.get(reply.id), builtin: true, overridden: true }
      : { ...reply, overridden: false },
  );
  return [...additions, ...defaults];
}

/** Les conditions d'une reponse sont-elles remplies par cette commande ? */
export function matchesWhen(reply, order = {}) {
  const states = reply.when?.fulfillment;
  if (Array.isArray(states) && states.length && !states.includes(order.fulfillment)) return false;
  const kinds = reply.when?.deliveryKind;
  if (Array.isArray(kinds) && kinds.length && !kinds.includes(order.deliveryKind)) return false;
  return true;
}

/**
 * Reponse a proposer pour une demande : la premiere, dans l'ordre de la
 * bibliotheque, qui vise cette demande et dont les conditions correspondent.
 */
export function pickReply(library, intent, order = {}) {
  return (
    (library || DEFAULT_REPLIES).find(
      (reply) => (reply.intents || []).includes(intent) && matchesWhen(reply, order),
    ) || null
  );
}

/**
 * Rend une reponse pour une conversation.
 * @returns {{id: string, title: string, text: string, language: string, missing: string[]}}
 */
export function renderReply(reply, { language = FR, thread, order, config, strict = false }) {
  const effective = filled(reply.body?.[language]) ? language : FR;
  const values = buildValues({ thread, order, config, language: effective });
  const { text, missing } = renderTemplate(reply.body[effective], values, { strict });
  return {
    id: reply.id,
    title: reply.title,
    text,
    language: effective,
    missing: missing.map(shortLabel),
  };
}

/**
 * Toute la bibliotheque, rendue pour la conversation en cours : c'est la liste
 * dans laquelle le salarie pioche. Les reponses dont les conditions ne
 * correspondent pas a l'etat de la commande sont ecartees (proposer « votre
 * colis est livre » pour un colis pas encore parti n'aide personne).
 */
export function renderLibrary(library, { intent, language, thread, order, config }) {
  const suggested = pickReply(library, intent, order);
  const hasOrder = Boolean(order?.reference);
  const rank = (reply) => {
    if (reply.id === suggested?.id) return 0;
    if ((reply.intents || []).includes(intent)) return 1;
    return 2;
  };
  return (library || DEFAULT_REPLIES)
    .filter((reply) => !hasOrder || matchesWhen(reply, order))
    .map((reply, index) => ({ reply, index }))
    .sort((a, b) => rank(a.reply) - rank(b.reply) || a.index - b.index)
    .map(({ reply }) => ({
      ...renderReply(reply, { language, thread, order, config }),
      suggested: reply.id === suggested?.id,
      intents: reply.intents || [],
    }));
}
