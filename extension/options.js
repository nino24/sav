/** Page d'options : reglages de connexion + lecture de l'etat du relais. */

const $ = (id) => document.getElementById(id);

function send(action, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ action, payload }, (response) =>
      resolve(response || { ok: false, error: chrome.runtime.lastError?.message || 'sans reponse' }),
    );
  });
}

function setStatus(message, kind = '') {
  const el = $('status');
  el.textContent = message;
  el.className = kind;
}

function fillTable(table, rows) {
  const tbody = table.querySelector('tbody');
  tbody.replaceChildren();
  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 2;
    td.textContent = 'Aucune donnée.';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }
  for (const [key, value] of rows) {
    const tr = document.createElement('tr');
    const th = document.createElement('td');
    th.textContent = key;
    const td = document.createElement('td');
    td.textContent = value;
    tr.append(th, td);
    tbody.appendChild(tr);
  }
}

const CONFIG_LABELS = {
  killSwitch: 'Coupe-circuit',
  autoSendEnabled: 'Envoi automatique',
  autoSendIntents: 'Demandes envoyées seules',
  minConfidence: 'Confiance minimale',
  minSentiment: 'Sentiment plancher',
  maxAutoSendsPerHour: 'Quota horaire',
  maxAutoRepliesPerThread: 'Réponses auto max par fil',
  maxAutoOrderValue: 'Plafond montant commande',
  autoSendDelayMs: 'Délai avant envoi (ms)',
  supportedLanguages: 'Langues acceptées',
  sellerName: 'Signature',
  shopName: 'Boutique',
  nextShowLabel: 'Prochain live',
  model: 'Modèle',
};

async function loadRemote() {
  const config = await send('getConfig');
  if (config.ok) {
    fillTable(
      $('configTable'),
      Object.entries(CONFIG_LABELS)
        .filter(([key]) => config.data[key] !== undefined && config.data[key] !== '')
        .map(([key, label]) => [
          label,
          Array.isArray(config.data[key]) ? config.data[key].join(', ') : String(config.data[key]),
        ]),
    );
  } else {
    fillTable($('configTable'), [['Erreur', config.error]]);
  }

  loadReplies(editor.current?.id);

  const stats = await send('stats');
  if (stats.ok) {
    const s = stats.data;
    fillTable($('statsTable'), [
      ['Conversations triées', s.total],
      ['Envois automatiques', s.byAction.auto_send || 0],
      ['À valider', s.byAction.draft || 0],
      ['Escalades', s.byAction.escalate || 0],
      ['Taux d\'automatisation', `${Math.round((s.autoRate || 0) * 100)} %`],
      ['Réponses envoyées', s.outcomes.sent],
      ['Réponses modifiées avant envoi', s.outcomes.edited],
      ['Envois annulés', s.outcomes.cancelled],
      [
        'Garde-fous les plus déclenchés',
        s.topBlockers.map((b) => `${b.id} (${b.count})`).join(', ') || '—',
      ],
      [
        'Réponses enregistrées les plus utilisées',
        (s.topReplies || []).map((r) => `${r.id} (${r.count})`).join(', ') || '—',
      ],
    ]);
  } else {
    fillTable($('statsTable'), [['Erreur', stats.error]]);
  }
}

async function init() {
  const settings = (await send('getSettings')).data || {};
  $('relayUrl').value = settings.relayUrl || 'http://127.0.0.1:8787';
  $('token').value = settings.token || '';
  $('autoTriage').checked = settings.autoTriage !== false;

  $('save').addEventListener('click', async () => {
    await send('setSettings', {
      relayUrl: $('relayUrl').value.trim(),
      token: $('token').value.trim(),
      autoTriage: $('autoTriage').checked,
    });
    setStatus('Enregistré.', 'ok');
    loadRemote();
  });

  $('test').addEventListener('click', async () => {
    setStatus('Test en cours…');
    const health = await send('health');
    if (!health.ok) {
      setStatus(`Échec : ${health.error}`, 'ko');
      return;
    }
    const config = await send('getConfig');
    setStatus(
      config.ok ? 'Relais joignable et jeton valide.' : `Relais joignable, jeton refusé : ${config.error}`,
      config.ok ? 'ok' : 'ko',
    );
    loadRemote();
  });

  if (settings.token) loadRemote();
}

init();

// ====================================================================
// Editeur de reponses enregistrees
// ====================================================================

