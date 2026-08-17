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
    td.textContent = 'Aucune donnee.';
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
  autoSendIntents: 'Intentions envoyees seules',
  minConfidence: 'Confiance minimale',
  minSentiment: 'Sentiment plancher',
  maxAutoSendsPerHour: 'Quota horaire',
  maxAutoRepliesPerThread: 'Reponses auto max par fil',
  maxAutoOrderValue: 'Plafond montant commande',
  autoSendDelayMs: 'Delai avant envoi (ms)',
  supportedLanguages: 'Langues acceptees',
  sellerName: 'Signature',
  shopName: 'Boutique',
  nextShowLabel: 'Prochain live',
  model: 'Modele',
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

  const stats = await send('stats');
  if (stats.ok) {
    const s = stats.data;
    fillTable($('statsTable'), [
      ['Conversations triees', s.total],
      ['Envois automatiques', s.byAction.auto_send || 0],
      ['A valider', s.byAction.draft || 0],
      ['Escalades', s.byAction.escalate || 0],
      ['Taux d\'automatisation', `${Math.round((s.autoRate || 0) * 100)} %`],
      ['Reponses envoyees', s.outcomes.sent],
      ['Reponses modifiees avant envoi', s.outcomes.edited],
      ['Envois annules', s.outcomes.cancelled],
      [
        'Garde-fous les plus declenches',
        s.topBlockers.map((b) => `${b.id} (${b.count})`).join(', ') || '—',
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
    setStatus('Enregistre.', 'ok');
    loadRemote();
  });

  $('test').addEventListener('click', async () => {
    setStatus('Test en cours…');
    const health = await send('health');
    if (!health.ok) {
      setStatus(`Echec : ${health.error}`, 'ko');
      return;
    }
    const config = await send('getConfig');
    setStatus(
      config.ok ? 'Relais joignable et jeton valide.' : `Relais joignable, jeton refuse : ${config.error}`,
      config.ok ? 'ok' : 'ko',
    );
    loadRemote();
  });

  if (settings.token) loadRemote();
}

init();
