/**
 * Configuration du relais.
 *
 * Trois couches, la derniere gagne :
 *   1. valeurs par defaut ci-dessous
 *   2. variables d'environnement (.env charge par index.js)
 *   3. data/config.json, modifiable a chaud depuis le panneau (coupe-circuit,
 *      seuils, date du prochain live)
 *
 * Les defauts sont volontairement prudents : envoi automatique actif mais
 * limite a un petit nombre d'intentions, seuil de confiance haut, quota horaire
 * bas. On desserre apres avoir lu quelques centaines de lignes d'audit.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { AUTO_SENDABLE } from '../core/intents.js';

const DATA_DIR = process.env.SAV_DATA_DIR || path.join(process.cwd(), 'data');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

export const DEFAULTS = {
  // --- identite boutique, injectee dans les reponses et le prompt
  sellerName: 'Le service client',
  shopName: '',
  returnPolicy: '',
  shippingSla: '',
  nextShowLabel: '',

  // --- modele
  model: 'claude-opus-5',
  effort: 'low',

  // --- envoi automatique
  autoSendEnabled: true,
  killSwitch: false,
  // Par defaut on n'auto-envoie que les cas ou une erreur coute un message :
  // pas de changement d'adresse, pas de reponse sur les giveaways.
  autoSendIntents: [
    'order_status',
    'shipping_delay',
    'combined_shipping',
    'invoice_request',
    'greeting_thanks',
  ],
  minConfidence: 0.85,
  minSentiment: -1, // <= -1 (client mecontent) => relecture humaine
  escalateUrgency: 3,
  supportedLanguages: ['fr', 'en'],
  maxAutoSendsPerHour: 20,
  maxAutoRepliesPerThread: 1,
  maxUnansweredBeforeHuman: 2,
  maxAutoOrderValue: 150,
  maxMessageLength: 700,
  // Delai avant envoi effectif, pendant lequel le salarie peut annuler depuis
  // le panneau. Mettre 0 pour un envoi immediat (mode non surveille).
  autoSendDelayMs: 15000,
  businessHours: null, // ex : { startHour: 9, endHour: 20, timeZone: 'Europe/Paris' }

  // --- API Whatnot (le jeton, lui, se lit dans WHATNOT_API_TOKEN et n'est
  //     jamais ecrit dans data/config.json)
  timeZone: 'Europe/Paris',
  whatnotSyncMinutes: 5, // cadence de synchronisation du catalogue
  whatnotSyncWindow: 500, // commandes / colis recents relus a chaque cycle
  whatnotRequestBudget: 240, // requetes max par cycle (2 min au quota de 2/s)

  // --- relais
  port: 8787,
  // Jeton partage entre l'extension et le relais. Genere au premier demarrage
  // s'il n'est pas fourni.
  token: '',
};

const NUMBER_KEYS = new Set([
  'minConfidence',
  'minSentiment',
  'escalateUrgency',
  'maxAutoSendsPerHour',
  'maxAutoRepliesPerThread',
  'maxUnansweredBeforeHuman',
  'maxAutoOrderValue',
  'maxMessageLength',
  'autoSendDelayMs',
  'port',
  'whatnotSyncMinutes',
  'whatnotSyncWindow',
  'whatnotRequestBudget',
]);

const BOOLEAN_KEYS = new Set(['autoSendEnabled', 'killSwitch']);

/** Cles modifiables a chaud depuis le panneau / l'API. */
export const MUTABLE_KEYS = [
  'killSwitch',
  'autoSendEnabled',
  'autoSendIntents',
  'minConfidence',
  'minSentiment',
  'maxAutoSendsPerHour',
  'maxAutoRepliesPerThread',
  'maxAutoOrderValue',
  'autoSendDelayMs',
  'sellerName',
  'shopName',
  'returnPolicy',
  'shippingSla',
  'nextShowLabel',
  'businessHours',
];

function fromEnv() {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) {
    const envKey = `SAV_${key.replace(/([A-Z])/g, '_$1').toUpperCase()}`;
    const raw = process.env[envKey];
    if (raw === undefined || raw === '') continue;
    if (BOOLEAN_KEYS.has(key)) out[key] = raw === '1' || raw.toLowerCase() === 'true';
    else if (NUMBER_KEYS.has(key)) out[key] = Number(raw);
    else if (Array.isArray(DEFAULTS[key])) out[key] = raw.split(',').map((s) => s.trim()).filter(Boolean);
    else out[key] = raw;
  }
  return out;
}

let cache = null;

/** Charge la configuration effective (avec cache memoire). */
export async function load() {
  if (cache) return cache;
  let persisted = {};
  try {
    persisted = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  } catch {
    // Premier demarrage : pas de fichier, ce n'est pas une erreur.
  }
  cache = validate({ ...DEFAULTS, ...fromEnv(), ...persisted });
  if (!cache.token) {
    cache.token = randomToken();
    await persist({ token: cache.token });
  }
  return cache;
}