const editor = {
  replies: [],
  variables: {},
  intents: {},
  /** Reponse en cours d'edition ; `id` vide pour une nouvelle reponse. */
  current: null,
  previewTimer: null,
};

function el(tag, props = {}, text = '') {
  const node = document.createElement(tag);
  Object.assign(node, props);
  if (text) node.textContent = text;
  return node;
}

function tagFor(reply) {
  if (!reply.builtin) return el('span', { className: 'tag custom' }, 'boutique');
  if (reply.overridden) return el('span', { className: 'tag edited' }, 'modifiée');
  return el('span', { className: 'tag' }, 'par défaut');
}

function renderReplyList() {
  const list = $('replyList');
  list.replaceChildren();
  if (!editor.replies.length) {
    list.appendChild(el('li', {}, 'Aucune réponse.'));
    return;
  }
  for (const reply of editor.replies) {
    const item = el('li', { className: reply.id === editor.current?.id ? 'active' : '' });
    item.append(document.createTextNode(reply.title), tagFor(reply));
    item.addEventListener('click', () => selectReply(reply));
    list.appendChild(item);
  }
}

function selectReply(reply) {
  editor.current = reply;
  editor.fromProposal = null;
  $('replyTitle').value = reply.title || '';
  $('replyBodyFr').value = reply.body?.fr || '';
  $('replyBodyEn').value = reply.body?.en || '';
  for (const option of $('replyIntents').options) {
    option.selected = (reply.intents || []).includes(option.value);
  }
  for (const box of $('replyStates').querySelectorAll('input')) {
    box.checked = (reply.when?.fulfillment || []).includes(box.value);
  }
  // Une reponse par defaut non modifiee ne se supprime pas ; une reponse par
  // defaut modifiee se « retablit » ; une reponse de la boutique se supprime.
  const del = $('replyDelete');
  del.style.display = reply.id && (!reply.builtin || reply.overridden) ? '' : 'none';
  del.textContent = reply.builtin ? 'Rétablir le texte par défaut' : 'Supprimer';
  $('replyStatus').textContent = '';
  $('replyProblems').replaceChildren();
  renderReplyList();
  schedulePreview();
}

function readEditor() {
  return {
    id: editor.current?.id || '',
    title: $('replyTitle').value.trim(),
    intents: [...$('replyIntents').selectedOptions].map((o) => o.value),
    when: {
      fulfillment: [...$('replyStates').querySelectorAll('input:checked')].map((b) => b.value),
    },
    body: { fr: $('replyBodyFr').value, en: $('replyBodyEn').value },
  };
}

function showProblems(problems = []) {
  $('replyProblems').replaceChildren(...problems.map((p) => el('li', {}, p)));
}

function schedulePreview() {
  clearTimeout(editor.previewTimer);
  editor.previewTimer = setTimeout(async () => {
    const state = $('previewState').value;
    const res = await send('previewReply', {
      body: $('replyBodyFr').value,
      language: 'fr',
      state: state === 'none' ? undefined : state,
      withOrder: state !== 'none',
    });
    if (!res.ok) {
      $('replyPreview').textContent = `Aperçu indisponible : ${res.error}`;
      return;
    }
    if (!res.data.ok) {
      $('replyPreview').textContent = '';
      showProblems(res.data.problems);
      return;
    }
    showProblems([]);
    $('replyPreview').textContent = res.data.text;
  }, 250);
}

function insertAtCursor(textarea, text) {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  textarea.value = textarea.value.slice(0, start) + text + textarea.value.slice(end);
  textarea.selectionStart = textarea.selectionEnd = start + text.length;
  textarea.focus();
  schedulePreview();
}

async function loadReplies(selectId) {
  const res = await send('replies');
  if (!res.ok) {
    $('replyList').replaceChildren(el('li', {}, `Erreur : ${res.error}`));
    return;
  }
  editor.replies = res.data.replies;
  editor.variables = res.data.variables;
  editor.intents = res.data.intents;

  const intents = $('replyIntents');
  if (!intents.options.length) {
    for (const [key, label] of Object.entries(editor.intents)) {
      intents.appendChild(el('option', { value: key }, label));
    }
    const vars = $('replyVars');
    for (const [name, label] of Object.entries(editor.variables)) {
      const button = el('button', { type: 'button', title: label }, `{{${name}}}`);
      button.addEventListener('click', () => insertAtCursor($('replyBodyFr'), `{{${name}}}`));
      vars.appendChild(button);
    }
  }

  const target = editor.replies.find((r) => r.id === selectId) || editor.replies[0];
  if (target) selectReply(target);
  else renderReplyList();
}

