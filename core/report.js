/**
 * Rapport de la journee pour le responsable (N+1).
 *
 * Un seul texte, pret a coller dans un e-mail : ce qui a ete fait aujourd'hui
 * (reponses parties, dossiers classes), ce qui reste, et surtout les dossiers
 * qui attendent SA decision, chacun avec la reponse proposee.
 *
 * Module pur : il recoit le journal, les marques et les dossiers, et ne lit
 * rien lui-meme. Le journal ne contient ni pseudo ni coordonnees : les pseudos
 * affiches viennent de la liste ouverte a l'ecran (`names`), le temps de
 * composer le texte, et ne sont ecrits nulle part.
 */

const SENT = new Set(['sent', 'sent_edited']);

/** Jour civil (AAAA-MM-JJ) d'un instant, dans le fuseau de la boutique. */
export function localDay(at, timeZone = 'Europe/Paris') {
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) return '';
  // « sv-SE » donne directement AAAA-MM-JJ.
  return new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function localTime(at, timeZone) {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return '--:--';
  return new Intl.DateTimeFormat('fr-FR', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));
}

function longDay(day, timeZone) {
  const ms = Date.parse(`${day}T12:00:00Z`);
  if (!Number.isFinite(ms)) return day;
  return new Intl.DateTimeFormat('fr-FR', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(ms));
}

function shortDate(at, timeZone) {
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return '';
  return new Intl.DateTimeFormat('fr-FR', { timeZone, day: '2-digit', month: '2-digit' }).format(new Date(ms));
}

