/**
 * Appel du classifieur via l'API Claude.
 *
 * Deux choix a noter :
 *  - `output_config.format` avec un schema JSON : la reponse est garantie
 *    structuree, on n'ecrit donc aucun parsing defensif ni retry sur JSON casse.
 *  - `fallbacks: "default"` : si un classificateur de securite decline la
 *    requete (HTTP 200 avec stop_reason "refusal"), l'API rejoue l'appel sur un
 *    modele de repli au lieu de nous rendre un refus. On verifie quand meme
 *    `stop_reason` avant de lire le contenu.
 */

import Anthropic from '@anthropic-ai/sdk';
import { buildRequest, normalize } from '../core/classifier.js';
import { INTENTS, INTENT_KEYS } from '../core/intents.js';
import { VARIABLES } from '../core/replies.js';

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

let client = null;
let fallbacksSupported = true;

function getClient() {
  if (!client) {
    // La cle est resolue par le SDK : ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,
    // ou un profil `ant auth login`.
    client = new Anthropic();
  }
  return client;
}

export class RefusalError extends Error {
  constructor(details) {
    super(`Requete declinee par le modele (${details?.category ?? 'categorie inconnue'})`);
    this.name = 'RefusalError';
    this.details = details;
  }
}

/**
 * Classe un fil de conversation.
 * @param {{thread: object, order: object, config: object}} params
 * @returns {Promise<{classification: object, usage: object, model: string}>}
 */
export async function classify({ thread, order, config, playbook = null }) {
  const request = buildRequest({ thread, order, config, playbook });
  const response = await send(request);

  if (response.stop_reason === 'refusal') {
    throw new RefusalError(response.stop_details);
  }

  const textBlock = response.content.find((b) => b.type === 'text');
  if (!textBlock) {
    throw new Error(`Reponse sans bloc texte (stop_reason: ${response.stop_reason})`);
  }

  let parsed;
  try {
    parsed = JSON.parse(textBlock.text);
  } catch (err) {
    throw new Error(`Sortie structuree illisible : ${err.message}`);
  }

  return {
    classification: normalize(parsed),
    usage: {
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
      cacheReadTokens: response.usage?.cache_read_input_tokens ?? 0,
      cacheWriteTokens: response.usage?.cache_creation_input_tokens ?? 0,
    },
    model: response.model,
  };
}

/**
 * Envoie la requete, avec repli automatique si le parametre `fallbacks` n'est
 * pas accepte par la version d'API disponible (on ne veut pas qu'une option de
 * robustesse fasse tomber tout le triage).
 */
async function send(request) {
  const anthropic = getClient();
  if (fallbacksSupported) {
    try {
      return await anthropic.beta.messages.create({
        ...request,
        betas: [FALLBACK_BETA],
        fallbacks: 'default',
      });
    } catch (err) {
      if (!isUnsupportedFallback(err)) throw err;
      fallbacksSupported = false;
      console.warn(
        '[sav] Le parametre `fallbacks` a ete refuse par l\'API ; poursuite sans repli automatique.',
      );
    }
  }
  return anthropic.messages.create(request);
}

function isUnsupportedFallback(err) {
  if (err?.status !== 400) return false;
  const message = String(err?.message || '').toLowerCase();
  return message.includes('fallback') || message.includes('beta');
}

// ====================================================================
// Analyse de l'historique
// ====================================================================


/** Envoie une requete a sortie structuree et rend l'objet JSON obtenu. */
async function structured(request) {
  const response = await send(request);
  if (response.stop_reason === 'refusal') throw new RefusalError(response.stop_details);
  if (response.stop_reason === 'max_tokens') {
    throw new Error('Reponse du modele tronquee (max_tokens) : lot trop volumineux');
  }
  const block = response.content.find((b) => b.type === 'text');
  if (!block) throw new Error(`Reponse sans bloc texte (stop_reason: ${response.stop_reason})`);
  return JSON.parse(block.text);
}

const HISTORY_CLASSIFY_SCHEMA = {
  type: 'object',
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer', description: 'Numero du message dans la liste fournie.' },
          intent: { type: 'string', enum: INTENT_KEYS },
          suggestedType: {
            type: 'string',
            description:
              "Si intent vaut « other » : libelle court et general du type de demande (3 a 5 mots, en francais), identique pour des demandes de meme nature. Chaine vide sinon.",
          },
        },
        required: ['index', 'intent', 'suggestedType'],
        additionalProperties: false,
      },
    },
  },
  required: ['results'],
  additionalProperties: false,
};

/**
 * Classe un lot de demandes clients tirees de l'historique.
 * @param {string[]} texts
 * @param {object} config
 * @returns {Promise<{intent: string, suggestedType: string}[]>} dans l'ordre des textes
 */
