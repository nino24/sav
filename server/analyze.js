/**
 * Analyse de l'historique : typologie des demandes et reponses recurrentes.
 *
 * Entree : les conversations collectees. Sortie :
 *  - la typologie reelle des demandes (quoi, combien, avec quels exemples) ;
 *  - les reponses que la boutique envoie deja de facon recurrente ;
 *  - des propositions de reponses enregistrees, tirees de ces textes, avec les
 *    parties variables remplacees par des emplacements ({{greeting}}, …) ;
 *  - les manques : demandes frequentes sans reponse type, types de demandes
 *    absents de la taxonomie.
 *
 * Le regroupement des reponses ne demande aucun modele : c'est du comptage. Le
 * modele n'intervient que pour classer les demandes et pour transformer un
 * texte recurrent en gabarit. Il est injecte (`llm`), ce qui permet de tester
 * toute la chaine sans appel reseau, et de produire un rapport partiel sans cle
 * API (`llm` absent).
 *
 * Rien n'est active automatiquement : les propositions attendent une relecture
 * dans l'editeur des options.
 */

import { pairExchanges, clusterReplies, normalizeReply, similarity, windowStart } from '../core/history.js';
import { redact } from '../core/redact.js';
import { INTENTS, INTENT_KEYS } from '../core/intents.js';
import { validateReply } from '../core/replies.js';

const CLASSIFY_CHUNK = 20;

/**
 * @param {object} params
 * @param {object[]} params.threads   conversations collectees
 * @param {number} [params.months]    profondeur de la fenetre (6 par defaut)
 * @param {number} [params.nowMs]
 * @param {object[]} [params.library] bibliotheque actuelle (pour reperer les doublons)
 * @param {{classify: Function, templatize: Function}|null} [params.llm]
 * @param {number} [params.minCluster]   occurrences minimales d'une reponse recurrente
 * @param {number} [params.maxProposals]
 * @param {(message: string) => void} [params.onProgress]
 */
