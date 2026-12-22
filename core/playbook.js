/**
 * Consignes de la boutique : ses messages types, ses regles, ses dossiers a
 * reprendre.
 *
 * La boutique fournit un fichier (« sav-messages.json ») : une liste de
 * messages, chacun avec un identifiant, la situation ou il sert (`quand`), ce
 * qu'il faut avoir verifie (`condition`), un mode (`auto`, `brouillon`,
 * `humain`) et un texte a variables entre accolades simples : {salut},
 * {transporteur}, {date_limite_whatnot}…
 *
 * Ce module, pur, sait :
 *  - valider un tel fichier ;
 *  - ecarter ce qui n'appelle pas de reponse (partage d'un live, message vide) ;
 *  - choisir un message pour une conversation, par mots-cles et d'apres l'etat
 *    reel de la commande — avec ou sans modele ;
 *  - remplir les variables, et dire lesquelles manquent ;
 *  - relire un texte avant envoi (formules interdites, fautes frequentes).
 *
 * Rien ne part seul : un message `auto` reste un brouillon tant que la boutique
 * n'a pas ouvert l'envoi automatique.
 */

import { firstName } from './templates.js';
import { redact } from './redact.js';

export const MODES = ['auto', 'brouillon', 'humain'];
const DAY = 86400000;

/** Variables connues, avec leur libelle pour les salaries. */
export const VARIABLE_LABELS = {
  salut: 'salutation',
  prenom: 'prénom',
  date_live: 'date du live',
  transporteur: 'transporteur',
  etat_suivi: 'état du suivi',
  date_livraison: 'date de livraison annoncée',
  date_limite: 'date limite',
  date_limite_whatnot: 'date limite Whatnot',
  numero_commande: 'numéro de commande',
  numero_article: "numéro de l'article",
  produit: 'produit',
  montant: 'montant',
  montant_port: 'frais de port payés',
  mode_livraison: 'mode de livraison',
  resultat_verification: 'résultat de la vérification',
  date_retour: 'date de réponse promise',
  date_facture: "date d'envoi de la facture",
  codes: 'codes',
  reponse_stock: 'réponse sur le stock',
  test_simple: 'test à essayer',
};
/** Variables dont l'absence ne bloque rien : le texte se lit sans elles. */
const OPTIONAL = new Set(['salut', 'prenom']);

const VARIABLE = /\{([a-z_]+)\}/g;

