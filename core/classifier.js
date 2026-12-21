/**
 * Contrat du classifieur : prompt systeme + schema JSON de sortie.
 *
 * Le schema est passe a l'API via `output_config.format`, ce qui garantit une
 * reponse structuree valide (pas de parsing defensif ni de retry sur JSON
 * casse). Il reste volontairement plat : chaque champ correspond a une decision
 * prise ensuite par `policy.js`, en code, de facon deterministe.
 */

import { INTENT_KEYS, INTENTS } from './intents.js';
import { redactThread } from './redact.js';

/** Schema JSON strict de la sortie du classifieur. */
export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    intent: {
      type: 'string',
      enum: INTENT_KEYS,
      description: "Intention principale du dernier message du client.",
    },
    confidence: {
      type: 'number',
      description: 'Confiance dans le choix de l\'intention, entre 0 et 1.',
    },
    language: {
      type: 'string',
      description: "Code langue ISO 639-1 du dernier message du client (ex : fr, en, es).",
    },
    sentiment: {
      type: 'integer',
      enum: [-2, -1, 0, 1, 2],
      description: 'Ton du client : -2 tres mecontent, 0 neutre, 2 tres satisfait.',
    },
    urgency: {
      type: 'integer',
      enum: [0, 1, 2, 3],
      description:
        '0 aucune urgence, 1 normale, 2 le client attend depuis longtemps, 3 situation a traiter immediatement.',
    },
    isMultiIntent: {
      type: 'boolean',
      description: 'true si le message contient plusieurs demandes distinctes.',
    },
    containsMoneyRequest: {
      type: 'boolean',
      description:
        'true si le client demande un remboursement, un geste commercial, un avoir ou contexte une somme.',
    },
    containsLegalThreat: {
      type: 'boolean',
      description:
        'true si le client evoque une procedure, un avocat, un signalement, une plainte ou un litige formel.',
    },
    isAbusive: {
      type: 'boolean',
      description: 'true si le message contient des insultes, des menaces ou une agressivite marquee.',
    },
    orderReference: {
      type: 'string',
      description: 'Numero ou reference de commande cite par le client, chaine vide si absent.',
    },
    summary: {
      type: 'string',
      description: 'Resume en francais de la demande, une phrase, pour le panneau salarie.',
    },
    missingInformation: {
      type: 'array',
      items: { type: 'string' },
      description:
        "Informations qu'un salarie devra recuperer pour traiter la demande (en francais). Tableau vide si tout est present.",
    },
    draftReply: {
      type: 'string',
      description:
        "Proposition de reponse au client, redigee dans SA langue, prete a envoyer apres relecture. Ne jamais promettre un remboursement, un delai ou un geste commercial non confirme.",
    },
  },
  required: [
    'intent',
    'confidence',
    'language',
    'sentiment',
    'urgency',
    'isMultiIntent',
    'containsMoneyRequest',
    'containsLegalThreat',
    'isAbusive',
    'orderReference',
    'summary',
    'missingInformation',
    'draftReply',
  ],
  additionalProperties: false,
};

/** Etat d'avancement, formule pour le modele. */
const FULFILLMENT_FR = {
  pending: 'payee, pas encore remise au transporteur',
  shipped: 'remise au transporteur, en cours d\'acheminement',
  delivered: 'annoncee livree par le transporteur',
  cancelled: 'annulee',
};

/** Catalogue des intentions injecte dans le prompt systeme. */
function intentCatalogue() {
  return INTENT_KEYS.map((key) => `- ${key} : ${INTENTS[key].label}`).join('\n');
}

/**
 * Prompt systeme. Il est stable d'un appel a l'autre (le contexte variable part
 * dans le message utilisateur) pour que le cache de prompt fonctionne.
 * @param {object} config
 */