/** Applique et persiste un sous-ensemble de cles mutables. */
export async function update(patch) {
  const config = await load();
  const filtered = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!MUTABLE_KEYS.includes(key)) continue;
    filtered[key] = NUMBER_KEYS.has(key) ? Number(value) : value;
  }
  cache = validate({ ...config, ...filtered });
  await persist(filtered);
  return cache;
}

async function persist(patch) {
  await mkdir(DATA_DIR, { recursive: true });
  let current = {};
  try {
    current = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  } catch {
    /* fichier absent */
  }
  await writeFile(CONFIG_PATH, JSON.stringify({ ...current, ...patch }, null, 2));
}

/** Rejette les valeurs incoherentes plutot que de les laisser desserrer un garde-fou. */
export function validate(config) {
  const c = { ...config };
  c.minConfidence = clamp(c.minConfidence, 0, 1, DEFAULTS.minConfidence);
  c.minSentiment = clamp(c.minSentiment, -2, 2, DEFAULTS.minSentiment);
  c.escalateUrgency = clamp(c.escalateUrgency, 1, 3, DEFAULTS.escalateUrgency);
  c.maxAutoSendsPerHour = clamp(c.maxAutoSendsPerHour, 0, 1000, DEFAULTS.maxAutoSendsPerHour);
  c.maxAutoRepliesPerThread = clamp(c.maxAutoRepliesPerThread, 0, 10, DEFAULTS.maxAutoRepliesPerThread);
  c.maxUnansweredBeforeHuman = clamp(c.maxUnansweredBeforeHuman, 1, 20, DEFAULTS.maxUnansweredBeforeHuman);
  c.maxAutoOrderValue = clamp(c.maxAutoOrderValue, 0, 100000, DEFAULTS.maxAutoOrderValue);
  c.maxMessageLength = clamp(c.maxMessageLength, 100, 10000, DEFAULTS.maxMessageLength);
  c.autoSendDelayMs = clamp(c.autoSendDelayMs, 0, 600000, DEFAULTS.autoSendDelayMs);
  c.port = clamp(c.port, 1, 65535, DEFAULTS.port);
  c.whatnotSyncMinutes = clamp(c.whatnotSyncMinutes, 1, 1440, DEFAULTS.whatnotSyncMinutes);
  c.whatnotSyncWindow = clamp(c.whatnotSyncWindow, 50, 5000, DEFAULTS.whatnotSyncWindow);
  c.whatnotRequestBudget = clamp(c.whatnotRequestBudget, 4, 2000, DEFAULTS.whatnotRequestBudget);
  c.timeZone = c.timeZone || DEFAULTS.timeZone;

  // On ne peut pas mettre dans la liste blanche une intention qui n'est pas
  // marquee AUTO dans la taxonomie : la taxonomie a le dernier mot.
  c.autoSendIntents = (Array.isArray(c.autoSendIntents) ? c.autoSendIntents : [])
    .filter((i) => AUTO_SENDABLE.includes(i));

  c.supportedLanguages = (Array.isArray(c.supportedLanguages) ? c.supportedLanguages : ['fr'])
    .map((l) => String(l).toLowerCase().slice(0, 5));

  if (c.businessHours) {
    const { startHour, endHour, timeZone } = c.businessHours;
    c.businessHours = {
      startHour: clamp(startHour, 0, 23, 9),
      endHour: clamp(endHour, 1, 24, 20),
      timeZone: timeZone || 'Europe/Paris',
    };
  }
  return c;
}

function clamp(value, min, max, fallback) {
  const v = Number(value);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, v));
}

function randomToken() {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Reglages de connexion a l'API Whatnot, lus dans l'environnement uniquement.
 *
 * La cle (droits de LECTURE seulement, creee dans le tableau de bord
 * developpeur Whatnot) se passe par la variable d'environnement
 * WHATNOT_API_KEY, definie dans le shell ou le gestionnaire de services qui
 * lance le relais — jamais dans un fichier du projet, .env compris.
 */
export function whatnotEnv(env = process.env) {
  let paths = {};
  if (env.WHATNOT_API_PATHS) {
    try {
      paths = JSON.parse(env.WHATNOT_API_PATHS);
    } catch {
      console.warn('[sav] WHATNOT_API_PATHS illisible (JSON attendu) : chemins par defaut conserves.');
    }
  }
  return {
    token: env.WHATNOT_API_KEY || env.WHATNOT_API_TOKEN || '',
    baseUrl: env.WHATNOT_API_BASE_URL || undefined,
    authHeader: env.WHATNOT_API_AUTH_HEADER || undefined,
    // Chaine vide = jeton envoye nu, sans prefixe « Bearer ».
    authScheme: env.WHATNOT_API_AUTH_SCHEME ?? undefined,
    // Une requete par seconde par defaut : Whatnot en annonce deux, et un
    // autre logiciel du meme compte peut puiser dans le meme quota.
    perSecond: clamp(env.WHATNOT_API_PER_SECOND || NaN, 0.2, 10, 1),
    paths,
  };
}

export { DATA_DIR, CONFIG_PATH };