const flat = (text, max) => {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

/** Texte cite, en retrait, lignes conservees. */
function quote(text, indent = '   ') {
  return String(text ?? '')
    .trim()
    .split('\n')
    .map((line) => `${indent}${line.trimEnd()}`)
    .join('\n');
}

/**
 * @param {object} params
 * @param {object[]} params.entries   journal d'audit (toutes dates)
 * @param {number} params.nowMs
 * @param {string} [params.day]       AAAA-MM-JJ ; aujourd'hui par defaut
 * @param {string} [params.timeZone]
 * @param {(threadId: string) => string} params.refOf  reference courte d'une conversation
 * @param {object[]} [params.pending] dossiers en attente du responsable :
 *   { ref, since, priorite?, sujet?, raison?, verification?, colis?, lastCustomer?, reponse? }
 * @param {{todo?: number, resume?: number}|null} [params.counts] ce qui reste, lu dans le panneau
 * @param {Record<string, string>} [params.names] reference courte -> pseudo, lus a l'ecran
 * @returns {{day: string, subject: string, text: string, summary: object}}
 */
export function buildReport({ entries = [], nowMs, day, timeZone = 'Europe/Paris', refOf = (id) => String(id || '').slice(0, 8), pending = [], counts = null, names = {} }) {
  const theDay = day || localDay(nowMs, timeZone);
  const today = entries.filter((entry) => localDay(entry.at, timeZone) === theDay);
  const who = (ref) => names[ref] || `conversation ${ref || 'inconnue'}`;

  const decisions = new Map();
  for (const entry of entries) if (entry.type === 'decision' && entry.decisionId) decisions.set(entry.decisionId, entry);

  // ---- reponses parties
  const sent = today
    .filter((entry) => entry.type === 'outcome' && SENT.has(entry.status))
    .map((outcome) => {
      const decision = decisions.get(outcome.decisionId) || {};
      return {
        at: outcome.at,
        ref: refOf(outcome.threadId || decision.threadId),
        label: String(decision.intentLabel || '').replace(/^À reprendre · /, ''),
        resumed: decision.intent === 'reprise',
        edited: outcome.status === 'sent_edited',
        text: outcome.sentText || '',
      };
    });
  const failed = today.filter((entry) => entry.type === 'outcome' && entry.status === 'failed');

  // ---- marques du jour : seule la derniere de chaque conversation compte
  const lastMark = new Map();
  for (const entry of today) if (entry.type === 'mark') lastMark.set(entry.threadId, entry);
  const answered = new Set(sent.map((reply) => reply.ref));
  const classified = [];
  const handedOver = [];
  for (const mark of lastMark.values()) {
    const ref = refOf(mark.threadId);
    if (mark.state === 'n1') handedOver.push({ at: mark.at, ref });
    // Une reponse envoyee classe deja le dossier : on ne le compte pas deux fois.
    else if (mark.state === 'traite' && !answered.has(ref)) classified.push({ at: mark.at, ref });
  }

  const other = [];
  const imports = today.filter((entry) => entry.type === 'consignes_import').length;
  if (imports) other.push('Nouveau fichier de consignes importé');
  const links = today.filter((entry) => entry.type === 'link' && entry.action === 'link').length;
  if (links) other.push(`${plural(links, 'commande rattachée', 'commandes rattachées')} à un client`);
  const exports = today.filter((entry) => entry.type === 'export').length;
  if (exports) other.push(`${plural(exports, 'export', 'exports')} de l'historique pour analyse`);

  const waiting = [...pending].sort((a, b) => (a.priorite ?? 9) - (b.priorite ?? 9) || String(a.since).localeCompare(String(b.since)));
  const edited = sent.filter((reply) => reply.edited).length;

  // ---- texte
  const lines = [`SAV Whatnot — rapport du ${longDay(theDay, timeZone)}`, `Préparé à ${localTime(new Date(nowMs).toISOString(), timeZone)}`, ''];

  lines.push('EN BREF');
  lines.push(`- ${plural(sent.length, 'réponse envoyée', 'réponses envoyées')}${edited ? ` (dont ${edited} retouchée${edited > 1 ? 's' : ''} avant envoi)` : ''}`);
  lines.push(`- ${plural(classified.length, 'dossier classé', 'dossiers classés')} sans réponse`);
  lines.push(`- ${plural(handedOver.length, 'dossier transmis', 'dossiers transmis')} au responsable aujourd'hui`);
  lines.push(`- ${plural(waiting.length, 'dossier attend', 'dossiers attendent')} une décision du responsable`);
  if (counts) {
    lines.push(`- Reste à faire : ${counts.todo ?? 0} à traiter, ${counts.resume ?? 0} à reprendre`);
  }
  if (failed.length) lines.push(`- ${plural(failed.length, 'envoi n\'a pas abouti', 'envois n\'ont pas abouti')} (à vérifier dans Whatnot)`);
  lines.push('');

  lines.push(`À DÉCIDER PAR LE RESPONSABLE (${waiting.length})`);
  if (!waiting.length) lines.push('Aucun dossier en attente.');
  waiting.forEach((item, index) => {
    const tags = [item.priorite ? `P${item.priorite}` : '', item.since ? `transmis le ${shortDate(item.since, timeZone)}` : ''].filter(Boolean).join(' · ');
    lines.push(`${index + 1}. ${who(item.ref)}${item.sujet ? ` — ${item.sujet}` : ''}${tags ? `  [${tags}]` : ''}`);
    if (item.raison) lines.push(`   Pourquoi : ${flat(item.raison, 300)}`);
    if (item.verification) lines.push(`   À vérifier : ${flat(item.verification, 300)}`);
    if (item.colis) lines.push(`   Colis (Whatnot) : ${item.colis}`);
    if (item.lastCustomer) lines.push(`   Dernier message du client : « ${flat(item.lastCustomer, 280)} »`);
    if (item.reponse) lines.push('   Réponse proposée :', quote(item.reponse, '   | '));
    else lines.push('   Pas de réponse préparée : à rédiger.');
    lines.push('   Décision : ');
    lines.push('');
  });
  if (!waiting.length) lines.push('');

  lines.push(`RÉPONSES ENVOYÉES (${sent.length})`);
  if (!sent.length) lines.push('Aucune.');
  for (const reply of sent) {
    const notes = [reply.resumed ? 'dossier repris' : '', reply.edited ? 'retouchée' : ''].filter(Boolean).join(', ');
    lines.push(`${localTime(reply.at, timeZone)}  ${who(reply.ref)}${reply.label ? ` — ${reply.label}` : ''}${notes ? ` (${notes})` : ''}`);
    if (reply.text) lines.push(`       « ${flat(reply.text, 200)} »`);
  }
  lines.push('');

  if (classified.length) {
    lines.push(`DOSSIERS CLASSÉS SANS RÉPONSE (${classified.length})`);
    for (const item of classified) lines.push(`${localTime(item.at, timeZone)}  ${who(item.ref)}`);
    lines.push('');
  }
  if (other.length) {
    lines.push('AUTRES MOUVEMENTS');
    for (const item of other) lines.push(`- ${item}`);
    lines.push('');
  }

  // Le journal de l'outil ne garde pas les prenoms : le dire, plutot que de
  // laisser le responsable se demander d'ou vient la balise.
  if (lines.some((line) => /\[PRENOM\]/.test(line))) {
    lines.push('[PRENOM] : prénom du client, masqué dans le journal de l\'outil. Le message parti contenait bien son prénom.');
  }
  if (lines.some((line) => /\[CLIENT\]/.test(line))) {
    lines.push('[CLIENT] : prénom ou pseudo du client, masqué dans le journal de l\'outil. Le message parti le contenait bien.');
  }

  return {
    day: theDay,
    subject: `SAV Whatnot — rapport du ${shortDate(`${theDay}T12:00:00Z`, 'UTC')} : ${plural(sent.length, 'réponse', 'réponses')}, ${waiting.length} à décider`,
    text: lines.join('\n').trimEnd() + '\n',
    summary: {
      sent: sent.length,
      edited,
      classified: classified.length,
      handedOver: handedOver.length,
      waiting: waiting.length,
      failed: failed.length,
    },
  };
}