function initReplyEditor() {
  $('replyNew').addEventListener('click', () => {
    selectReply({ id: '', title: '', intents: [], when: {}, body: { fr: '{{greeting}}\n\n\n\nBonne journée,\n{{sellerName}}' }, builtin: false });
    $('replyTitle').focus();
  });

  $('replySave').addEventListener('click', async () => {
    const res = await send('saveReply', readEditor());
    if (!res.ok) {
      showProblems(res.problems || [res.error]);
      $('replyStatus').textContent = 'Non enregistré.';
      $('replyStatus').className = 'ko';
      return;
    }
    if (editor.fromProposal) {
      await send('dismissProposal', { id: editor.fromProposal, adopted: true });
      editor.fromProposal = null;
      loadProposals();
    }
    await loadReplies(res.data.reply.id);
    $('replyStatus').textContent = 'Enregistré.';
    $('replyStatus').className = 'ok';
  });

  $('replyDelete').addEventListener('click', async () => {
    if (!editor.current?.id) return;
    const res = await send('deleteReply', { id: editor.current.id });
    if (!res.ok) {
      $('replyStatus').textContent = res.error;
      $('replyStatus').className = 'ko';
      return;
    }
    await loadReplies(res.data.result === 'restored' ? editor.current.id : undefined);
    $('replyStatus').textContent = res.data.result === 'restored' ? 'Texte par défaut rétabli.' : 'Supprimé.';
    $('replyStatus').className = 'ok';
  });

  $('replyBodyFr').addEventListener('input', schedulePreview);
  $('previewState').addEventListener('change', schedulePreview);
}

initReplyEditor();

// ====================================================================
// Historique et typologie
// ====================================================================

const historyUi = { pollTimer: null };
const dayOf = (iso) => (iso ? new Date(iso).toLocaleDateString('fr-FR') : '—');
const percent = (ratio) => `${Math.round((ratio || 0) * 100)} %`;

async function loadHistoryStatus() {
  const res = await send('historyStatus');
  if (!res.ok) {
    $('historyStatus').textContent = `Historique indisponible : ${res.error}`;
    return;
  }
  const s = res.data;
  $('historyStatus').textContent = s.threads
    ? `${s.threads} conversation(s) collectée(s), ${s.messages} messages (${s.fromCustomer} de clients, ${s.fromShop} de la boutique), du ${dayOf(s.firstAt)} au ${dayOf(s.lastAt)}. Dates reconnues sur ${percent(s.datedShare)} des messages.`
    : 'Aucune conversation collectée pour l\'instant.';
  $('analysisRun').disabled = !s.threads;
}

function renderAnalysis(analysis) {
  const box = $('analysisResult');
  if (!analysis) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const c = analysis.counts;
  $('analysisSummary').textContent =
    `Analyse du ${dayOf(analysis.generatedAt)} sur ${analysis.window.months} mois : ${c.exchanges} demande(s) client dans ${c.threads} conversation(s). ` +
    `${c.coveredByRecurring} réponse(s) sur ${c.answered} (${percent(c.answered ? c.coveredByRecurring / c.answered : 0)}) sont des textes que vous envoyez déjà à l'identique.`;

  const body = $('typologyTable').querySelector('tbody');
  body.replaceChildren();
  if (!analysis.classified) {
    const row = el('tr');
    row.appendChild(el('td', { colSpan: 5 }, 'Demandes non classées : analyse lancée sans modèle.'));
    body.appendChild(row);
  }
  for (const item of analysis.classified ? analysis.typology : []) {
    const row = el('tr');
    row.append(
      el('td', { title: (item.examples || []).join('\n\n') }, item.label),
      el('td', { className: 'num' }, String(item.count)),
      el('td', { className: 'num' }, percent(item.share)),
      el('td', { className: 'num' }, percent(item.recurringShare)),
      el('td', { className: item.hasSavedReply ? '' : 'ko' }, item.hasSavedReply ? 'oui' : 'non'),
    );
    body.appendChild(row);
  }

  const extra = $('newTypes');
  extra.replaceChildren();
  if (analysis.newTypes?.length) {
    extra.appendChild(el('p', {}, 'Demandes fréquentes absentes de la typologie actuelle :'));
    for (const type of analysis.newTypes) {
      extra.appendChild(el('p', {}, `${type.label} — ${type.count} fois`));
      for (const example of type.examples) extra.appendChild(el('blockquote', {}, example));
    }
  }

  const recurring = $('recurringList');
  recurring.replaceChildren();
  $('recurringBox').hidden = !analysis.recurringReplies?.length;
  for (const reply of analysis.recurringReplies || []) {
    const about = reply.intent ? ` — répond surtout à « ${editor.intents[reply.intent] || reply.intent} »` : '';
    recurring.appendChild(el('p', {}, `Envoyée ${reply.count} fois${about}`));
    recurring.appendChild(el('blockquote', {}, reply.text));
  }
}