export function fold(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’`´]/g, "'");
}

const str = (value, max) => String(value ?? '').replace(/\r/g, '').trim().slice(0, max);
const scrubbed = (value, max) => redact(str(value, max)).text;

// ---------------------------------------------------------------- fichier

/**
 * Verifie et normalise un fichier de consignes.
 * @param {unknown} raw contenu du fichier, deja decode
 * @returns {{playbook: object|null, problems: string[]}} `playbook` nul si le
 *   fichier est inutilisable ; `problems` liste ce qui a ete ecarte
 */
export function normalizePlaybook(raw) {
  const problems = [];
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.messages)) {
    return { playbook: null, problems: ['Fichier non reconnu : la liste « messages » est absente.'] };
  }

  const seen = new Set();
  const messages = [];
  for (const entry of raw.messages.slice(0, 400)) {
    const id = str(entry?.id, 60);
    const texte = str(entry?.texte, 3000);
    if (!/^[a-z0-9_]+$/.test(id)) {
      problems.push(`Message ignoré, identifiant invalide : « ${id || '(vide)'} »`);
      continue;
    }
    if (seen.has(id)) {
      problems.push(`Message en double, seul le premier est gardé : ${id}`);
      continue;
    }
    if (!texte) {
      problems.push(`Message ignoré, texte vide : ${id}`);
      continue;
    }
    for (const [, key] of texte.matchAll(VARIABLE)) {
      if (!(key in VARIABLE_LABELS)) problems.push(`${id} : variable inconnue {${key}}, à compléter à la main à chaque fois`);
    }
    seen.add(id);
    messages.push({
      id,
      categorie: str(entry.categorie, 60) || 'Autre',
      quand: str(entry.quand, 200),
      condition: str(entry.condition, 300),
      mode: MODES.includes(entry.mode) ? entry.mode : 'brouillon',
      texte,
    });
  }
  if (messages.length === 0) {
    return { playbook: null, problems: [...problems, 'Aucun message utilisable dans le fichier.'] };
  }

  // Dossiers a reprendre : designes par la reference courte des exports.
  const cases = [];
  for (const entry of Array.isArray(raw.clients_a_reprendre) ? raw.clients_a_reprendre.slice(0, 1000) : []) {
    const conversation = str(entry?.conversation, 16).toLowerCase();
    if (!/^[0-9a-f]{8}$/.test(conversation)) {
      problems.push(`Dossier à reprendre ignoré, référence invalide : « ${conversation || '(vide)'} »`);
      continue;
    }
    const priorite = Number(entry.priorite);
    cases.push({
      conversation,
      priorite: priorite >= 1 && priorite <= 3 ? Math.round(priorite) : 3,
      dernier_message: str(entry.dernier_message, 20),
      sujet: scrubbed(entry.sujet, 200),
      raison: scrubbed(entry.raison, 400),
      verification: scrubbed(entry.verification, 300),
      reponse: scrubbed(entry.reponse, 3000),
    });
  }

  // Colis bloques : toute liste dont le nom commence par « colis_bloques ».
  const blocked = [];
  for (const [key, list] of Object.entries(raw)) {
    if (!/^colis_bloques/.test(key) || !Array.isArray(list)) continue;
    for (const entry of list.slice(0, 1000)) {
      const conversation = str(entry?.conversation, 16).toLowerCase();
      if (!/^[0-9a-f]{8}$/.test(conversation)) continue;
      blocked.push({
        conversation,
        commande: scrubbed(entry.commande, 60),
        date_limite_whatnot: str(entry.date_limite_whatnot, 40),
        situation: scrubbed(entry.situation, 200),
      });
    }
  }

  return {
    playbook: {
      version: str(raw.version, 40),
      langue: str(raw.langue, 5) || 'fr',
      adresse: raw.adresse === 'vouvoiement' ? 'vouvoiement' : 'tutoiement',
      // Seule la valeur « auto » ouvrirait l'envoi automatique ; tout le reste
      // vaut « brouillon ».
      mode_global: raw.mode_global === 'auto' ? 'auto' : 'brouillon',
      defauts_connus: (Array.isArray(raw.defauts_connus) ? raw.defauts_connus : [])
        .map((d) => str(d, 60))
        .filter(Boolean)
        .slice(0, 200),
      messages,
      clients_a_reprendre: cases,
      colis_bloques: blocked,
    },
    problems: [...new Set(problems)].slice(0, 40),
  };
}

export function messageTitle(message) {
  return message.quand ? `${message.categorie} · ${message.quand}` : `${message.categorie} · ${message.id}`;
}

// ------------------------------------------------------------- variables

/**
 * Remplit un texte. Une variable sans valeur devient « [libelle ?] » : le
 * panneau refuse l'envoi tant qu'il en reste.
 * @returns {{text: string, missing: string[]}} `missing` : libelles a completer
 */
export function fillText(texte, values = {}) {
  const missing = [];
  let text = String(texte ?? '').replace(VARIABLE, (_, key) => {
    const value = values[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim();
    if (OPTIONAL.has(key)) return '';
    const label = VARIABLE_LABELS[key] || key;
    missing.push(label);
    return `[${label} ?]`;
  });
  // Mentions a completer ecrites a la main dans le fichier : [JOUR], [DATE].
  text = text.replace(/\[([A-ZÀ-Ü]{3,14})\]/g, (_, word) => {
    missing.push(word.toLowerCase());
    return `[${word.toLowerCase()} ?]`;
  });
  text = text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ ([,.])(?=\s|$)/g, '$1')
    .replace(/\bHola :/g, 'Hola:')
    .replace(/(^|\n) +/g, '$1')
    .trim();
  return { text, missing: [...new Set(missing)] };
}

function dayLabel(ms, timeZone) {
  return new Intl.DateTimeFormat('fr-FR', { timeZone, day: 'numeric', month: 'long' }).format(new Date(ms));
}

/**
 * Date limite pour demander de l'aide a Whatnot : la plus proche de
 * « achat + 30 jours » et « livraison + 14 jours ».
 * @returns {{ms: number, basis: 'achat'|'livraison'}|null}
 */
export function whatnotDeadline(order = {}) {
  const bought = Date.parse(order.createdAt);
  const delivered = Date.parse(order.deliveredAt);
  const options = [];
  if (Number.isFinite(bought)) options.push({ ms: bought + 30 * DAY, basis: 'achat' });
  if (Number.isFinite(delivered)) options.push({ ms: delivered + 14 * DAY, basis: 'livraison' });
  if (!options.length) return null;
  return options.sort((a, b) => a.ms - b.ms)[0];
}

/** Le colis a-t-il quitte la boutique ? Une etiquette creee n'est pas un depart. */
export function hasDeparted(order = {}) {
  if (typeof order.departed === 'boolean') return order.departed;
  const status = String(order.shipmentStatus || '');
  if (/label|created|pending|ready|pre_transit/i.test(status)) return false;
  if (/transit|deliver|out_for|available|pick|return/i.test(status)) return true;
  return false;
}

function trackingState(order = {}) {
  if (!order.reference || order.multipleShipments) return '';
  const status = String(order.shipmentStatus || '');
  const carrier = order.carrier || 'le transporteur';
  if (/return/i.test(status)) return "le colis est en retour vers l'expéditeur";
  if (/deliver/i.test(status)) return `annoncé livré par ${carrier}`;
  if (/available|pick_?up_ready|ready_for/i.test(status)) return 'disponible à ton point de retrait';
  if (/out_for/i.test(status)) return `en cours de livraison par ${carrier}`;
  if (/transit/i.test(status)) return `pris en charge par ${carrier}, en cours d'acheminement`;
  if (/label|created/i.test(status)) return `étiquette créée, pas encore scanné par ${carrier}`;
  return '';
}

/**
 * Valeurs des variables pour une conversation.
 * @param {{thread?: object, order?: object, nowMs: number, timeZone?: string, text?: string}} params
 *   `text` : messages du client en attente (pour y lire un numero d'article)
 */