export async function analyzeHistory({
  threads = [],
  months = 6,
  nowMs = Date.now(),
  library = [],
  llm = null,
  minCluster = 3,
  maxProposals = 25,
  onProgress = () => {},
}) {
  const since = windowStart(months, nowMs);

  // ---- 1. echanges demande -> reponse, dans la fenetre
  const exchanges = [];
  let undated = 0;
  let outOfWindow = 0;
  for (const thread of threads) {
    for (const exchange of pairExchanges(thread.messages || [])) {
      const at = exchange.at ? Date.parse(exchange.at) : NaN;
      if (Number.isFinite(at) && at < since) {
        outOfWindow += 1;
        continue;
      }
      if (!Number.isFinite(at)) undated += 1;
      exchanges.push({
        threadKey: thread.threadKey,
        at: exchange.at,
        // Rien de sensible ne sort du poste : moyens de paiement masques.
        customer: redact(exchange.customer).text,
        reply: redact(exchange.reply).text,
        intent: null,
        suggestedType: '',
      });
    }
  }
  onProgress(`${exchanges.length} échange(s) dans la fenêtre de ${months} mois`);

  // ---- 2. reponses recurrentes (sans modele)
  const answered = exchanges.filter((e) => e.reply);
  const clusters = clusterReplies(answered.map((e) => ({ text: e.reply, exchange: e })));
  const recurring = clusters.filter((c) => c.size >= minCluster);
  const inRecurring = new Set(recurring.flatMap((c) => c.members.map((m) => m.exchange)));
  onProgress(`${recurring.length} réponse(s) récurrente(s) (envoyées au moins ${minCluster} fois)`);

  // ---- 3. classement des demandes
  let classified = false;
  if (llm?.classify && exchanges.length) {
    const unique = new Map();
    for (const exchange of exchanges) {
      const key = normalizeReply(exchange.customer).slice(0, 300);
      if (!unique.has(key)) unique.set(key, []);
      unique.get(key).push(exchange);
    }
    const keys = [...unique.keys()];
    for (let i = 0; i < keys.length; i += CLASSIFY_CHUNK) {
      const chunk = keys.slice(i, i + CLASSIFY_CHUNK);
      const texts = chunk.map((key) => unique.get(key)[0].customer.slice(0, 600));
      const results = await llm.classify(texts);
      chunk.forEach((key, index) => {
        const result = results[index] || {};
        const intent = INTENT_KEYS.includes(result.intent) ? result.intent : 'other';
        for (const exchange of unique.get(key)) {
          exchange.intent = intent;
          exchange.suggestedType = intent === 'other' ? String(result.suggestedType || '').trim() : '';
        }
      });
      onProgress(`demandes classées : ${Math.min(i + CLASSIFY_CHUNK, keys.length)} / ${keys.length}`);
    }
    classified = true;
  }

  // ---- 4. typologie
  const byIntent = new Map();
  for (const exchange of exchanges) {
    const key = exchange.intent || 'unclassified';
    if (!byIntent.has(key)) byIntent.set(key, []);
    byIntent.get(key).push(exchange);
  }
  const typology = [...byIntent.entries()]
    .map(([intent, list]) => {
      const withReply = list.filter((e) => e.reply);
      const covered = list.filter((e) => inRecurring.has(e));
      return {
        intent,
        label: INTENTS[intent]?.label || (intent === 'unclassified' ? 'Non classé' : intent),
        count: list.length,
        share: +(list.length / exchanges.length).toFixed(3),
        unanswered: list.length - withReply.length,
        // Part des demandes de ce type deja traitees par une reponse recurrente.
        recurringShare: withReply.length ? +(covered.length / withReply.length).toFixed(2) : 0,
        hasSavedReply: library.some((r) => (r.intents || []).includes(intent)),
        examples: pickExamples(list.map((e) => e.customer), 3),
      };
    })
    .sort((a, b) => b.count - a.count);

  // Types absents de la taxonomie : ce que le modele a range dans « autre »,
  // regroupe par libelle propose.
  const proposedTypes = new Map();
  for (const exchange of byIntent.get('other') || []) {
    const label = exchange.suggestedType.toLowerCase();
    if (!label) continue;
    if (!proposedTypes.has(label)) proposedTypes.set(label, []);
    proposedTypes.get(label).push(exchange.customer);
  }
  const newTypes = [...proposedTypes.entries()]
    .filter(([, list]) => list.length >= minCluster)
    .map(([label, list]) => ({ label, count: list.length, examples: pickExamples(list, 2) }))
    .sort((a, b) => b.count - a.count);

  // ---- 5. reponses recurrentes, decrites
  const recurringReplies = recurring.map((cluster) => {
    const intents = tally(cluster.members.map((m) => m.exchange.intent).filter(Boolean));
    const top = intents[0];
    return {
      count: cluster.size,
      text: cluster.representative,
      variants: new Set(cluster.members.map((m) => m.text)).size,
      // Demande a laquelle ce texte repond le plus souvent.
      intent: top && top.count / cluster.size >= 0.5 && top.value !== 'other' ? top.value : null,
      examples: pickExamples(cluster.members.map((m) => m.text), 4, 1200),
      triggeredBy: pickExamples(cluster.members.map((m) => m.exchange.customer), 2),
    };
  });

  // ---- 6. propositions de reponses enregistrees
  const proposals = [];
  const rejected = [];
  if (llm?.templatize) {
    const candidates = recurringReplies.filter((r) => r.text.length >= 60).slice(0, maxProposals);
    for (const [index, candidate] of candidates.entries()) {
      onProgress(`gabarit ${index + 1} / ${candidates.length}`);
      let drafted;
      try {
        drafted = await llm.templatize({ examples: candidate.examples, intent: candidate.intent });
      } catch (err) {
        rejected.push({ text: candidate.text, problems: [err.message] });
        continue;
      }
      const reply = {
        id: uniqueId(`hist_${slug(drafted?.title)}`, proposals),
        title: String(drafted?.title || '').trim(),
        intents: candidate.intent ? [candidate.intent] : [],
        when: {},
        body: { fr: String(drafted?.body || '').trim() },
      };
      const problems = validateReply(reply);
      if (problems.length) {
        rejected.push({ text: candidate.text, problems });
        continue;
      }
      proposals.push({
        ...reply,
        basedOn: { count: candidate.count, variants: candidate.variants, example: candidate.text },
        // Recoupement avec une reponse deja en bibliotheque : a fusionner
        // plutot qu'a empiler.
        overlaps: overlapWith(reply.body.fr, library),
        // Reponses deja enregistrees pour le meme type de demande : la
        // proposition vient les remplacer ou les completer, a vous de choisir.
        sameIntent: library
          .filter((r) => candidate.intent && (r.intents || []).includes(candidate.intent))
          .map((r) => ({ id: r.id, title: r.title })),
      });
    }
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    window: { months, since: new Date(since).toISOString() },
    counts: {
      threads: threads.length,
      exchanges: exchanges.length,
      answered: answered.length,
      undated,
      outOfWindow,
      coveredByRecurring: inRecurring.size,
    },
    classified,
    typology,
    newTypes,
    recurringReplies,
    proposals,
    rejected,
  };
}

function tally(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
  return [...counts.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count);
}

/** Quelques exemples distincts, raccourcis. */
function pickExamples(texts, max, length = 240) {
  const seen = new Set();
  const out = [];
  for (const text of texts) {
    const key = normalizeReply(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text.length > length ? `${text.slice(0, length)}…` : text);
    if (out.length >= max) break;
  }
  return out;
}

function overlapWith(body, library) {
  const mine = normalizeReply(body.replace(/\{\{[^}]*\}\}/g, ' '));
  let best = null;
  for (const reply of library) {
    const theirs = normalizeReply(String(reply.body?.fr || '').replace(/\{\{[^}]*\}\}/g, ' '));
    const score = similarity(mine, theirs);
    if (score >= 0.35 && (!best || score > best.score)) {
      best = { id: reply.id, title: reply.title, score: +score.toFixed(2) };
    }
  }
  return best;
}

function slug(text) {
  return (
    String(text || 'reponse')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'reponse'
  );
}