export function systemPrompt(config = {}) {
  return `Tu assistes le service apres-vente d'une boutique de vente en direct sur Whatnot.
Ton role : classer le dernier message du client et preparer un brouillon de reponse.

Boutique : ${config.shopName || 'non precisee'}
Politique retour : ${config.returnPolicy || 'non precisee'}
Delai d'expedition annonce : ${config.shippingSla || 'non precise'}

Intentions disponibles :
${intentCatalogue()}

Regles de classement :
- Classe le DERNIER message du client, en te servant de l'historique comme contexte.
- Si plusieurs demandes coexistent, retiens la plus engageante financierement et mets isMultiIntent a true.
- Une question sur « ou est mon colis » est order_status ; « quand part mon colis » est shipping_delay.
- Un colis annonce livre mais absent est item_not_received, pas order_status.
- Un colis recu dans lequel il MANQUE un ou plusieurs produits est missing_item ; item_not_received est reserve au colis entier jamais recu.
- Un produit recu a la place d'un autre est not_as_described.
- Toute demande d'argent, meme polie, met containsMoneyRequest a true.
- confidence reflete ton incertitude reelle : sous 0.85, la demande partira en relecture humaine, ce qui est le comportement souhaite en cas de doute.

Regles pour draftReply :
- Ecris dans la langue du client, sur le ton d'un vendeur professionnel et direct.
- N'invente jamais un numero de suivi, une date, un montant ou une decision de remboursement. Si l'information manque, ecris la reponse sans elle et signale-la dans missingInformation.
- Ne promets rien qui engage la boutique au-dela de la politique indiquee ci-dessus.
- Pas de formule d'excuse a repetition, pas de paragraphe de remplissage.`;
}

/**
 * Message utilisateur : le fil de conversation et le contexte commande connu.
 * @param {{thread: object, order: object}} params
 */
export function userMessage({ thread, order = {} }) {
  const { messages } = redactThread(thread.messages || []);
  const transcript = messages
    .map((m) => `[${m.author === 'customer' ? 'CLIENT' : 'BOUTIQUE'}] ${m.text}`)
    .join('\n');

  const orderLines = Object.entries({
    reference: order.reference,
    avancement: FULFILLMENT_FR[order.fulfillment],
    statut: order.status,
    montant: order.totalAmount,
    livraison: order.deliveryMode,
    transporteur: order.carrier,
    suivi: order.trackingNumber,
    'expedie le': order.shippedAt,
    'a expedier avant': order.shipByDate,
    articles: Array.isArray(order.items) ? order.items.join(', ') : order.items,
  })
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `${k} : ${v}`);

  return `Conversation (du plus ancien au plus recent) :
${transcript || '(aucun message lisible)'}

Contexte commande connu :
${orderLines.length ? orderLines.join('\n') : '(aucune commande rattachee)'}${
    order.verified === false
      ? '\n(Commande retrouvee grace au numero cite par le client ; son appartenance a ce client n\'est pas confirmee.)'
      : ''
  }

Classe le dernier message du client.`;
}

/**
 * Corps de la requete Messages API.
 * Modele par defaut : claude-opus-5. La reflexion adaptative est active par
 * defaut sur ce modele ; on laisse un effort `low` car le triage est une tache
 * courte et repetitive, et on garde `max_tokens` large parce que le budget
 * couvre reflexion + reponse.
 * @param {{thread: object, order: object, config: object}} params
 */
export function buildRequest({ thread, order, config }) {
  return {
    model: config.model || 'claude-opus-5',
    max_tokens: 4096,
    output_config: {
      effort: config.effort || 'low',
      format: { type: 'json_schema', schema: OUTPUT_SCHEMA },
    },
    system: [
      {
        type: 'text',
        text: systemPrompt(config),
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [{ role: 'user', content: userMessage({ thread, order }) }],
  };
}

/**
 * Normalise la sortie du modele : borne les valeurs et garantit les types
 * attendus par les garde-fous, meme si un champ arrive hors plage.
 * @param {object} raw
 */
export function normalize(raw) {
  const clamp = (n, min, max, fallback) => {
    const v = Number(n);
    if (!Number.isFinite(v)) return fallback;
    return Math.min(max, Math.max(min, v));
  };
  return {
    intent: INTENT_KEYS.includes(raw?.intent) ? raw.intent : 'other',
    confidence: clamp(raw?.confidence, 0, 1, 0),
    language: (raw?.language || 'fr').slice(0, 5).toLowerCase(),
    sentiment: clamp(raw?.sentiment, -2, 2, 0),
    urgency: clamp(raw?.urgency, 0, 3, 1),
    isMultiIntent: Boolean(raw?.isMultiIntent),
    containsMoneyRequest: Boolean(raw?.containsMoneyRequest),
    containsLegalThreat: Boolean(raw?.containsLegalThreat),
    isAbusive: Boolean(raw?.isAbusive),
    orderReference: String(raw?.orderReference ?? '').trim(),
    summary: String(raw?.summary ?? '').trim(),
    missingInformation: Array.isArray(raw?.missingInformation)
      ? raw.missingInformation.map(String)
      : [],
    draftReply: String(raw?.draftReply ?? '').trim(),
  };
}
