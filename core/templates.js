/**
 * Reponses deterministes pour les intentions envoyees automatiquement.
 *
 * Pourquoi des gabarits et non du texte genere : une reponse envoyee sans
 * relecture doit etre reproductible, relisible en amont et auditable apres coup.
 * Le modele sert a *classer* et a *rediger les brouillons* ; il n'ecrit jamais
 * le texte qui part tout seul.
 *
 * Le rendu est strict : si un placeholder n'a pas de valeur, `render` leve une
 * erreur au lieu de produire « votre colis {{trackingNumber}} ».
 */

import { formatDeadline } from './order-context.js';

const FR = 'fr';
const EN = 'en';

export const TEMPLATES = {
  order_status: {
    [FR]: `{{greeting}}

{{shippedLine}} Vous pouvez suivre le colis ici :
{{carrier}} — {{trackingNumber}}
{{trackingUrl}}

Les mises à jour du transporteur peuvent prendre 24 à 48 h avant d'apparaître.
Si le suivi n'évolue plus pendant plus de 5 jours ouvrés, répondez à ce message et nous prenons le relais.

Bonne journée,
{{sellerName}}`,
    [EN]: `{{greeting}}

{{shippedLine}} You can track it here:
{{carrier}} — {{trackingNumber}}
{{trackingUrl}}

Carrier updates can take 24-48 hours to appear.
If tracking stops moving for more than 5 business days, just reply here and we'll take over.

Best,
{{sellerName}}`,
  },

  shipping_delay: {
    [FR]: `{{greeting}}

Merci pour votre achat. Votre commande part au plus tard le {{shipByDate}}.
Vous recevrez le numéro de suivi par notification Whatnot dès que le colis est remis au transporteur.

À très vite,
{{sellerName}}`,
    [EN]: `{{greeting}}

Thanks for your purchase. Your order ships by {{shipByDate}} at the latest.
You'll get the tracking number through a Whatnot notification as soon as the parcel is handed to the carrier.

Best,
{{sellerName}}`,
  },

  combined_shipping: {
    [FR]: `{{greeting}}

Oui, nous regroupons tous vos achats dans un seul colis : rien à faire de votre côté.
Le suivi sera rattaché à la commande la plus récente, et l'ensemble part une fois le dernier article payé.

Bonne journée,
{{sellerName}}`,
    [EN]: `{{greeting}}

Yes, we combine all your purchases into a single parcel — nothing to do on your side.
Tracking will be attached to your most recent order, and everything ships once the last item is paid for.

Best,
{{sellerName}}`,
  },

  invoice_request: {
    [FR]: `{{greeting}}

Pour récupérer votre justificatif d'achat : ouvrez l'application Whatnot, allez dans Profil > Commandes, sélectionnez la commande concernée puis « Reçu ». Le document est téléchargeable en PDF.

Si vous avez besoin d'une facture avec des mentions particulières (raison sociale, numéro de TVA), répondez à ce message avec les informations et nous l'établissons.

Bonne journée,
{{sellerName}}`,
    [EN]: `{{greeting}}

To get your purchase receipt: open the Whatnot app, go to Profile > Orders, select the order, then tap "Receipt". You can download it as a PDF.

If you need an invoice with specific details (company name, VAT number), reply here with the information and we'll issue one.

Best,
{{sellerName}}`,
  },

  next_show_question: {
    [FR]: `{{greeting}}

Notre prochain live : {{nextShowLabel}}.
Le plus simple est de suivre la boutique {{shopName}} sur Whatnot : vous recevrez une notification au démarrage.

À très vite,
{{sellerName}}`,
    [EN]: `{{greeting}}

Our next show: {{nextShowLabel}}.
The easiest way not to miss it is to follow {{shopName}} on Whatnot — you'll get a notification when we go live.

See you there,
{{sellerName}}`,
  },

  giveaway_question: {
    [FR]: `{{greeting}}

Les giveaways sont annoncés et tirés au sort en direct pendant le live, via l'outil Whatnot. Les conditions de participation sont rappelées à l'écran au moment du tirage.
Si vous avez gagné, l'article apparaît automatiquement dans vos commandes et part avec votre prochain colis.

Bonne journée,
{{sellerName}}`,
    [EN]: `{{greeting}}

Giveaways are announced and drawn live during the show using Whatnot's built-in tool. The entry conditions are shown on screen at the time of the draw.
If you won, the item appears automatically in your orders and ships with your next parcel.

Best,
{{sellerName}}`,
  },

  greeting_thanks: {
    [FR]: `{{greeting}}

Merci beaucoup, c'est noté et ça fait plaisir !
N'hésitez pas si vous avez besoin de quoi que ce soit.

À très vite,
{{sellerName}}`,
    [EN]: `{{greeting}}

Thank you so much — much appreciated!
Don't hesitate if you need anything at all.

Best,
{{sellerName}}`,
  },

  spam_offtopic: {
    [FR]: `Bonjour,

Ce canal est réservé au suivi des commandes passées sur notre boutique Whatnot.
Si votre message concerne une commande, précisez son numéro et nous vous répondons.

Bonne journée,
{{sellerName}}`,
    [EN]: `Hello,

This channel is for questions about orders placed in our Whatnot shop.
If your message is about an order, share the order number and we'll get back to you.

Best,
{{sellerName}}`,
  },
};

const PLACEHOLDER = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

/**
 * Placeholders presents dans un gabarit.
 * @param {string} template
 * @returns {string[]}
 */
export function placeholdersOf(template) {
  return [...new Set([...template.matchAll(PLACEHOLDER)].map((m) => m[1]))];
}