function uniqueId(base, existing) {
  const taken = new Set(existing.map((r) => r.id));
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}_${n}`)) n += 1;
  return `${base}_${n}`;
}

// ------------------------------------------------------------------ rapport

const pct = (ratio) => `${Math.round(ratio * 100)} %`;
const quote = (text) => String(text).split('\n').map((l) => `> ${l}`).join('\n');

/** Rapport lisible (Markdown) d'une analyse. */
export function renderReport(analysis) {
  const { counts, window: win } = analysis;
  const lines = [];
  lines.push(`# Typologie du SAV — ${win.months} derniers mois`);
  lines.push('');
  lines.push(`Analyse du ${analysis.generatedAt.slice(0, 10)}, messages depuis le ${win.since.slice(0, 10)}.`);
  lines.push('');
  lines.push(`- ${counts.threads} conversation(s) collectée(s), ${counts.exchanges} demande(s) client retenue(s)`);
  lines.push(`- ${counts.answered} demande(s) avec réponse de la boutique`);
  lines.push(
    `- ${counts.coveredByRecurring} réponse(s) (${counts.answered ? pct(counts.coveredByRecurring / counts.answered) : '0 %'}) sont des textes récurrents : c'est le gisement d'automatisation`,
  );
  if (counts.outOfWindow) lines.push(`- ${counts.outOfWindow} échange(s) plus ancien(s) que la fenêtre, écarté(s)`);
  if (counts.undated) {
    lines.push(
      `- ${counts.undated} échange(s) sans date lisible, conservé(s) : la fenêtre de ${win.months} mois n'a pas pu leur être appliquée`,
    );
  }

  lines.push('', '## Demandes des clients', '');
  if (!analysis.classified) {
    lines.push('Les demandes n\'ont pas été classées (analyse lancée sans modèle). Relancez sans `--no-llm` pour obtenir la typologie.');
  } else {
    lines.push('| Type de demande | Nombre | Part | Déjà traitée par un texte récurrent | Réponse enregistrée |');
    lines.push('|---|---:|---:|---:|---|');
    for (const row of analysis.typology) {
      lines.push(
        `| ${row.label} | ${row.count} | ${pct(row.share)} | ${pct(row.recurringShare)} | ${row.hasSavedReply ? 'oui' : '**non**'} |`,
      );
    }
    for (const row of analysis.typology) {
      lines.push('', `### ${row.label} — ${row.count}`, '');
      if (row.unanswered) lines.push(`${row.unanswered} sans réponse.`, '');
      for (const example of row.examples) lines.push(quote(example), '');
    }
  }

  if (analysis.newTypes.length) {
    lines.push('', '## Demandes absentes de la typologie actuelle', '');
    lines.push('Regroupées par le modèle sous un même libellé, au moins trois fois chacune. À ajouter si elles méritent un traitement propre.', '');
    for (const type of analysis.newTypes) {
      lines.push(`### ${type.label} — ${type.count}`, '');
      for (const example of type.examples) lines.push(quote(example), '');
    }
  }

  lines.push('', '## Réponses que vous envoyez déjà de façon récurrente', '');
  if (!analysis.recurringReplies.length) {
    lines.push('Aucune réponse envoyée plusieurs fois à l\'identique dans cet historique.');
  }
  for (const [index, reply] of analysis.recurringReplies.entries()) {
    const about = reply.intent ? ` — répond surtout à « ${INTENTS[reply.intent]?.label || reply.intent} »` : '';
    lines.push(`### ${index + 1}. Envoyée ${reply.count} fois${about}`, '');
    lines.push(quote(reply.text), '');
    if (reply.triggeredBy.length) {
      lines.push('En réponse à, par exemple :', '');
      for (const trigger of reply.triggeredBy) lines.push(quote(trigger), '');
    }
  }

  lines.push('', '## Propositions de réponses enregistrées', '');
  if (!analysis.proposals.length) {
    lines.push(
      analysis.classified
        ? 'Aucune proposition : pas de texte récurrent assez long pour en faire un gabarit.'
        : 'Aucune proposition : la mise en gabarit demande le modèle.',
    );
  } else {
    lines.push('À relire dans les options de l\'extension, rubrique « Propositions issues de l\'historique ». Rien n\'est activé sans votre validation.', '');
    for (const proposal of analysis.proposals) {
      lines.push(`### ${proposal.title}`, '');
      lines.push(`Tirée d'un texte envoyé ${proposal.basedOn.count} fois.`);
      if (proposal.overlaps) {
        lines.push(`Recoupe la réponse existante « ${proposal.overlaps.title} » : à fusionner plutôt qu'à ajouter.`);
      } else if (proposal.sameIntent?.length) {
        lines.push(
          `Une réponse existe déjà pour ce type de demande (${proposal.sameIntent.map((r) => `« ${r.title} »`).join(', ')}) : à comparer, la vôtre est celle que vos clients connaissent.`,
        );
      }
      lines.push('', '```', proposal.body.fr, '```', '');
    }
  }
  if (analysis.rejected.length) {
    lines.push('', `${analysis.rejected.length} gabarit(s) écarté(s) car invalides (variable inconnue ou bloc mal fermé).`);
  }
  return `${lines.join('\n')}\n`;
}
