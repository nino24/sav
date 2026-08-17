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
export async function classify({ thread, order, config }) {
  const request = buildRequest({ thread, order, config });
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