/**
 * Recupere un gabarit, avec repli sur le francais si la langue n'existe pas.
 * @param {string} intent
 * @param {string} language
 * @returns {string|null}
 */
export function templateFor(intent, language = FR) {
  const byLang = TEMPLATES[intent];
  if (!byLang) return null;
  return byLang[language] ?? byLang[FR] ?? null;
}

/**
 * Rend un gabarit. Leve une erreur si une valeur manque : mieux vaut un
 * brouillon a valider qu'un message avec un trou.
 * @param {string} template
 * @param {Record<string, unknown>} values
 * @returns {string}
 */
export function render(template, values = {}) {
  const missing = [];
  const output = template.replace(PLACEHOLDER, (_, key) => {
    const value = values[key];
    if (value === undefined || value === null || String(value).trim() === '') {
      missing.push(key);
      return '';
    }
    return String(value).trim();
  });
  if (missing.length) {
    throw new Error(`Valeurs manquantes pour le gabarit : ${[...new Set(missing)].join(', ')}`);
  }
  return output;
}

/**
 * Extrait un prenom presentable d'un pseudo ou d'un nom complet.
 *
 * Regle : un identifiant contenant un chiffre est un pseudo, pas un prenom
 * (« xX_dark_99 », « marie2001 »). Mieux vaut « Bonjour, » qu'une salutation
 * qui sonne faux — c'est le premier mot que lit le client.
 */
export function firstName(name) {
  if (!name) return '';
  const raw = String(name);
  if (/\d/.test(raw)) return '';
  const first = raw.replace(/[_\-.]+/g, ' ').trim().split(/\s+/)[0] || '';
  if (first.length < 2) return '';
  // Lettres, apostrophes et traits d'union uniquement (Jean-Luc, N'Diaye).
  if (!/^[\p{L}][\p{L}'’-]*$/u.test(first)) return '';
  return first[0].toUpperCase() + first.slice(1).toLowerCase();
}

/**
 * Ligne de salutation. Sans prenom exploitable, on reste sur « Bonjour, ».
 * @param {string} name
 * @param {string} language
 */
export function greetingLine(name, language = FR) {
  const first = firstName(name);
  if (language === EN) return first ? `Hi ${first},` : 'Hello,';
  return first ? `Bonjour ${first},` : 'Bonjour,';
}

/**
 * Phrase d'annonce d'expedition, precisee par le mode de livraison quand l'API
 * le donne : un client qui attend un colis a domicile et un client qui doit
 * aller le chercher en point relais n'ont pas la meme chose a faire.
 */
export function shippedLine(deliveryKind, language = FR) {
  if (language === EN) {
    if (deliveryKind === 'pickup_point') return 'Your order has shipped and will be delivered to your pickup point.';
    if (deliveryKind === 'home') return 'Your order has shipped and will be delivered to your address.';
    return 'Your order has shipped.';
  }
  if (deliveryKind === 'pickup_point') return 'Votre commande est bien partie, en livraison en point relais.';
  if (deliveryKind === 'home') return 'Votre commande est bien partie, en livraison à domicile.';
  return 'Votre commande est bien partie.';
}

/**
 * Construit le dictionnaire de valeurs a partir du contexte metier.
 * @param {{thread: object, order: object, config: object, language: string}} params
 */
export function buildValues({ thread = {}, order = {}, config = {}, language = FR }) {
  return {
    greeting: greetingLine(thread.customerName, language),
    shippedLine: shippedLine(order.deliveryKind, language),
    sellerName: config.sellerName || '',
    shopName: config.shopName || config.sellerName || '',
    carrier: order.carrier || '',
    trackingNumber: order.trackingNumber || '',
    trackingUrl: order.trackingUrl || '',
    // Date ISO (API) : formatee dans la langue du client. Sinon le texte libre
    // venu de l'export CSV, tel quel.
    shipByDate: order.shipByDateIso
      ? formatDeadline(order.shipByDateIso, language, config.timeZone || 'Europe/Paris')
      : order.shipByDate || '',
    orderRef: order.reference || '',
    nextShowLabel: config.nextShowLabel || '',
    // --- donnees supplementaires, utilisees par la bibliotheque de reponses
    items: order.items || '',
    parcelItems: order.parcelItems || '',
    deliveryMode: order.deliveryMode || '',
    returnPolicy: config.returnPolicy || '',
    shippingSla: config.shippingSla || '',
    // Drapeaux pour les blocs conditionnels {{#if …}} : '1' ou chaine vide.
    hasOrder: order.reference ? '1' : '',
    isPending: order.fulfillment === 'pending' ? '1' : '',
    isShipped: order.fulfillment === 'shipped' ? '1' : '',
    isDelivered: order.fulfillment === 'delivered' ? '1' : '',
    isCancelled: order.fulfillment === 'cancelled' ? '1' : '',
    isPickupPoint: order.deliveryKind === 'pickup_point' ? '1' : '',
    isHomeDelivery: order.deliveryKind === 'home' ? '1' : '',
  };
}

/**
 * Rend la reponse automatique complete pour une intention.
 * @returns {{text: string, language: string}}
 */
export function renderAutoReply({ intent, language = FR, thread, order, config }) {
  const byLang = TEMPLATES[intent];
  if (!byLang) throw new Error(`Aucun gabarit pour l'intention « ${intent} »`);
  const effectiveLanguage = byLang[language] ? language : FR;
  const template = byLang[effectiveLanguage];
  const values = buildValues({ thread, order, config, language: effectiveLanguage });
  return { text: render(template, values), language: effectiveLanguage };
}