export async function classifyHistory(texts, config = {}) {
  const catalogue = INTENT_KEYS.map((key) => `- ${key} : ${INTENTS[key].label}`).join('\n');
  const parsed = await structured({
    model: config.model || 'claude-opus-5',
    max_tokens: 8000,
    output_config: {
      effort: config.effort || 'low',
      format: { type: 'json_schema', schema: HISTORY_CLASSIFY_SCHEMA },
    },
    system: [
      {
        type: 'text',
        text: `Tu analyses l'historique du service apres-vente d'une boutique de vente en direct sur Whatnot, pour en etablir la typologie.

On te donne une liste numerotee de demandes de clients. Pour chacune, choisis le type qui lui correspond :
${catalogue}

Regles :
- Un colis recu dans lequel il manque un produit est missing_item ; item_not_received est reserve au colis entier jamais recu.
- « Ou est mon colis » est order_status ; « quand part mon colis » est shipping_delay.
- N'utilise « other » que si aucun type ne convient. Dans ce cas, donne dans suggestedType un libelle court et general, et reprends EXACTEMENT le meme libelle pour toutes les demandes de meme nature : ces libelles servent a reperer les types de demandes qui manquent a la liste.
- Les mentions entre crochets ([PRENOM], [CLIENT], [EMAIL_MASQUE]…) sont des donnees retirees : ignore-les.
- Rends un resultat par message, avec son numero.`,
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [
      {
        role: 'user',
        content: texts.map((text, index) => `### ${index}\n${text}`).join('\n\n'),
      },
    ],
  });

  const out = texts.map(() => ({ intent: 'other', suggestedType: '' }));
  for (const result of parsed.results || []) {
    if (Number.isInteger(result.index) && result.index >= 0 && result.index < out.length) {
      out[result.index] = { intent: result.intent, suggestedType: result.suggestedType || '' };
    }
  }
  return out;
}

const TEMPLATIZE_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'Titre court de la reponse, pour la liste du panneau.' },
    body: { type: 'string', description: 'Texte de la reponse, avec ses emplacements.' },
  },
  required: ['title', 'body'],
  additionalProperties: false,
};

/**
 * Transforme une reponse que la boutique envoie de facon recurrente en reponse
 * enregistree : memes mots, parties variables remplacees par des emplacements.
 * @param {{examples: string[], intent: string|null}} input
 * @param {object} config
 * @returns {Promise<{title: string, body: string}>}
 */
export async function templatizeReply({ examples, intent }, config = {}) {
  const variables = Object.entries(VARIABLES)
    .map(([name, label]) => `- {{${name}}} : ${label}`)
    .join('\n');
  return structured({
    model: config.model || 'claude-opus-5',
    max_tokens: 4000,
    output_config: {
      effort: config.effort || 'low',
      format: { type: 'json_schema', schema: TEMPLATIZE_SCHEMA },
    },
    system: [
      {
        type: 'text',
        text: `Une boutique de vente en direct sur Whatnot envoie regulierement le meme message a ses clients, a quelques mots pres. On te donne plusieurs envois reels de ce message. Fais-en UNE reponse enregistree reutilisable.

Le texte doit rester celui de la boutique : sa formulation, son ton, sa longueur, sa mise en forme. Tu ne reecris pas, tu ne corriges pas le style, tu n'ajoutes ni excuse ni phrase. Tu remplaces seulement ce qui change d'un envoi a l'autre par un emplacement.

Emplacements disponibles (n'en utilise aucun autre) :
${variables}

Correspondances :
- La ligne de salutation (« Bonjour [PRENOM], », « Bonjour, ») devient {{greeting}} seul sur sa ligne.
- La signature finale (nom de la boutique ou du vendeur) devient {{sellerName}}.
- Un numero de suivi devient {{trackingNumber}}, un lien de suivi {{trackingUrl}}, un nom de transporteur {{carrier}}, une date limite d'expedition {{shipByDate}}, un numero de commande {{orderRef}}.
- Les mentions entre crochets ([CLIENT], [EMAIL_MASQUE]…) sont des donnees retirees : ne les recopie pas.
- Une phrase presente dans certains envois seulement, et qui depend d'une donnee, peut etre entouree de {{#if nomDeVariable}}…{{/if}}. Les blocs ne s'imbriquent pas. Dans le doute, garde la version la plus frequente sans bloc.
- Ce qui est identique dans tous les envois reste tel quel, mot pour mot.

Le titre decrit l'usage du message en quelques mots, comme un salarie le chercherait dans une liste.`,
        cache_control: { type: 'ephemeral' },
      },
    ],
    messages: [
      {
        role: 'user',
        content:
          (intent ? `Ce message repond le plus souvent a une demande de type : ${INTENTS[intent]?.label || intent}.\n\n` : '') +
          examples.map((text, index) => `### Envoi ${index + 1}\n${text}`).join('\n\n'),
      },
    ],
  });
}

/** Les deux appels dont l'analyse de l'historique a besoin, lies a une configuration. */
export function historyLlm(config = {}) {
  return {
    classify: (texts) => classifyHistory(texts, config),
    templatize: (input) => templatizeReply(input, config),
  };
}