export function playbookValues({ thread = {}, order = {}, nowMs, timeZone = 'Europe/Paris', text = '' }) {
  const prenom = firstName(thread.customerName);
  const hour = Number(
    new Intl.DateTimeFormat('fr-FR', { timeZone, hour: 'numeric', hourCycle: 'h23' }).format(new Date(nowMs)).replace(/\D/g, ''),
  );
  const hello = hour >= 18 || hour < 4 ? 'Bonsoir' : 'Bonjour';
  const bought = Date.parse(order.createdAt);
  const deadline = whatnotDeadline(order);
  const articles = [...new Set([...String(text).matchAll(/#\s?(\d{1,5})\b/g)].map((m) => m[1]))];
  const titles = Array.isArray(order.itemTitles) ? order.itemTitles : [];
  return {
    salut: prenom ? `${hello} ${prenom} !` : `${hello} !`,
    prenom,
    date_live: Number.isFinite(bought) ? dayLabel(bought, timeZone) : '',
    transporteur: order.multipleShipments ? '' : order.carrier || '',
    etat_suivi: trackingState(order),
    date_livraison: order.estimatedDelivery || '',
    date_limite: Number.isFinite(bought) ? dayLabel(bought + 10 * DAY, timeZone) : '',
    date_limite_whatnot: deadline ? dayLabel(deadline.ms, timeZone) : '',
    numero_commande: order.reference || '',
    numero_article: articles.length === 1 ? `#${articles[0]}` : '',
    produit: titles.length === 1 ? titles[0] : '',
    montant:
      order.totalAmount !== undefined && order.totalAmount !== null && order.totalAmount !== ''
        ? `${Number(order.totalAmount).toFixed(2).replace('.', ',')} €`
        : '',
    montant_port: '',
    mode_livraison: order.deliveryMode || '',
    resultat_verification: '',
    date_retour: '',
    date_facture: '',
    codes: '',
    reponse_stock: '',
    test_simple: '',
  };
}

// ------------------------------------------------------------------ bruit

const PHOTO = /^\[photo\]\s*/i;

/**
 * Carte de partage d'un live (vendeur, date et heure, categorie, « • ») ou lien
 * vers un live : ce n'est pas une demande.
 */
export function isLiveShare(text) {
  const raw = String(text ?? '').replace(PHOTO, '').trim();
  if (!raw || raw.length > 260 || raw.includes('?')) return false;
  if (/whatnot\.com\/(?:[a-z-]+\/)?(live|s)\//i.test(raw) && raw.split(/\s+/).length <= 6) return true;
  if (!raw.includes('•')) return false;
  const flat = fold(raw);
  return (
    /\b\d{1,2}\s?[:h]\s?\d{2}\b/.test(flat) ||
    /\b(live|en direct|aujourd'hui|demain|lun|mar|mer|jeu|ven|sam|dim|janv|fevr|mars|avr|mai|juin|juil|aout|sept|oct|nov|dec)\b\.?/.test(flat)
  );
}

/** Message qui ne compte ni comme une demande ni comme une reponse. */
export function isNoise(message) {
  const text = String(message?.text ?? '').trim();
  return !text || isLiveShare(text);
}

const CLOSING_WORDS = new Set(
  (
    'merci mercii mercie mrc thanks thx beaucoup bcp bien tres trop super top parfait nickel genial cool impeccable ok okay oki ' +
    'dac daccord accord d entendu note compris recu vu ca marche roule va c est bon bonne bon journee soiree ' +
    'week end weekend fin semaine a bientot plus tard vous toi te je j ai ' +
    'aussi egalement pareillement de meme pour votre ta ton reponse retour rapide rapidite info infos information ' +
    'gentil gentille sympa adorable au revoir bye cordialement oui d\'accord tout et la le les l equipe a en live ' +
    'bisous bises courage continuation top' 
  ).split(' '),
);

/** « Ok merci », « Super, bonne journée », un emoji : rien a repondre d'utile. */
export function isClosing(text) {
  const flat = fold(text);
  if (!flat.trim() || flat.length > 120 || flat.includes('?')) return false;
  if (/\[photo\]/.test(flat)) return false;
  const words = flat.replace(/[^a-z'\s]/g, ' ').replace(/'/g, ' ').split(/\s+/).filter(Boolean);
  if (words.length === 0) return true; // emojis, ponctuation
  return words.length <= 14 && words.every((word) => CLOSING_WORDS.has(word));
}

/** « Bien reçu merci », « colis arrivé, parfait » : le client confirme, sans reserve. */
export function isReceiptThanks(text) {
  const flat = fold(text);
  if (flat.length > 200 || flat.includes('?')) return false;
  if (/\b(mais|manque|sauf|pas|aucun|probleme|souci|casse|abime|jamais|toujours rien)\b/.test(flat)) return false;
  return /\b(bien recu|bien arrive|colis recu|recu mon colis|recu ma commande|tout recu|j'ai recu|c'est arrive|commande recue|recu merci|ravie?|trop contente?|au top|rien a dire)\b/.test(flat);
}

/**
 * Messages du client restes sans reponse : tout ce qu'il a ecrit depuis le
 * dernier message de la boutique, partages de live et messages vides ecartes.
 */
export function pendingCustomerMessages(messages = []) {
  const useful = messages.filter((m) => !isNoise(m));
  const pending = [];
  for (let i = useful.length - 1; i >= 0 && useful[i].author === 'customer'; i -= 1) pending.unshift(useful[i]);
  return pending;
}

// ------------------------------------------------------------------ choix

const ANGER =
  /\b(plainte|avocat|arnaque|arnaqueur|escroc|escroquerie|voleur|vol(e|ee|es)?\b|honte|honteux|scandale|scandaleux|inadmissible|inacceptable|foutage|n'importe quoi|ras le bol|dgccrf|60 millions|tribunal|justice|proces|signaler|signalement|menace|mensonge|menteur|incompetent|nul a chier|je ne commanderai plus|plus jamais|c'est une blague)\b/;
const HEALTH = /\b(allergi|brulure|brule|blesse|blessure|hopital|medecin|urgences|irritation|intoxi)\w*/;
const IMPERSONATION = /\b(usurp\w*|faux compte|se fait passer|fake|arnaque).{0,60}\b(tiktok|insta\w*|facebook|snap\w*|compte|profil|identite)\b|\b(tiktok|insta\w*|facebook|compte).{0,60}\b(usurp\w*|faux|se fait passer|utilise (ton|votre|son) (nom|identite|photo))/;
const DEFECT =
  /\b(marche(nt)? (pas|plus)|fonctionne(nt)? (pas|plus)|ne s'allume(nt)? (pas|plus)|s'allume(nt)? (pas|plus)|allume (pas|plus)|ne charge (pas|plus)|charge (pas|plus)|hs|h\.s|defectueu\w*|en panne|defaut|ne tient pas|s'arrete|s'eteint|mort(e|es|s)?|aucun(e)? .{0,20}(marche|fonctionne))\b/;
const BREAK = /\b(casse(e|es|s)?|brise(e|es|s)?|abime(e|es|s)?|ecrase(e|es|s)?|fissure(e|es|s)?|mouille(e|es|s)?|explose(e|es|s)?|fendu(e|es|s)?|a coule|a fui|vide(e|es|s)? dans)\b/;
const MISSING =
  /\b(manque(nt)?|manquant(e|es|s)?|il n'y a(vait)? pas|pas dans (le|mon) colis|incomplet(e)?|absent(e|es|s)?|n'etai(t|ent) pas dans|pas recu (le|la|les|mon|ma|mes|l')\s?\w+ (dans|avec))\b/;
const SHIPPING =
  /\b(ou est|ou en est|ou sont|ou se trouve|quand|toujours (pas|rien)|pas (encore )?recu|rien recu|jamais recu|suivi|colis|commande|expedi\w*|envoye?e?s?|envoi|livraison|livre|recevoir|arrive\w*|parti\w*|delai|nouvelles?)\b/;
const SPANISH = /\b(hola|paquete|pedido|donde|gracias|envio|buenos|buenas|tengo|quiero|llegado|recibido|todavia|aun|cuando|por favor|esta mi)\b/g;
const ENGLISH = /\b(hello|hi|where|order|package|parcel|thanks|thank you|please|shipping|received|when)\b/g;
const ABROAD = /\b(belgique|belge|espagne|suisse|luxembourg|allemagne|italie|portugal|pays[- ]bas)\b/;

function amounts(text) {
  return [...text.matchAll(/(\d{2,5})(?:[.,]\d{1,2})?\s?(?:€|euros?|e\b)/g)].map((m) => Number(m[1]));
}

/** Le texte de ce message a-t-il deja ete envoye dans le fil ? */
export function alreadySent(message, shopTexts = []) {
  const skeleton = fold(message.texte.replace(VARIABLE, ' '))
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 4);
  if (skeleton.length < 6) return false;
  return shopTexts.some((text) => {
    const flat = ` ${fold(text).replace(/[^a-z\s]/g, ' ')} `;
    const hits = skeleton.filter((word) => flat.includes(` ${word} `)).length;
    return hits / skeleton.length >= 0.8;
  });
}

/**
 * Message d'expedition, d'apres l'etat reel du colis. Aucun message ne dit
 * « parti de chez nous » sans depart constate, ni ne cite un transporteur a la
 * place d'un autre.
 */
function shippingChoice({ order, nowMs, has, alreadyAnswered }) {
  if (!order?.reference) {
    return { id: null, human: false, reasons: ['Lire la commande et le suivi avant de répondre : aucune commande rattachée à ce client.'] };
  }
  if (order.verified === false) {
    return { id: null, human: false, reasons: ['Commande retrouvée par son numéro : confirmer qu\'elle est bien à ce client avant de parler du suivi.'] };
  }
  if (order.multipleShipments) {
    const id = has('exp_commande_partielle') ? 'exp_commande_partielle' : null;
    return { id, human: false, reasons: ['Commande répartie sur plusieurs colis : vérifier chaque suivi.'] };
  }
  const bought = Date.parse(order.createdAt);
  const age = Number.isFinite(bought) ? Math.floor((nowMs - bought) / DAY) : null;
  const status = String(order.shipmentStatus || '');
  if (order.fulfillment === 'cancelled') {
    return { id: null, human: true, reasons: ['La commande est annulée : une personne vérifie avant de répondre.'] };
  }
  if (/return/i.test(status)) return { id: has('liv_retour_expediteur') ? 'liv_retour_expediteur' : null, human: false, reasons: [] };
  if (order.fulfillment === 'delivered') {
    return {
      id: has('liv_livre_non_recu') ? 'liv_livre_non_recu' : null,
      human: false,
      reasons: ['Le suivi annonce le colis livré : lire le suivi en entier (livré au client, au relais, ou retourné).'],
    };
  }
  if (/available|ready_for/i.test(status)) return { id: has('liv_point_relais_dispo') ? 'liv_point_relais_dispo' : null, human: false, reasons: [] };
  if (alreadyAnswered) {
    return { id: has('exp_bloque') ? 'exp_bloque' : null, human: true, reasons: ['Deuxième relance sur l\'expédition : une personne reprend le dossier.'] };
  }
  if (age === null) return { id: null, human: true, reasons: ['Date de la commande inconnue : vérifier le suivi à la main.'] };
  if (age > 10) {
    return { id: has('exp_bloque') ? 'exp_bloque' : null, human: true, reasons: [`Commande passée il y a ${age} jours, toujours pas livrée.`] };
  }
  if (hasDeparted(order)) {
    const carrier = fold(order.carrier);
    if (/colissimo/.test(carrier) && has('exp_parti_colissimo')) return { id: 'exp_parti_colissimo', human: false, reasons: [] };
    if (/mondial/.test(carrier) && has('exp_parti_mondial')) return { id: 'exp_parti_mondial', human: false, reasons: [] };
    return { id: null, human: true, reasons: [`Colis parti avec ${order.carrier || 'un transporteur non reconnu'} : aucun message prévu, une personne répond.`] };
  }
  if (age < 5) return { id: has('exp_preparation') ? 'exp_preparation' : null, human: false, reasons: [] };
  return {
    id: null,
    human: true,
    reasons: [`Commande passée il y a ${age} jours sans départ constaté : vérification à l'entrepôt avant de répondre.`],
  };
}

const SHIPPING_GENERIC = new Set(['exp_preparation', 'exp_parti_colissimo', 'exp_parti_mondial', 'exp_livraison_datee', 'exp_bloque']);

/**
 * Choisit un message pour une conversation.
 *
 * @param {object} playbook
 * @param {{messages: object[], order?: object, nowMs: number, lives?: number}} context
 *   `lives` : nombre de lives distincts parmi les commandes recentes du client, si connu
 * @param {{preferred?: string, source?: string}} [options] `preferred` : message
 *   retenu par le modele ; les regles de securite s'appliquent quand meme
 * @returns {{messageId: string|null, secondary: string[], human: boolean, ignore: boolean,
 *   reasons: string[], alerts: string[], source: string, pendingText: string}}
 */
export function chooseMessage(playbook, { messages = [], order = {}, nowMs, lives = null }, { preferred = '', source = 'mots-clés' } = {}) {
  const byId = new Map(playbook.messages.map((m) => [m.id, m]));
  const has = (id) => byId.has(id);
  const out = { messageId: null, secondary: [], human: false, ignore: false, reasons: [], alerts: [], source, pendingText: '' };

  const useful = messages.filter((m) => !isNoise(m));
  const pending = pendingCustomerMessages(messages);
  if (pending.length === 0) {
    out.ignore = true;
    const shares = messages.filter((m) => m.author === 'customer' && isLiveShare(m.text)).length;
    out.reasons.push(
      shares && messages[messages.length - 1]?.author === 'customer'
        ? 'Le dernier message est un partage de live : rien à répondre.'
        : 'Aucune demande du client en attente.',
    );
    if (shares >= 3 && has('rel_partage_live') && !alreadySent(byId.get('rel_partage_live'), useful.filter((m) => m.author === 'shop').map((m) => m.text))) {
      out.messageId = 'rel_partage_live';
      out.reasons.push(`${shares} partages de live dans cette conversation.`);
    }
    return out;
  }

  const raw = pending.map((m) => m.text).join('\n');
  const t = fold(raw);
  out.pendingText = raw;
  const shopTexts = useful.filter((m) => m.author === 'shop').map((m) => m.text);
  const shopFlat = fold(shopTexts.join('\n'));
  const hasPhoto = pending.some((m) => /\[photo\]/i.test(m.text));
  const deadline = whatnotDeadline(order);
  const deadlinePassed = deadline ? deadline.ms < nowMs : false;

  if (deadline) {
    const left = Math.ceil((deadline.ms - nowMs) / DAY);
    const label = dayLabel(deadline.ms, 'Europe/Paris');
    if (deadlinePassed) out.alerts.push(`Délai Whatnot dépassé depuis le ${label} (${deadline.basis} + ${deadline.basis === 'achat' ? 30 : 14} jours).`);
    else if (left <= 5) out.alerts.push(`Délai Whatnot : le client doit faire sa demande avant le ${label}, dans ${left} jour${left > 1 ? 's' : ''}.`);
  }
  if (/\b(vouvoy\w*|vouvoie\w*|me tutoy\w*|tutoie pas|tutoyez pas)\b/.test(t)) {
    out.alerts.push('Le client demande le vouvoiement : adapter le texte avant envoi.');
  }
  if (pending.length >= 2) out.alerts.push(`${pending.length} messages du client sans réponse : répondre à toutes ses questions.`);

  // ---- sujets reperes dans le texte, du plus engageant au plus simple
  const topics = [];
  const add = (id, reason, { human = false } = {}) => {
    if (id && !has(id)) return;
    if (!topics.some((topic) => topic.id === id)) topics.push({ id, reason, human });
  };

  const spanish = (t.match(SPANISH) || []).length >= 2;
  const english = !spanish && (t.match(ENGLISH) || []).length >= 3 && !/\b(bonjour|merci|colis|commande)\b/.test(t);

  if (IMPERSONATION.test(t)) add(null, 'Usurpation d\'identité signalée : prévenir le responsable.', { human: true });
  if (HEALTH.test(t)) add(null, 'Le client évoque un problème de santé : une personne répond.', { human: true });
  const angry = ANGER.test(t) || (raw.match(/!/g) || []).length >= 4 || (/[A-ZÀ-Ü]{12,}/.test(raw.replace(/\s/g, '')) && raw.length > 30);

  // Message adresse a une personne nommee dans les consignes (« Message pour X »).
  for (const message of playbook.messages) {
    const named = /^message pour (\p{L}{3,})/iu.exec(message.quand);
    if (named && new RegExp(`\\b(pour|a|voir avec|dire a|parler a) ${fold(named[1])}\\b`).test(t)) {
      add(message.id, `Message destiné à ${named[1]}.`, { human: true });
    }
  }

  if (/\bantivol\b/.test(t)) {
    const mailGiven = /\[email|@|mail/.test(t) && /\b(mail|video)\b/.test(shopFlat);
    add(mailGiven ? 'prod_antivol_envoye' : 'prod_antivol', mailGiven ? 'Le client a donné son mail pour la vidéo antivol.' : 'Antivol resté sur un article.');
  }

  // Le transporteur renvoie vers la boutique.
  if (
    /\b(mondial|colissimo|la poste|transporteur|relais|whatnot)\b.{0,90}\b(dit|disent|repond|repondu|indique|affirme|selon|d'apres)\b.{0,90}\b(chez vous|chez l'expediteur|pas (recu|eu|en leur possession|pris en charge)|jamais (recu|eu)|n'ont (pas|rien)|toujours chez)\b/.test(t) ||
    /\b(colis|commande)\b.{0,60}\b(toujours|encore) chez (vous|l'expediteur)\b/.test(t)
  ) {
    add('exp_transporteur_dit_non_recu', 'Le transporteur dit ne pas avoir le colis.', { human: true });
  }
  if (/\b(retour(ne|nee|ner)? (a|chez|vers) l'expediteur|retour expediteur|renvoye chez vous|reparti chez vous|retourne chez vous)\b/.test(t)) {
    add('liv_retour_expediteur', 'Colis renvoyé à l\'expéditeur.');
  }

  // Gives
  if (/\b(give|giveaway|give away|gives)\b|\bgagne\b.{0,40}\b(lot|cadeau|bon|carton)\b/.test(t)) {
    const big = amounts(t).some((n) => n >= 100) || /\bgros (lot|give)\b/.test(t);
    if (/\b(avis|note|etoile)\b/.test(t)) add('give_avis_negatif', 'Avis sur un give.', { human: true });
    else if (big) add('give_gros_lot', 'Gros give : l\'envoi se décide avec l\'équipe.', { human: true });
    else if (/\b(bon d'achat|bon d achat|commande remboursee|code promo|codes?)\b/.test(t)) add('give_bon_achat', 'Give en bon d\'achat ou commande remboursée.', { human: true });
    else if (ABROAD.test(t)) add('give_etranger', 'Give gagné hors de France.', { human: true });
    else add('give_envoi_poste', 'Give non reçu avec la commande.');
  }

  // Frais de port
  if (/\b(frais de port|frais de livraison|frais d'envoi|fdp|livraison|le port)\b/.test(t)) {
    if (/\b(deux fois|2 fois|2x|en double|double|doublon)\b/.test(t)) {
      const sameLive = /\b(meme live|meme vente|meme soir|meme direct)\b/.test(t) || lives === 1;
      const twoLives = /\b(deux lives|2 lives|lives differents|autre live|deux ventes|plusieurs lives)\b/.test(t) || (lives !== null && lives >= 2);
      if (sameLive && !twoLives) add('port_doublon', 'Frais de port payés deux fois sur le même live.');
      else if (twoLives) add('port_deux_lives', 'Frais de port payés sur deux lives différents.');
      else {
        add('port_deux_lives', 'Frais de port payés deux fois : vérifier si les achats sont sur le même live (sinon, c\'est le message « doublon »).');
        if (has('port_doublon')) out.alternative = 'port_doublon';
      }
    } else if (/\b(domicile)\b.{0,60}\b(relais)\b|\b(relais)\b.{0,60}\b(domicile)\b/.test(t)) add('port_domicile_relais', 'Mode de livraison payé différent du mode reçu.');
    else if (/\b(pourquoi|gratuit\w*|offert\w*)\b/.test(t) && /\b(pay\w*|factur\w*|preleve\w*)\b/.test(t)) add('port_explication', 'Question sur les frais de port.');
  }

  if (/\bfactures?\b/.test(t)) {
    add(/\bfactur/.test(shopFlat) ? 'fact_attente' : 'fact_demande', 'Demande de facture.');
  }

  // Article en trop, mauvais article, echange
  if (/\b(en trop|en plus|pas a moi|que je n'ai pas (commande|achete)|pas commande)\b/.test(t) && /\b(recu|colis|article)\b/.test(t)) {
    add('err_article_en_trop', 'Article reçu en trop.', { human: true });
  } else if (/\b(mauvais(e)? (article|produit|taille|couleur|modele|lot)|pas le bon|pas la bonne|a la place|au lieu d|erreur (d'article|de produit|de taille|de colis)|ne correspond pas|pas ce que j'ai)\b/.test(t)) {
    if (order?.reference && order.fulfillment === 'pending' && !hasDeparted(order)) add('err_avant_envoi', 'Erreur signalée avant l\'expédition.', { human: true });
    else add('err_mauvais_article', 'Mauvais article reçu.');
  }

  // Produit : defaut, casse, manquant
  const known = playbook.defauts_connus.find((term) => t.includes(fold(term)));
  // Sur un produit deja signale, une plainte suffit, meme dite autrement
  // (« arrive sec », « inutilisable »).
  const complaint = Boolean(known) && /\b(probleme|souci|sec(s|he|hes)?|perime\w*|inutilisable\w*|decu\w*|nul(le|s)?|rembours\w*|mauvais\w*|pas (bon|bonne|normal))\b/.test(t);
  const defect = DEFECT.test(t) || complaint;
  const broken = BREAK.test(t);
  if (defect || broken) {
    if (/\b(juste pour (info|information|vous prevenir|prevenir)|pour info|je (ne )?demande rien|pas grave)\b/.test(t)) add('rel_defaut_info', 'Défaut signalé pour information.');
    else if (deadlinePassed) add('prod_defaut_hors_delai', 'Défaut signalé après le délai Whatnot.', { human: true });
    else if (known) add('prod_defaut_connu', `Défaut déjà connu sur « ${known} ».`);
    else if (broken && !defect) add(hasPhoto ? 'prod_casse_transport' : 'prod_casse_photo', hasPhoto ? 'Article abîmé, photo reçue.' : 'Article abîmé, pas encore de photo.');
    else {
      const identified = /#\s?\d{1,5}\b/.test(raw) || (Array.isArray(order.itemTitles) && order.itemTitles.length === 1);
      add(identified ? 'prod_defaut' : 'prod_non_identifie', identified ? 'Article défectueux.' : 'Article défectueux, à identifier.');
    }
  }
  if (MISSING.test(t) && !/\b(manque de|tu me manques)\b/.test(t)) {
    if (deadlinePassed) add('prod_defaut_hors_delai', 'Article manquant signalé après le délai Whatnot.', { human: true });
    else if (/\b(plus|pas) (la|de|le) (feuille|bordereau|listing|papier|bon)\b|\bjete\b/.test(t)) add('manq_sans_listing', 'Article manquant, le client n\'a plus la feuille du colis.');
    else add('manq_listing', 'Article manquant : vérifier d\'abord s\'il y a un autre colis en route.');
  }
  if (/\b(decu(e|s)?|decevant|deception|pas terrible|pas a la hauteur|mensong\w*)\b/.test(t)) add('prod_decu', 'Client déçu.', { human: true });

  // Annulation, echange
  if (/\bannul\w*/.test(t)) {
    if (/\b(erreur|enfant|fils|fille|petit|bug|expres|megarde|mauvaise manip|trompe)\b/.test(t)) add('ann_erreur_enfant', 'Achat par erreur.');
    else if (/\b(a ete annulee?|ete annule|pourquoi\b.{0,40}annul|vous avez annule)\b/.test(t)) {
      if (/\b(rupture|stock)\b/.test(t)) add(null, 'Client mécontent d\'une annulation pour rupture : une personne répond.', { human: true });
      else add('ann_paiement_echoue', 'Commande annulée sans raison apparente : vérifier que le paiement a échoué.');
    } else add('ann_refus', 'Demande d\'annulation.');
  } else if (/\b(echanger|echange|changer (la|de|le|ma|mon)|autre (taille|couleur|modele)|je voulais (le|la|les)|a la place)\b/.test(t) && !/\b(adresse|relais)\b/.test(t)) {
    add('ann_echange_couleur', 'Demande d\'échange.');
  }
  if (/\b(debite|preleve|paye)\b.{0,80}\b(pas de commande|aucune commande|sans commande|rien dans mes commandes|ne vois pas)\b/.test(t)) {
    add('ann_debite_sans_commande', 'Débité sans commande visible.');
  }

  // Livraison
  if (/\b(changer|modifier|modification|mauvaise?|erreur|trompe)\b.{0,40}\b(adresse|point relais|relais|numero de rue)\b|\b(adresse)\b.{0,40}\b(fausse|erronee|pas la bonne|changee?)\b/.test(t)) {
    add('liv_adresse_modifier', 'Changement d\'adresse ou de point relais.');
  }
  if (/\b(relais)\b.{0,60}\b(ferme|trop loin|refuse|plein|n'existe)\b/.test(t)) add('liv_relais_ferme', 'Point relais fermé, trop loin ou refusé.');
  if (/\b(venir (le |la |les )?(chercher|recuperer)|passer (le |la |les )?(chercher|recuperer|prendre)|sur place|retrait (a|en) (l'entrepot|main)|recuperer (a|en) main)\b/.test(t)) {
    add('liv_retrait_sur_place', 'Demande de retrait sur place.', { human: true });
  }
  if (/\b(decaler|retarder|reporter|repousser|plus tard)\b.{0,50}\b(envoi|livraison|colis|expedition)\b|\b(absente?|en vacances|pas la)\b.{0,60}\b(envoy|livr|colis)/.test(t)) {
    add('exp_decaler', 'Demande de décaler l\'envoi.');
  }
  if (/\b(regrouper|grouper|groupe[sr]?|meme colis|un seul colis|envoyer ensemble)\b/.test(t)) add('exp_regrouper', 'Demande de regroupement.');

  // Commercial
  if (/\b(palettes?|grossiste|revendeur|revente|en gros|cartons? (de|complet)|lots? (de|pour) (vetements|revend\w*))\b/.test(t)) add('com_palettes', 'Demande d\'achat en gros.', { human: true });
  else if (/\b(je (vous |te )?propose|je (vous |te )?(en )?offre|je prends? (le|la|les|tout))\b.{0,60}\d+\s?(€|euros?)/.test(t)) add('com_rachat_lot', 'Le client propose un prix.', { human: true });
  if (/\b(partenariat|association|collaboration|candidature|cv|recrut\w*|poste de|moderat\w*|prestataire|sponsor\w*|don pour|formation)\b/.test(t)) add('com_partenariat', 'Partenariat, candidature ou sollicitation.', { human: true });
  if (/\b(repasser|repasse|revenir|reviendra|reviennent|remettre en vente|de nouveau en (vente|live))\b/.test(t) && /\?/.test(raw)) add('com_produit_revient', 'Le produit va-t-il repasser ?');
  else if (/\b(avez[- ]vous|vous avez|auriez[- ]vous|as[- ]tu|tu as|est-ce que (vous avez|tu as)|il (vous|te) reste)\b.{0,80}\?/.test(t) && topics.length === 0) add('com_produit_precis', 'Question sur un produit précis.');

  // Expedition : en dernier, parce que « colis » et « commande » sont partout.
  const worried = /\b(noel|anniversaire|cadeau|fetes)\b/.test(t) && /\b(temps|avant|pour|arrive\w*|recevoir|inquiet\w*)\b/.test(t);
  const partial = /\b(une partie|le reste|l'autre colis|autre commande|deuxieme colis|pas tout recu|recu (que|seulement))\b/.test(t);
  const notReceivedButDelivered = /\b(livre|distribue|remis)\b.{0,80}\b(pas recu|rien recu|jamais recu|pas eu|introuvable|rien)\b|\b(pas recu|rien recu)\b.{0,80}\b(livre|distribue)\b/.test(t);
  const otherOrder = /\b(et|aussi)\b.{0,30}\b(la|ma|l'autre) commande\b|\bcommande du \d{1,2}\b/.test(t);
  const shippingAsked =
    spanish ||
    notReceivedButDelivered ||
    (SHIPPING.test(t) && (topics.length === 0 || otherOrder) && (/\?/.test(raw) || /\b(toujours (pas|rien)|pas (encore )?recu|rien recu|jamais recu|ou est|ou en est|quand|suivi|nouvelles?)\b/.test(t)));
  if (shippingAsked) {
    const alreadyAnswered = playbook.messages
      .filter((m) => SHIPPING_GENERIC.has(m.id) || m.id === 'exp_relance_sans_reponse')
      .some((m) => alreadySent(m, shopTexts));
    if (spanish) add('exp_espagnol', 'Client hispanophone.');
    else if (notReceivedButDelivered) add('liv_livre_non_recu', 'Colis annoncé livré, le client ne l\'a pas.');
    else if (worried && !alreadyAnswered) add('exp_noel', 'Client inquiet pour une date (Noël, anniversaire) : ne promettre aucune date absente du suivi.');
    else if (partial && has('exp_commande_partielle')) add('exp_commande_partielle', 'Une partie reçue, le reste attendu.');
    else {
      const choice = shippingChoice({ order, nowMs, has, alreadyAnswered });
      if (choice.id && ABROAD.test(t) && has('exp_etranger') && !choice.human) add('exp_etranger', 'Client hors de France.');
      else if (choice.id && !choice.human && pending.length >= 2 && has('exp_relance_sans_reponse') && !alreadyAnswered) {
        add('exp_relance_sans_reponse', 'Le client relance sans avoir eu de réponse.');
      } else topics.push({ id: choice.id, reason: 'Question sur l\'expédition.', human: choice.human, shipping: true });
      out.reasons.push(...choice.reasons);
    }
  }

  // Remerciements : seulement s'il n'y a rien d'autre.
  if (topics.length === 0) {
    const voeux = /\b(joyeux noel|joyeuses fetes|bonnes? fetes|bonne annee|meilleurs voeux)\b/.test(t);
    if (voeux && t.length < 160) add('rel_voeux', 'Vœux du client.');
    else if (isReceiptThanks(raw) || /\b(merci (beaucoup )?pour|super (live|vente)|bravo|felicitations)\b/.test(t)) add('rel_merci', 'Compliment ou colis bien reçu.');
    else if (pending.every((m) => isClosing(m.text))) {
      if (shopTexts.length) add('rel_cloture', 'Le client remercie, aucune question en attente.');
      else add(null, 'Simple salutation : attendre la demande du client.');
    }
  }

  // ---- le message retenu par le modele passe d'abord, sauf pour l'expedition
  // (c'est l'etat du colis qui tranche) et sauf s'il n'existe pas.
  if (preferred && has(preferred) && !(SHIPPING_GENERIC.has(preferred) && topics.some((topic) => topic.shipping))) {
    const index = topics.findIndex((topic) => topic.id === preferred);
    const [existing] = index >= 0 ? topics.splice(index, 1) : [];
    topics.unshift(existing || { id: preferred, reason: 'Message retenu par le modèle.', human: false });
  }

  if (english) out.alerts.push('Le client écrit en anglais : répondre dans sa langue.');

  if (topics.length === 0) {
    out.human = angry;
    if (angry && has('rel_fache')) out.messageId = 'rel_fache';
    out.reasons.push(angry ? 'Client en colère : une personne reprend le dossier.' : 'Aucun message des consignes ne correspond : rédiger la réponse ou en choisir une dans la liste.');
    return out;
  }

  const [first, ...rest] = topics;
  out.messageId = first.id;
  out.reasons.unshift(first.reason);
  out.secondary = rest.map((topic) => topic.id).filter(Boolean);
  for (const topic of rest) out.reasons.push(`Autre demande dans le même message : ${topic.reason}`);
  if (rest.length) out.reasons.push('Plusieurs demandes : le brouillon répond à chacune, à relire.');
  out.human = topics.some((topic) => topic.human) || angry;
  if (angry) {
    out.reasons.push('Client en colère : une personne reprend le dossier.');
    if (!out.messageId && has('rel_fache')) out.messageId = 'rel_fache';
  }

  // Jamais deux fois le meme message au meme client.
  const chosen = out.messageId ? byId.get(out.messageId) : null;
  if (chosen && chosen.categorie !== 'Relation client' && alreadySent(chosen, shopTexts)) {
    out.human = true;
    out.reasons.push('Ce message a déjà été envoyé à ce client : ne pas le renvoyer, une personne reprend.');
    out.messageId = chosen.id.startsWith('exp_') && has('exp_bloque') && chosen.id !== 'exp_bloque' ? 'exp_bloque' : null;
  }
  if (out.messageId && byId.get(out.messageId).mode === 'humain') out.human = true;
  return out;
}

/**
 * Brouillon propose : le message retenu, puis les autres demandes du meme
 * message, chacune avec sa reponse.
 * @returns {{text: string, missing: string[], conditions: string[], mode: string, messageId: string|null, title: string}}
 */
export function buildDraft(playbook, choice, { thread, order, nowMs, timeZone }) {
  const byId = new Map(playbook.messages.map((m) => [m.id, m]));
  const values = playbookValues({ thread, order, nowMs, timeZone, text: choice.pendingText });
  const parts = [];
  const missing = [];
  const conditions = [];
  const ids = [choice.messageId, ...choice.secondary].filter((id) => id && byId.has(id));
  ids.forEach((id, index) => {
    const message = byId.get(id);
    const filled = fillText(message.texte, index === 0 ? values : { ...values, salut: '' });
    parts.push(filled.text);
    missing.push(...filled.missing);
    if (message.condition) conditions.push(message.condition);
  });
  const main = choice.messageId ? byId.get(choice.messageId) : null;
  return {
    text: parts.join('\n\n'),
    missing: [...new Set(missing)],
    conditions: [...new Set(conditions)],
    mode: choice.human ? 'humain' : main?.mode || 'brouillon',
    messageId: main?.id || null,
    title: main ? messageTitle(main) : 'Aucun message proposé',
  };
}

/** Tous les messages, remplis pour la conversation : la liste ou le salarie pioche. */
export function renderPlaybook(playbook, { thread, order, nowMs, timeZone, suggested = '', text = '' }) {
  const values = playbookValues({ thread, order, nowMs, timeZone, text });
  return playbook.messages
    .map((message, index) => ({ message, index }))
    .sort((a, b) => Number(b.message.id === suggested) - Number(a.message.id === suggested) || a.index - b.index)
    .map(({ message }) => {
      const filled = fillText(message.texte, values);
      return {
        id: message.id,
        title: messageTitle(message),
        text: filled.text,
        missing: filled.missing,
        suggested: message.id === suggested,
        intents: [],
        condition: message.condition,
        mode: message.mode,
      };
    });
}

// ---------------------------------------------------------------- relecture

/**
 * Formules a ne pas envoyer et fautes frequentes. Chaque regle est une
 * expression (source + drapeaux) que le panneau applique au texte en cours de
 * saisie ; ce sont des avertissements, la decision reste au salarie.
 */
export const LINT_RULES = [
  { source: "jamais eu de (mauvais )?retours?", flags: 'i', message: '« Jamais eu de mauvais retour » : à n\'écrire que si c\'est vérifié.' },
  { source: "(nous ne sommes|on n'est|on est|je ne suis) pas responsables?", flags: 'i', message: '« Pas responsables » : formule à éviter.' },
  { source: "^(?![\\s\\S]*(Activité|Obtenir de l.aide|Actividad))[\\s\\S]*\\b(vois|voir|voyez|contacte[rz]?) (ça |cela )?avec whatnot", flags: 'i', message: '« Vois avec Whatnot » : expliquer comment (Activité > la commande > « Obtenir de l\'aide pour cet achat »).' },
  { source: "\\b(bjr|bsr|slt|cc)\\b", flags: 'i', message: 'Écrire « Bonjour » ou « Bonsoir » en entier.' },
  { source: "\\b(est|sont|a été) partit\\b|\\bpartit de chez\\b", flags: 'i', message: '« parti », pas « partit ».' },
  { source: "\\bje te présentes\\b", flags: 'i', message: '« je te présente », sans s.' },
  { source: "\\benvoi[- ](moi|nous|un message|ta |ton |une )", flags: 'i', message: '« envoie », avec un e.' },
  { source: "\\bque tu ai\\b", flags: 'i', message: '« que tu aies ».' },
  { source: "\\b(avant|pour) no[eë]l\\b[^.?!]{0,40}\\b(promis|garanti|sûr|certain|sans faute)|tu l'auras (avant|pour) ", flags: 'i', message: 'Ne pas promettre de date de livraison absente du suivi.' },
  { source: "\\b(banni[rs]?|bannissement|bloquer ton compte|te bloquer)\\b", flags: 'i', message: 'Pas de menace de bannissement.' },
  { source: "\\b(je te rembourse|on te rembourse|nous te remboursons|geste commercial|je t'offre|code promo de)\\b", flags: 'i', message: 'Remboursement, geste ou code : seulement avec un accord.' },
];

/** Avertissements pour un texte (meme regles que le panneau). */
export function lintReply(text) {
  return LINT_RULES.filter((rule) => new RegExp(rule.source, rule.flags).test(String(text ?? ''))).map((rule) => rule.message);
}