async function loadProposals() {
  const res = await send('proposals');
  const list = $('proposalList');
  list.replaceChildren();
  const items = res.ok ? res.data.proposals : [];
  $('proposalsTitle').hidden = items.length === 0;
  for (const proposal of items) {
    const card = el('div', { className: 'proposal' });
    card.appendChild(el('h3', {}, proposal.title));
    const origin = [`Tirée d'un texte envoyé ${proposal.basedOn?.count ?? '?'} fois`];
    if (proposal.intents?.length) {
      origin.push(`pour « ${proposal.intents.map((key) => editor.intents[key] || key).join(', ')} »`);
    }
    card.appendChild(el('p', { className: 'hint' }, `${origin.join(', ')}.`));
    if (proposal.overlaps) {
      card.appendChild(el('p', { className: 'note' }, `Recoupe la réponse existante « ${proposal.overlaps.title} » : à fusionner plutôt qu'à ajouter.`));
    } else if (proposal.sameIntent?.length) {
      card.appendChild(
        el('p', { className: 'note' }, `Une réponse existe déjà pour ce type de demande (${proposal.sameIntent.map((r) => `« ${r.title} »`).join(', ')}) : à comparer.`),
      );
    }
    card.appendChild(el('pre', {}, proposal.body?.fr || ''));

    const open = el('button', { type: 'button' }, 'Ouvrir dans l\'éditeur');
    open.addEventListener('click', () => {
      // Chargee comme une NOUVELLE reponse : elle n'entre dans la bibliotheque
      // qu'au clic sur « Enregistrer », apres relecture.
      selectReply({ id: '', title: proposal.title, intents: proposal.intents || [], when: proposal.when || {}, body: proposal.body, builtin: false });
      editor.fromProposal = proposal.id;
      $('replyStatus').textContent = 'Proposition chargée : relisez, ajustez, puis enregistrez.';
      $('replyStatus').className = '';
      $('replyTitle').scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    const dismiss = el('button', { type: 'button', className: 'secondary' }, 'Écarter');
    dismiss.addEventListener('click', async () => {
      await send('dismissProposal', { id: proposal.id });
      loadProposals();
    });
    card.append(open, dismiss);
    list.appendChild(card);
  }
}

function showJob(job) {
  const state = $('analysisState');
  if (!job || job.state === 'idle') {
    state.textContent = '';
  } else if (job.state === 'running') {
    state.textContent = `Analyse en cours — ${job.progress}`;
    state.className = '';
  } else if (job.state === 'failed') {
    state.textContent = `Échec : ${job.error}`;
    state.className = 'ko';
  } else {
    state.textContent = `Terminé : ${job.summary?.pendingProposals ?? 0} proposition(s) à relire.`;
    state.className = 'ok';
  }
  $('analysisRun').disabled = job?.state === 'running';
}

/** Les libelles des types de demandes viennent avec la bibliotheque de reponses. */
async function ensureIntentLabels() {
  if (Object.keys(editor.intents).length) return;
  const res = await send('replies');
  if (res.ok) editor.intents = res.data.intents;
}

async function pollAnalysis() {
  clearTimeout(historyUi.pollTimer);
  await ensureIntentLabels();
  const res = await send('historyAnalysis');
  if (!res.ok) return;
  const { job, analysis } = res.data;
  // Un echec plus ancien que la derniere analyse reussie (lancee entre-temps en
  // ligne de commande, par exemple) n'a plus lieu d'etre affiche.
  const stale = job.state === 'failed' && analysis && analysis.generatedAt > (job.finishedAt || '');
  showJob(stale ? null : job);
  if (res.data.job.state === 'running') {
    historyUi.pollTimer = setTimeout(pollAnalysis, 1500);
    return;
  }
  renderAnalysis(res.data.analysis);
  loadProposals();
}

function initHistory() {
  $('analysisRun').addEventListener('click', async () => {
    const res = await send('historyAnalyze', {
      months: Number($('analysisMonths').value),
      llm: $('analysisLlm').checked,
    });
    if (!res.ok) {
      $('analysisState').textContent = res.error;
      $('analysisState').className = 'ko';
      return;
    }
    showJob(res.data.job);
    historyUi.pollTimer = setTimeout(pollAnalysis, 800);
  });
  loadHistoryStatus();
  pollAnalysis();
}

initHistory();

// ----------------------------------------------------------- suivi et export

const FOLLOW_STATES = [
  ['awaiting_shop', 'En attente de la boutique'],
  ['awaiting_customer', 'En attente du client'],
];
const FOLLOW_LABELS = {
  awaiting_shop: 'En attente de la boutique',
  awaiting_customer: 'En attente du client',
  to_check: 'Répondu, à vérifier',
};

async function loadFollowUp() {
  const res = await send('followUp');
  if (!res.ok) {
    $('followSummary').textContent = `Suivi indisponible : ${res.error}`;
    return;
  }
  const data = res.data;
  const toAnswer = Object.values(data.counts.awaiting_shop).reduce((a, b) => a + b, 0);
  $('followSummary').textContent = data.threads
    ? `${data.threads} conversation(s) collectée(s) : ${toAnswer} attendent une réponse de la boutique, dont ${data.counts.awaiting_shop.cold} depuis plus de ${data.staleDays} jours ; ${data.counts.to_check} répondues mais à vérifier ; ${data.counts.answered} répondues sans retour du client ; ${data.counts.closed} closes par un remerciement.`
    : 'Aucune conversation collectée pour l\'instant.';
  $('exportConversations').disabled = !data.threads;

  const tbody = $('followTable').querySelector('tbody');
  tbody.replaceChildren();
  for (const [key, label] of FOLLOW_STATES) {
    const tr = el('tr');
    tr.appendChild(el('td', {}, label));
    for (const level of ['recent', 'late', 'cold', 'unknown']) tr.appendChild(el('td', { className: 'num' }, String(data.counts[key][level])));
    tbody.appendChild(tr);
  }
  $('followTable').hidden = !data.threads;

  const u = data.unread;
  $('followUnread').textContent = u
    ? `Conversations non lues croisées à la dernière collecte (${dayOf(u.at)}), jamais ouvertes par l'outil : ${u.count}` +
      (u.count ? ` — ${u.underOneDay} de moins d'un jour, ${u.oneToSevenDays} de 1 à 7 jours, ${u.overSevenDays} de plus de 7 jours${u.unknownAge ? `, ${u.unknownAge} d'ancienneté inconnue` : ''}.` : '.')
    : '';

  const box = $('followCases');
  box.replaceChildren();
  for (const item of data.cases) {
    const card = el('div', { className: 'proposal' });
    const who = FOLLOW_LABELS[item.status] || item.status;
    const age = item.ageDays === null ? 'date inconnue' : item.ageDays === 0 ? 'aujourd\'hui' : `depuis ${item.ageDays} jour(s)`;
    card.appendChild(el('strong', {}, `${who} — ${age}`));
    card.appendChild(el('span', { className: 'hint' }, `  réf. ${item.id} · ${item.messages} message(s), dont ${item.shopReplies} de la boutique`));
    if (item.lastCustomer) card.appendChild(el('p', {}, `Client : ${item.lastCustomer}`));
    if (item.lastShop) card.appendChild(el('p', { className: 'hint' }, `Boutique : ${item.lastShop}`));
    box.appendChild(card);
  }
  $('followBox').hidden = data.cases.length === 0;
  $('followBox').querySelector('summary').textContent =
    `Dossiers en attente, les plus anciens d'abord (${data.cases.length}${data.truncated ? ' premiers' : ''})`;
}

function download(filename, content) {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const link = el('a', { href: url, download: filename });
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function initFollowUp() {
  for (const [id, what] of [['exportConversations', 'conversations'], ['exportReplies', 'replies']]) {
    $(id).addEventListener('click', async () => {
      $('exportState').className = '';
      $('exportState').textContent = 'Préparation…';
      const res = await send('exportCsv', { what });
      if (!res.ok) {
        $('exportState').textContent = `Échec : ${res.error}`;
        $('exportState').className = 'ko';
        return;
      }
      if (!res.data.rows) {
        $('exportState').textContent = what === 'replies' ? 'Journal vide : aucune demande n\'a encore été traitée avec l\'outil.' : 'Rien à exporter.';
        return;
      }
      download(res.data.filename, res.data.content);
      $('exportState').textContent = `${res.data.filename} : ${res.data.rows} ligne(s), enregistré dans vos téléchargements.`;
      $('exportState').className = 'ok';
    });
  }
  loadFollowUp();
}

initFollowUp();

// ------------------------------------------------- consignes de la boutique

const MARK_LABELS = { traite: 'traité', n1: 'responsable (N+1)' };

function renderConsignes(data) {
  $('consignesReset').hidden = !data.loaded;
  $('consignesCasesBox').hidden = !data.loaded || !data.caseList?.length;
  $('consignesMessagesBox').hidden = !data.loaded;
  const problems = $('consignesProblems');
  problems.replaceChildren(...(data.problems || []).map((p) => el('li', {}, p)));
  if (!data.loaded) {
    $('consignesSummary').textContent = 'Aucune consigne importée : l\'outil utilise les réponses enregistrées ci-dessus.';
    return;
  }
  $('consignesSummary').textContent =
    `Consignes ${data.version ? `du ${data.version} ` : ''}importées le ${dayOf(data.importedAt)} : ${data.messages} messages ` +
    `(${data.modes.auto} simples, ${data.modes.brouillon} à relire, ${data.modes.humain} à décider par une personne), ` +
    `${data.cases} dossier(s) à reprendre, ${data.blocked} colis bloqué(s). ` +
    `${data.adresse === 'vouvoiement' ? 'Vouvoiement' : 'Tutoiement'}. Tout est proposé en brouillon.`;

  const cases = $('consignesCases').querySelector('tbody');
  cases.replaceChildren();
  for (const item of data.caseList || []) {
    const tr = el('tr');
    for (const value of [
      String(item.priorite),
      item.conversation,
      item.dernier_message,
      item.sujet,
      item.verification,
      item.date_limite_whatnot,
      MARK_LABELS[item.mark] || (item.collected ? 'à traiter' : 'à traiter (pas collectée sur ce poste)'),
    ]) tr.appendChild(el('td', {}, value || '—'));
    cases.appendChild(tr);
  }
  $('consignesCasesBox').querySelector('summary').textContent =
    `Dossiers à reprendre (${(data.caseList || []).filter((c) => c.mark !== 'traite').length} restants sur ${data.cases})`;

  const messages = $('consignesMessages').querySelector('tbody');
  messages.replaceChildren();
  for (const item of data.messageList || []) {
    const tr = el('tr');
    tr.title = item.texte;
    for (const value of [item.categorie, item.quand, item.mode, item.condition]) tr.appendChild(el('td', {}, value || '—'));
    messages.appendChild(tr);
  }
  $('consignesMessagesBox').querySelector('summary').textContent = `Messages types (${data.messages}) — survolez une ligne pour lire le texte`;
}

async function loadConsignes() {
  const res = await send('consignes');
  if (res.ok) renderConsignes(res.data);
  else $('consignesSummary').textContent = `Consignes indisponibles : ${res.error}`;
}

function initConsignes() {
  const say = (text, cls = '') => {
    $('consignesState').textContent = text;
    $('consignesState').className = cls;
  };
  $('consignesImport').addEventListener('click', async () => {
    const file = $('consignesFile').files[0];
    if (!file) return say('Choisissez d\'abord le fichier sav-messages.json.', 'ko');
    let content;
    try {
      content = JSON.parse(await file.text());
    } catch {
      return say('Ce fichier n\'est pas un JSON lisible.', 'ko');
    }
    say('Import…');
    const res = await send('consignesImport', { content });
    if (!res.ok) return say(`Échec : ${res.error}`, 'ko');
    say('Consignes importées.', 'ok');
    renderConsignes(res.data);
  });
  $('consignesReset').addEventListener('click', async () => {
    if (!window.confirm('Retirer les consignes ? L\'outil reviendra aux réponses enregistrées. Les états « traité » et « N+1 » sont conservés.')) return;
    const res = await send('consignesReset');
    if (!res.ok) return say(`Échec : ${res.error}`, 'ko');
    say('Consignes retirées.');
    renderConsignes(res.data);
  });
  loadConsignes();
}

initConsignes();
