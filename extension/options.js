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
