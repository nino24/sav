/**
 * Orchestration cote page.
 *
 * Parcours : la liste des dossiers (« Dossiers ») -> un clic ouvre la
 * conversation -> la reponse proposee (« Réponse ») -> envoi valide a la main
 * -> dossier suivant. Chaque etape est journalisee par le relais.
 *
 * Quatre precautions structurent ce fichier :
 *  - on ne propose une reponse que si le DERNIER message est du client ;
 *  - une conversation n'est lue qu'une fois stable (deux lectures identiques) :
 *    pendant un changement de conversation, la page melange un instant le nom
 *    de l'une et les messages de l'autre ;
 *  - une reponse n'est envoyee que dans la conversation pour laquelle elle a
 *    ete preparee ;
 *  - toute reponse de la boutique qui n'est pas la notre est signalee au relais
 *    comme reprise humaine.
 */

(() => {
  const panel = window.SAV_PANEL;
  const adapter = window.SAV_ADAPTER;
  const harvest = window.SAV_HARVEST;
  if (!panel || !adapter) return;

  const POLL_MS = 1000;

  const state = {
    settings: null,
    config: null,
    relayOk: false,
    lastSignature: '',
    // Lecture vue une fois, en attente de confirmation au passage suivant.
    pendingSignature: '',
    decision: null,
    // Conversation pour laquelle la reponse affichee a ete preparee.
    decisionThread: '',
    lastSentText: '',
    busy: false,
    sending: false,
    opening: false,
    calibrating: false,
    // Collecte de l'historique en cours : ni analyse ni envoi.
    harvesting: false,
    // Lecture de la liste pour le suivi des dossiers (aucune ouverture).
    scanning: false,
    stopScan: false,
    // Dernier releve de la liste : { rows, seen, reason, missingCases }.
    follow: null,
    // Dossiers dans l'ordre affiche, par onglet : sert a « Suivant ».
    queues: { todo: [], resume: [] },
    // Onglet d'ou vient le dossier ouvert : « Suivant » y reste.
    queueTab: 'todo',
    // Sens du tri de la file : les plus anciens d'abord, sauf choix contraire.
    newestFirst: false,
    // Ou en est la journee (historique, rapport, envois) : vient du relais.
    day: null,
    // Marques posees pendant une lecture de la liste (nom -> marque).
    marksDuringScan: new Map(),
  };

  // ------------------------------------------------------------ transport

  // L'extension a ete rechargee ou mise a jour alors que cette page etait
  // ouverte : l'ancien panneau ne peut plus rien joindre. Il le dit une fois.
  let orphaned = false;
  const ORPHAN_MESSAGE = 'L\'extension a été mise à jour ou rechargée : rechargez cette page (touche F5) pour retrouver le panneau.';

  function orphan() {
    if (!orphaned) {
      orphaned = true;
      state.relayOk = false;
      panel.setStatus('error', 'Page à recharger');
      panel.renderMessage(ORPHAN_MESSAGE, 'ko', {
        actions: [{ label: 'Recharger la page', onclick: () => window.location.reload(), primary: true }],
      });
      panel.expand();
    }
    return { ok: false, orphaned: true, error: ORPHAN_MESSAGE };
  }

  const isOrphanError = (message) => /context invalidated|Extension context/i.test(String(message || ''));

  function call(action, payload) {
    return new Promise((resolve) => {
      if (orphaned) {
        resolve(orphan());
        return;
      }
      try {
        chrome.runtime.sendMessage({ action, payload }, (response) => {
          const failure = chrome.runtime.lastError?.message;
          if (failure) {
            resolve(isOrphanError(failure) ? orphan() : { ok: false, error: failure });
            return;
          }
          resolve(response || { ok: false, error: 'Aucune réponse du service worker' });
        });
      } catch (err) {
        // sendMessage leve une exception quand l'extension n'existe plus.
        resolve(isOrphanError(err?.message) || !chrome.runtime?.id ? orphan() : { ok: false, error: err?.message || 'Extension injoignable' });
      }
    });
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ------------------------------------------------------------ demarrage

  async function boot() {
    panel.mount();
    wirePanel();

    state.settings = (await call('getSettings')).data || {};
    adapter.setCalibration({
      selectors: state.settings.selectors || {},
      signature: state.settings.outgoingSignature || null,
    });

    await refreshStatus();
    setInterval(tick, POLL_MS);
  }

  /** Etat du relais. S'il ne repond pas, le volet « Dossiers » dit quoi faire. */
  async function refreshStatus() {
    let failure = null;
    const health = await call('health');
    if (!health.ok) failure = health;
    let config = null;
    if (!failure) {
      config = await call('getConfig');
      if (!config.ok) failure = config;
    }
    if (failure) {
      // 401 : le relais a repondu et refuse le jeton. Sans statut, c'est
      // l'extension qui n'a pas de jeton, ou le relais qui ne repond pas.
      const kind = failure.status === 401 ? 'refused' : /jeton absent/i.test(failure.error || '') ? 'token' : 'relay';
      state.relayOk = false;
      state.config = null;
      state.follow = null;
      panel.setStatus('error', { token: 'Jeton manquant', refused: 'Jeton refusé', relay: 'Relais arrêté' }[kind]);
      panel.renderSetup(
        { kind, detail: kind === 'relay' ? failure.error : '' },
        {
          onRetry: async () => {
            // Le jeton a pu etre enregistre entre-temps dans les options.
            state.settings = (await call('getSettings')).data || state.settings;
            if (await refreshStatus()) showFollowUp();
          },
        },
      );
      return false;
    }
    state.relayOk = true;
    state.config = config.data;
    const mode = config.data.killSwitch
      ? 'coupe-circuit actif'
      : config.data.consignes || !config.data.autoSendEnabled
        ? 'brouillons à valider'
        : 'envoi automatique des cas simples';
    panel.setStatus(config.data.killSwitch ? 'warn' : 'ok', `Prêt · ${mode}`);
    return true;
  }

  function wirePanel() {
    panel.on('open', ensureDossiers);
    panel.on('pane', async (name) => {
      if (name !== 'dossiers') return;
      // L'onglet « Dossiers » ramene toujours au parcours de la journee.
      reportRequest += 1;
      panel.showHome();
      if (!state.follow || followIsStale()) {
        ensureDossiers();
        return;
      }
      await refreshDay();
      if (panel.activePane() === 'dossiers') renderDossiers();
    });
    panel.on('triage', () => runTriage({ manual: true }));
    panel.on('tools', showTools);
    panel.on('options', async () => {
      const res = await call('openOptions');
      if (!res.ok) panel.flash('Ouvrez les options depuis l\'icône de l\'extension');
    });
    panel.on('health', () => panel.renderHealth(adapter.health()));
    panel.on('calibrate', startCalibration);
    panel.on('history', () => showHistory({ home: false }));
    panel.on('report', showReport);
    panel.on('copyReport', copyReport);
    panel.on('killswitch', async (enabled) => {
      const res = await call('setConfig', { killSwitch: enabled });
      if (!res.ok) {
        panel.flash(`Échec : ${res.error}`);
        return;
      }
      panel.flash(enabled ? 'Coupe-circuit activé' : 'Coupe-circuit désactivé');
      refreshStatus();
    });
  }

  function showTools() {
    panel.renderTools({
      killSwitch: Boolean(state.config?.killSwitch),
      consignes: Boolean(state.config?.consignes),
      calibration: adapter.health().profile !== 'whatnot',
    });
  }

  /** Le volet « Dossiers » vient d'etre affiche : le remplir s'il est vide. */
  async function ensureDossiers() {
    if (state.scanning || state.harvesting) return;
    if (!state.relayOk) {
      if (!(await refreshStatus())) return;
    }
    if (!state.follow || followIsStale()) showFollowUp();
  }

  // Au-dela, la liste des conversations est relue d'elle-meme quand on revient
  // sur « Dossiers » : des messages ont pu arriver entre-temps.
  const FOLLOW_STALE_MS = 15 * 60 * 1000;

  /** Le releve affiche est-il trop ancien pour s'y fier ? */
  function followIsStale() {
    if (!state.follow?.readAt) return false;
    if (state.sending || state.opening || state.busy || state.harvesting || state.scanning) return false;
    return Date.now() - state.follow.readAt > FOLLOW_STALE_MS;
  }

  // ------------------------------------------------------- boucle de veille

  function signatureOf(thread) {
    const last = thread.messages[thread.messages.length - 1];
    return `${thread.threadId}|${thread.messages.length}|${last.author}|${last.text.slice(0, 80)}`;
  }

  function tick() {
    if (orphaned || state.busy || state.sending || state.opening || state.calibrating || state.harvesting) return;
    const thread = adapter.readThread();
    if (!thread || !thread.messages.length) return;

    // La conversation affichee n'est plus celle de la reponse proposee : la
    // proposition est retiree tout de suite, sans attendre une lecture stable.
    if (state.decision && thread.threadId && thread.threadId !== state.decisionThread) {
      dropDecision('cancelled');
      panel.renderIdle();
    }

    const signature = signatureOf(thread);
    if (signature === state.lastSignature) return;
    // Lecture stable seulement : deux passages identiques.
    if (signature !== state.pendingSignature) {
      state.pendingSignature = signature;
      return;
    }
    state.pendingSignature = '';
    state.lastSignature = signature;

    const last = thread.messages[thread.messages.length - 1];

    // Une reponse boutique que nous n'avons pas envoyee = un salarie a repris
    // la main dans cette conversation : on le dit au relais.
    if (last.author === 'shop') {
      if (state.decision && !isOurText(last.text)) {
        dropDecision('sent_by_human');
        panel.renderIdle('Vous avez répondu vous-même dans cette conversation.');
      }
      return;
    }

    if (state.settings?.autoTriage !== false && state.relayOk) runTriage({ manual: false, thread });
  }

  function isOurText(text) {
    if (!state.lastSentText) return false;
    const needle = state.lastSentText.slice(0, 60).trim();
    return needle.length > 10 && text.includes(needle);
  }

  /** Abandonne la proposition en cours et le dit au journal. */
  function dropDecision(status) {
    if (!state.decision) return;
    panel.clearCountdown();
    reportOutcome(state.decision.decisionId, status, state.decisionThread);
    state.decision = null;
    state.decisionThread = '';
  }

  // ----------------------------------------------------- file des dossiers

  /** Dans quel onglet range-t-on cette conversation ? */
  function tabOf(item) {
    if (item.mark?.state === 'n1') return 'n1';
    // Un dossier marque traite redevient a traiter si le client a reecrit.
    if (item.mark?.state === 'traite' && !item.mark.stale && (item.kind !== 'unread' || item.mark.keyed)) return 'done';
    // Dossier prepare par Claude a partir de l'export : sa reponse est deja ecrite.
    if (item.resume) return 'resume';
    if (['unread', 'unanswered', 'check', 'moved'].includes(item.kind)) return 'todo';
    return item.kind === 'awaiting_customer' ? 'waiting' : 'none';
  }

  function groupRows(rows) {
    const groups = { todo: [], resume: [], n1: [], done: [], waiting: [], none: [] };
    for (const item of rows) groups[tabOf(item)].push(item);
    // Les dossiers des consignes d'abord, par priorite ; puis par anciennete,
    // dans le sens choisi. A anciennete egale, l'ordre de la liste Whatnot.
    const sign = state.newestFirst ? -1 : 1;
    const order = (a, b) =>
      (a.resume?.priorite ?? 9) - (b.resume?.priorite ?? 9) ||
      sign * ((b.days ?? -1) - (a.days ?? -1)) ||
      sign * (b.rank - a.rank);
    for (const list of Object.values(groups)) list.sort(order);
    return groups;
  }

  const sameName = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase();

  /** Suivant a traiter apres `name` dans la file (le premier, si `name` n'y est pas). */
  function nextItem(name) {
    const queue = state.queues[state.queueTab] || [];
    const index = queue.findIndex((item) => sameName(item.name, name));
    // Ceux d'apres d'abord ; arrive au bout, on revient a ceux d'avant qui
    // n'ont pas ete regles (dossier saute, ou ouvert dans le desordre).
    const rest = [...queue.slice(index + 1), ...queue.slice(0, Math.max(index, 0))];
    return rest.find((item) => tabOf(item) === state.queueTab) || null;
  }

  function navFor(name) {
    const queue = state.queues[state.queueTab] || [];
    const index = queue.findIndex((item) => sameName(item.name, name));
    return {
      name,
      position: index + 1,
      total: index >= 0 ? queue.length : 0,
      hasNext: Boolean(nextItem(name)),
    };
  }

  /** Actions communes a tout ce qui s'affiche pour une conversation. */
  function threadHandlers(current, extra = {}) {
    return {
      onBack: () => showDossiers(),
      onNext: () => openNext(current.customerName),
      // Toutes les commandes du client, suivi relu a l'instant chez Whatnot.
      onOrders: async ({ refresh = false } = {}) => {
        const res = await call('customerOrders', { customerName: current.customerName, refresh });
        return res.ok ? res.data : { error: res.error || 'relais injoignable' };
      },
      onOptions: (tab) => call('openOptions', typeof tab === 'string' ? { tab } : {}),
      onMark: async (mark) => {
        if (!(await markThread(current.customerName, mark))) return;
        dropDecision('cancelled');
        noteMark(current.customerName, mark);
        panel.renderDone(
          {
            text: mark === 'n1' ? 'Dossier passé au responsable (N+1).' : 'Dossier classé comme traité.',
            hasNext: Boolean(nextItem(current.customerName)),
          },
          { onNext: () => openNext(current.customerName), onBack: () => showDossiers() },
        );
      },
      ...extra,
    };
  }

  /** Reporte une marque dans le releve affiche, sans relire la liste. */
  function noteMark(name, mark) {
    const row = state.follow?.rows.find((item) => sameName(item.name, name));
    if (!row) return;
    row.mark = mark === 'a_traiter' ? null : { state: mark, stale: false, keyed: true };
    // Marque posee pendant une lecture de la liste : elle sera reportee sur le
    // nouveau releve, qui a ete demande au relais avant elle.
    if (state.scanning) state.marksDuringScan.set(String(name).toLowerCase(), mark);
    // Une reponse vient de partir : la conversation n'est plus « non lue ».
    if (mark === 'traite' && row.kind === 'unread') row.kind = 'answered';
    renderDossiers({ activate: false, rebuildQueue: mark === 'a_traiter' });
    // Les compteurs du jour (reponses envoyees, dossiers chez le responsable)
    // viennent du relais : on les relit, puis on reaffiche.
    refreshDay().then((ok) => {
      if (ok && state.follow && !state.scanning) renderDossiers({ activate: false });
    });
  }

  function renderDossiers({ activate = true, rebuildQueue = false } = {}) {
    if (!state.follow) return;
    const groups = groupRows(state.follow.rows);
    // La file garde l'ordre du dernier releve : un dossier regle n'en sort pas,
    // « Suivant » continue donc a partir de lui (nextItem saute ce qui est fait).
    if (rebuildQueue) state.queues = { todo: groups.todo, resume: groups.resume };
    panel.renderFollowUp(
      {
        phase: 'done',
        result: {
          groups,
          seen: state.follow.seen,
          reason: state.follow.reason,
          readAt: state.follow.readAt,
          unknown: state.follow.rows.filter((item) => item.kind === 'unknown' && !item.resume && !item.mark).length,
          day: state.day,
          missingCases: state.follow.missingCases,
          missingList: state.follow.missingList,
          consignes: state.follow.consignes,
          whatnotApi: state.follow.whatnotApi,
          newestFirst: state.newestFirst,
        },
      },
      {
        onSort: () => {
          state.newestFirst = !state.newestFirst;
          renderDossiers({ rebuildQueue: true });
        },
        onRefresh: () => showFollowUp(),
        onHistory: () => showHistory({ home: true }),
        onOptions: (tab) => call('openOptions', typeof tab === 'string' ? { tab } : {}),
        onReport: () => showDayReport(),
        onOpen: openDossier,
        onMark: async (item, mark) => {
          if (!(await markThread(item.name, mark, { key: item.key }))) return;
          noteMark(item.name, mark);
          panel.flash({ traite: 'Dossier classé comme traité', n1: 'Dossier passé au responsable', a_traiter: 'Dossier remis à traiter' }[mark]);
        },
      },
      { activate },
    );
  }

  /** Relit ou en est la journee aupres du relais (dates et compteurs). */
  async function refreshDay() {
    const res = await call('day');
    if (res.ok) state.day = res.data;
    return res.ok;
  }

  // Numero de la derniere demande de rapport : une reponse en retard du relais
  // ne doit pas reafficher le rapport par-dessus ce que l'on regarde depuis.
  let reportRequest = 0;

  /** Rapport de la journee pour le responsable, a copier ou a envoyer par e-mail. */
  async function showDayReport({ withNames = true } = {}) {
    reportRequest += 1;
    const request = reportRequest;
    const handlers = {
      onBack: () => {
        reportRequest += 1;
        panel.showHome();
        showDossiers();
      },
      onNames: (value) => showDayReport({ withNames: value }),
      onOptions: (tab) => call('openOptions', typeof tab === 'string' ? { tab } : {}),
      // Copie ou e-mail : c'est la que le rapport compte comme transmis.
      onShared: async (via) => {
        await call('reportDone', { via, summary: shownSummary });
        refreshDay();
      },
    };
    // Chiffres du rapport affiche : notes au journal quand il est transmis.
    let shownSummary = null;
    panel.renderDayReport({ phase: 'loading' }, handlers);
    const rows = state.follow?.rows || [];
    const groups = groupRows(rows);
    // Les pseudos viennent de la liste affichee : le relais ne les connait pas
    // et ne les garde pas, il s'en sert pour composer le texte.
    const names = {};
    if (withNames) for (const row of rows) if (row.ref && row.name) names[row.ref] = row.name;
    const res = await call('report', { counts: { todo: groups.todo.length, resume: groups.resume.length }, names });
    // L'adresse du responsable a pu etre saisie dans les options entre-temps.
    const settings = (await call('getSettings')).data;
    if (settings) state.settings = settings;
    if (request !== reportRequest) return;
    if (!res.ok) {
      panel.renderDayReport({ phase: 'error', error: res.error || 'relais injoignable' }, handlers);
      return;
    }
    shownSummary = res.data.summary || null;
    panel.renderDayReport({ phase: 'done', ...res.data, withNames, email: state.settings?.managerEmail || '' }, handlers);
  }

  function showDossiers() {
    panel.show('dossiers');
    if (state.follow) renderDossiers();
    else ensureDossiers();
  }

  /** Attend que la conversation demandee soit affichee et stable. */
  async function waitForThread(name) {
    let previous = '';
    for (let waited = 0; waited < 6000; waited += 250) {
      await sleep(250);
      const thread = adapter.readThread();
      if (!thread || !thread.messages.length || !sameName(thread.customerName, name)) continue;
      const signature = signatureOf(thread);
      if (signature === previous) return thread;
      previous = signature;
    }
    return null;
  }

  /** Ouvre un dossier de la liste et prepare ce qu'il y a a repondre. */
  async function openDossier(item, { after = '' } = {}) {
    if (state.harvesting) {
      panel.flash('Collecte de l\'historique en cours : arrêtez-la d\'abord');
      return;
    }
    if (state.opening || state.sending) return;
    state.opening = true;
    // « Suivant » reste dans l'onglet d'ou vient ce dossier.
    const tab = tabOf(item);
    if (tab === 'todo' || tab === 'resume') state.queueTab = tab;
    dropDecision('cancelled');
    panel.renderLoading(`${after}Ouverture de ${item.name}…`);
    // Une analyse est peut-etre en cours pour la conversation precedente : on
    // la laisse finir (son resultat sera ecarte) avant d'ouvrir celle-ci.
    for (let waited = 0; state.busy && waited < 15000; waited += 150) await sleep(150);

    let thread = null;
    try {
      if (await adapter.openThreadByName(item.name, { position: item.position })) thread = await waitForThread(item.name);
    } catch {
      thread = null;
    }
    if (!thread) {
      state.opening = false;
      panel.renderMessage(
        `${after}La conversation de ${item.name} ne s'est pas ouverte. Actualisez la liste des dossiers, ou ouvrez-la à la main.`,
        'ko',
        { actions: [{ label: 'Retour aux dossiers', onclick: () => showDossiers(), primary: true }] },
      );
      return;
    }
    // La veille ne doit pas reprendre cette conversation a son compte.
    state.lastSignature = signatureOf(thread);
    state.pendingSignature = '';
    for (const row of state.follow?.rows || []) row.current = row === item;
    renderDossiers({ activate: false });

    if (item.resume) {
      const res = await call('consignesCase', caseRequest(item, thread));
      state.opening = false;
      if (res.ok) {
        presentDecision(res.data, thread);
        return;
      }
    }
    state.opening = false;
    await runTriage({ manual: true, thread });
  }

  /**
   * Demande au relais la reponse preparee d'un dossier a reprendre. Les
   * messages du client, lus a l'instant, lui servent a retrouver un numero de
   * commande ; il ne les garde pas.
   */
  function caseRequest(item, thread) {
    const text = (thread?.messages || [])
      .filter((message) => message.author === 'customer')
      .map((message) => message.text)
      .join('\n')
      .slice(-12000);
    return { name: item.name, key: item.key, age: item.ageText, text };
  }

  function openNext(fromName) {
    const next = nextItem(fromName);
    if (next) {
      openDossier(next);
      return;
    }
    showDossiers();
    panel.flash('Plus de dossier à traiter dans la liste');
  }

  // --------------------------------------------------------------- triage

  async function runTriage({ manual, thread }) {
    if (state.busy || state.sending) return;
    if (state.harvesting) {
      if (manual) panel.flash('Collecte de l\'historique en cours : arrêtez-la d\'abord');
      return;
    }
    const current = thread || adapter.readThread();
    if (!current || !current.messages.length) {
      if (manual) {
        panel.renderMessage(
          'Aucune conversation lisible. Ouvrez-en une dans la liste de gauche et revenez en bas du fil.',
          'ko',
          { actions: [{ label: 'Vérifier la lecture de la page', onclick: () => panel.renderHealth(adapter.health()) }] },
        );
        panel.expand();
      }
      return;
    }
    if (!current.threadId) {
      if (manual) panel.renderMessage('Identifiant de conversation introuvable : ouvrez la conversation en pleine page.', 'ko');
      return;
    }
    const handlers = threadHandlers(current);
    const last = current.messages[current.messages.length - 1];
    if (last.author !== 'customer') {
      if (manual) {
        panel.renderThreadNote(
          { name: current.customerName, text: 'Le dernier message de cette conversation est le vôtre : rien à proposer. Relisez l\'échange, puis classez le dossier.' },
          handlers,
          navFor(current.customerName),
        );
      }
      return;
    }

    state.busy = true;
    if (manual) panel.expand();
    panel.renderLoading();

    const res = await call('triage', {
      threadId: current.threadId,
      thread: { customerName: current.customerName, messages: current.messages },
    });
    state.busy = false;

    // Pendant l'analyse, une autre conversation a pu etre ouverte : le resultat
    // ne la concerne pas, il n'est ni affiche ni garde.
    const now = adapter.readThread();
    if (state.opening || (now?.threadId && now.threadId !== current.threadId)) {
      if (res.ok) reportOutcome(res.data.decisionId, 'cancelled', current.threadId);
      if (!state.opening) panel.renderIdle();
      return;
    }

    if (!res.ok) {
      panel.renderMessage(`Analyse impossible : ${res.error}`, 'ko', {
        actions: [{ label: 'Réessayer', onclick: () => runTriage({ manual: true }), primary: true }],
      });
      panel.expand();
      if (res.status === 401 || /fetch|network|refus|ECONN/i.test(res.error || '')) refreshStatus();
      return;
    }

    // Rien a repondre (partage de live, message vide).
    if (res.data.action === 'ignore') {
      state.decision = null;
      const text = (res.data.reasons || []).join(' ') || 'Rien à répondre.';
      // Conversation simplement parcourue : on ne deplie pas le panneau pour ca.
      if (!manual) {
        panel.renderIdle(text);
        return;
      }
      panel.renderThreadNote(
        { name: current.customerName, text },
        handlers,
        navFor(current.customerName),
      );
      return;
    }
    presentDecision(res.data, current);
  }

  /** Affiche une decision du relais et branche ses actions. */
  function presentDecision(decision, current) {
    if (state.decision && state.decision.decisionId !== decision.decisionId) dropDecision('cancelled');
    // Le suivi des colis est-il branche sur ce poste ? Le panneau le dit.
    if (decision.whatnotApi === undefined) decision.whatnotApi = Boolean(state.config?.ready?.whatnotApi);
    state.decision = decision;
    state.decisionThread = current.threadId;
    // Le fil tel qu'il est maintenant sert de reference : la veille ne doit
    // pas prendre le dernier message de la boutique, deja la quand on reprend
    // un dossier, pour une reponse qu'un salarie viendrait d'envoyer a la main.
    const shown = adapter.readThread();
    if (shown?.messages.length) {
      state.lastSignature = signatureOf(shown);
      state.pendingSignature = '';
    }

    panel.renderDecision(
      decision,
      threadHandlers(current, {
        onSend: (text, original, replyId, options) => performSend(decision, text, original, current, replyId, options),
        onCancel: ({ keepPanel = false } = {}) => {
          // L'envoi automatique est abandonne. Si le salarie a simplement choisi
          // une autre reponse, il garde la main dans le panneau.
          if (keepPanel) {
            decision.action = 'draft';
            return;
          }
          dropDecision('cancelled');
          panel.renderIdle('Envoi annulé : rien n\'est parti.');
        },
        onLink: (reference) => linkOrder(decision, reference, current),
      }),
      navFor(current.customerName),
    );

    if (decision.action === 'auto_send') {
      if (decision.autoSendDelayMs > 0) {
        panel.startCountdown(decision.autoSendDelayMs, () =>
          performSend(decision, decision.reply.text, decision.reply.text, current),
        );
      } else {
        performSend(decision, decision.reply.text, decision.reply.text, current);
      }
    }
  }

  // -------------------------------------------------------- rattachement

  /**
   * Rattache le client a une commande, puis relance l'analyse : avec une
   * commande verifiee, une reponse bloquee par « identite non confirmee » peut
   * devenir envoyable.
   */
  async function linkOrder(decision, reference, thread) {
    if (!thread.customerName) {
      panel.flash('Nom du client introuvable : calibrez l\'interface');
      return;
    }
    // On accepte un lien du dashboard colle tel quel.
    const fromUrl = String(reference).match(/\/orders\/([A-Za-z0-9_-]{8,})/);
    const res = await call('link', {
      customerName: thread.customerName,
      reference: fromUrl ? fromUrl[1] : String(reference).trim(),
    });
    if (!res.ok) {
      panel.flash(res.error || 'Rattachement impossible');
      return;
    }
    // La decision en cours est remplacee par une nouvelle analyse.
    const wasCase = decision.replyId === 'reprise';
    dropDecision('cancelled');
    panel.flash(`Commande #${res.data.order.reference} rattachée`);
    // Un dossier a reprendre garde sa reponse preparee, completee par la commande.
    const item = wasCase ? state.follow?.rows.find((row) => row.resume && sameName(row.name, thread.customerName)) : null;
    if (item) {
      const again = await call('consignesCase', caseRequest(item, adapter.readThread() || thread));
      if (again.ok) {
        presentDecision(again.data, thread);
        return;
      }
    }
    runTriage({ manual: true });
  }

  // ---------------------------------------------------------------- envoi

  /** Donnee manquante laissee par une reponse enregistree : « [numéro de suivi ?] ». */
  const GAP = /\[[^\[\]\n]{1,60} \?\]/;

  async function performSend(decision, textToSend, originalText, current, replyId, { thenNext = false } = {}) {
    // Un double clic ne doit pas envoyer deux fois.
    if (state.sending) return;
    // Pendant la collecte, les conversations defilent : un envoi partirait
    // dans la mauvaise. Rien ne s'envoie, quelle qu'en soit l'origine.
    if (state.harvesting) {
      panel.flash('Collecte de l\'historique en cours : aucun envoi');
      return;
    }
    if (state.decision !== decision) return;
    if (!textToSend?.trim()) {
      panel.flash('Rien à envoyer');
      return;
    }
    // Un texte a trous ne part jamais : ni par le bouton, ni automatiquement.
    if (GAP.test(textToSend)) {
      panel.flash('Complétez d\'abord les éléments entre crochets');
      return;
    }
    // La reponse ne part que dans la conversation pour laquelle elle a ete
    // preparee : si une autre est affichee, rien n'est envoye.
    const open = adapter.readThread();
    if (!open?.threadId) {
      // Page illisible a cet instant : on n'envoie pas, et le texte reste la.
      panel.flash('Conversation illisible pour l\'instant : rien n\'est parti, réessayez');
      return;
    }
    if (open.threadId !== current.threadId) {
      dropDecision('cancelled');
      panel.renderMessage(
        `Rien n'a été envoyé : la conversation affichée n'est plus celle de ${current.customerName || 'ce client'}. Rouvrez son dossier pour répondre.`,
        'ko',
        { actions: [{ label: 'Retour aux dossiers', onclick: () => showDossiers(), primary: true }] },
      );
      return;
    }

    state.sending = true;
    state.busy = true;
    panel.clearCountdown();
    panel.setSending(true);

    let result;
    try {
      result = await adapter.sendReply(textToSend, { expectThreadId: current.threadId });
    } catch (err) {
      result = { ok: false, error: err?.message || 'erreur inattendue' };
    } finally {
      state.busy = false;
      state.sending = false;
    }

    // Une autre conversation a ete ouverte entre le clic et l'envoi : rien
    // n'est parti, et le texte n'est pas laisse dans le champ de l'autre.
    if (result.wrongThread) {
      dropDecision('cancelled');
      // Champ vide par la page sans changement de conversation visible : dit tel
      // quel, pour ne pas envoyer chercher une conversation qui n'a pas bouge.
      const why = result.composerReset
        ? 'le champ de saisie de Whatnot a été vidé au moment de l\'envoi (conversation changée ou page rechargée)'
        : 'la conversation affichée a changé au moment de l\'envoi';
      panel.renderMessage(
        `Rien n'a été envoyé : ${why}. Rouvrez le dossier de ${current.customerName || 'ce client'} pour répondre ; si cela se reproduit, utilisez « Copier » et collez la réponse dans Whatnot.`,
        'ko',
        { actions: [{ label: 'Retour aux dossiers', onclick: () => showDossiers(), primary: true }] },
      );
      return;
    }

    if (!result.ok) {
      reportOutcome(decision.decisionId, 'failed', current.threadId, { error: result.error });
      state.decision = null;
      state.decisionThread = '';
      // Le texte n'est remis dans le champ que si c'est toujours la bonne conversation.
      const still = adapter.readThread()?.threadId === current.threadId;
      if (still) adapter.fillComposer(textToSend);
      panel.renderMessage(
        still
          ? `L'envoi n'a pas abouti (${result.error}). Le texte est dans le champ de Whatnot : regardez la conversation, puis envoyez-le vous-même s'il n'est pas parti.`
          : `L'envoi n'a pas abouti (${result.error}). Rouvrez la conversation de ${current.customerName || 'ce client'} et vérifiez si le message est parti.`,
        'ko',
        {
          actions: [
            {
              label: 'Je l\'ai envoyé moi-même',
              primary: true,
              onclick: async () => {
                if (!(await markThread(current.customerName, 'traite'))) return;
                noteMark(current.customerName, 'traite');
                panel.renderDone(
                  { text: 'Dossier classé comme traité.', hasNext: Boolean(nextItem(current.customerName)) },
                  { onNext: () => openNext(current.customerName), onBack: () => showDossiers() },
                );
              },
            },
            { label: 'Retour aux dossiers', onclick: () => showDossiers() },
          ],
        },
      );
      return;
    }

    state.lastSentText = textToSend;
    const edited = textToSend.trim() !== (originalText || '').trim();
    // Attendu : le compteur « réponses envoyées aujourd'hui » se lit juste après.
    await reportOutcome(decision.decisionId, edited ? 'sent_edited' : 'sent', current.threadId, {
      sentText: textToSend,
      replyId: replyId || decision.reply?.id || decision.replyId,
      // Sert au relais a masquer le prenom dans son journal ; il ne le garde pas.
      customerName: current.customerName,
    });
    state.decision = null;
    state.decisionThread = '';

    // Une reponse envoyee vaut « traite ». La ligne de la liste est relue une
    // fois redessinee, pour reperer plus tard un nouveau message du client.
    noteMark(current.customerName, 'traite');
    if (current.customerName) setTimeout(() => markThread(current.customerName, 'traite', { quiet: true }), 1800);
    // « Envoyer et suivant » : le dossier d'apres s'ouvre sans clic de plus.
    const next = thenNext ? nextItem(current.customerName) : null;
    if (next) {
      panel.flash('Réponse envoyée · dossier suivant');
      openDossier(next, { after: `Réponse envoyée à ${current.customerName}. ` });
      return;
    }
    panel.renderDone(
      {
        text: edited ? 'Réponse modifiée puis envoyée. Dossier traité.' : 'Réponse envoyée. Dossier traité.',
        hasNext: Boolean(nextItem(current.customerName)),
      },
      { onNext: () => openNext(current.customerName), onBack: () => showDossiers() },
    );
  }

  /**
   * Marque une conversation : « traite », « n1 » (a faire valider par le
   * responsable) ou « a_traiter ». Le relais n'en garde que l'empreinte.
   */
  async function markThread(name, mark, { key, quiet = false } = {}) {
    if (!name) {
      if (!quiet) panel.flash('Nom du client introuvable');
      return false;
    }
    const row = adapter.listThreads().find((item) => sameName(item.name, name));
    const res = await call('followMark', { name, key: key || row?.key || '', state: mark });
    if (!res.ok && !quiet) panel.flash(`Échec : ${res.error}`);
    return res.ok;
  }

  function reportOutcome(decisionId, status, threadId, extra = {}) {
    if (!decisionId) return Promise.resolve();
    return call('outcome', { decisionId, status, threadId, ...extra });
  }

  // ----------------------------------------------------- suivi des dossiers

  // Bornes du parcours : on s'arrete aux conversations trop anciennes pour
  // compter, et de toute facon a un volume raisonnable.
  const FOLLOW_MAX_ROWS = 600;
  const FOLLOW_HORIZON_DAYS = 90;
  // Conversation lue, jamais collectee, ou le client a ecrit en dernier :
  // proposee « a traiter » si elle a moins de deux semaines.
  const MOVED_MAX_DAYS = 14;

  /** Lit la liste des conversations, sans en ouvrir aucune, et range les dossiers. */
  async function showFollowUp() {
    if (state.harvesting) {
      panel.flash('Collecte de l\'historique en cours : arrêtez-la d\'abord');
      return;
    }
    if (state.scanning) return;
    const activate = () => panel.activePane() === 'dossiers';
    const retry = { onRefresh: () => showFollowUp() };
    if (!state.relayOk && !(await refreshStatus())) return;
    if (!adapter.health().detectsUnread) {
      panel.renderFollowUp({ phase: 'unavailable' }, retry, { activate: activate() });
      return;
    }
    state.scanning = true;
    state.stopScan = false;
    state.marksDuringScan.clear();
    const handlers = { onStop: () => { state.stopScan = true; } };
    panel.renderFollowUp({ phase: 'running', seen: 0 }, handlers, { activate: activate() });

    const seen = new Map();
    let consignesLoaded = false;
    let whatnotApi = false;
    let reason = 'end_of_list';
    let error = '';
    try {
      const start = adapter.threadListPosition();
      await adapter.scrollThreadListTo(0);
      let idle = 0;
      let oldStreak = 0;
      while (idle < 3) {
        if (state.stopScan) {
          reason = 'stopped';
          break;
        }
        const position = adapter.threadListPosition();
        const fresh = adapter.listThreads().filter((row) => row.name && !seen.has(row.name));
        if (fresh.length) {
          const res = await call('followLookup', {
            rows: fresh.map((row) => ({ name: row.name, key: row.key, age: row.age })),
          });
          if (!res.ok) {
            error = res.error || 'relais injoignable';
            break;
          }
          consignesLoaded = Boolean(res.data.consignes);
          whatnotApi = Boolean(res.data.whatnotApi);
          fresh.forEach((row, index) => {
            const info = res.data.rows[index] || {};
            seen.set(row.name, { name: row.name, key: row.key, unread: row.unread, ageText: row.age, position, ...info });
            oldStreak = info.listDays !== null && info.listDays > FOLLOW_HORIZON_DAYS ? oldStreak + 1 : 0;
          });
          panel.renderFollowUp({ phase: 'running', seen: seen.size }, handlers, { activate: activate() });
        }
        if (oldStreak >= 8) {
          reason = 'horizon';
          break;
        }
        if (seen.size >= FOLLOW_MAX_ROWS) {
          reason = 'max';
          break;
        }
        const moved = await adapter.scrollThreadList({ wait: 350 });
        const arrived = adapter.listThreads().some((row) => row.name && !seen.has(row.name));
        idle = arrived ? 0 : idle + (moved ? 1 : 2);
      }
      await adapter.scrollThreadListTo(start);
    } catch (err) {
      error = err.message;
    }
    state.scanning = false;
    if (error) {
      // Le relais a pu s'arreter en cours de route : l'ecran d'aide le dira.
      if (!(await refreshStatus())) return;
      panel.renderFollowUp({ phase: 'unavailable', error: `Lecture interrompue : ${error}` }, retry, { activate: activate() });
      return;
    }

    const open = adapter.readThread()?.customerName || '';
    // Le relais dit, d'apres l'apercu de chaque ligne, qui a ecrit en dernier
    // (`hint`). La liste Whatnot fait preceder VOS messages d'un « Moi : » : si
    // elle le fait bien ici (au moins une ligne le montre), une conversation
    // lue dont l'apercu est un message du client est a traiter, meme si la
    // collecte ne l'a pas encore relue.
    const prefixSeen = [...seen.values()].some((row) => row.hint === 'shop');
    const customerLast = (row) => {
      if (!prefixSeen || row.hint !== 'customer') return false;
      // Jamais collectee : seulement si elle est recente, pour ne pas faire
      // remonter d'un coup des mois de conversations closes.
      return row.known || (row.listDays !== null && row.listDays <= MOVED_MAX_DAYS);
    };
    const rows = [...seen.values()].map((row, rank) => {
      let kind = 'closed';
      if (row.unread) kind = 'unread';
      else if (!row.known || !row.unchanged) kind = customerLast(row) ? 'moved' : 'unknown';
      else if (row.status === 'awaiting_shop') kind = 'unanswered';
      else if (row.status === 'awaiting_customer') kind = 'awaiting_customer';
      else if (row.check) kind = 'check';
      else if (row.status === 'answered') kind = 'answered';
      return {
        ...row,
        kind,
        days: ['unread', 'unknown', 'moved'].includes(kind) ? row.listDays : row.ageDays,
        // Rang dans la liste Whatnot : 0 pour la conversation la plus recente.
        rank,
        current: sameName(row.name, open),
      };
    });
    // Dossiers des consignes absents de la liste lue : on les montre quand
    // meme (sujet et priorite), pour qu'aucun ne disparaisse en silence.
    let missingList = [];
    if (consignesLoaded) {
      const res = await call('consignes');
      if (res.ok && res.data.loaded) {
        const found = new Set(rows.filter((row) => row.resume).map((row) => row.ref));
        missingList = (res.data.caseList || [])
          .filter((c) => !found.has(c.conversation) && c.mark !== 'traite')
          .map((c) => ({ priorite: c.priorite, sujet: c.sujet, ref: c.conversation, collected: c.collected }));
      }
    }
    // Un dossier classe pendant la lecture garde sa marque : le relais avait
    // repondu pour sa ligne avant qu'elle soit posee.
    for (const row of rows) {
      const mark = state.marksDuringScan.get(String(row.name).toLowerCase());
      if (mark) row.mark = mark === 'a_traiter' ? null : { state: mark, stale: false, keyed: true };
    }
    state.marksDuringScan.clear();
    state.follow = { rows, seen: seen.size, reason, readAt: Date.now(), missingCases: missingList.length, missingList, consignes: consignesLoaded, whatnotApi };
    await refreshDay();
    renderDossiers({ activate: activate(), rebuildQueue: true });
  }

  // ------------------------------------------------- rapport de structure

  async function copyReport(report) {
    try {
      await navigator.clipboard.writeText(report);
      return true;
    } catch {
      // Presse-papiers refuse (page sans focus, permission) : le texte reste
      // selectionnable dans le panneau.
      return document.execCommand?.('copy') || false;
    }
  }

  async function showReport() {
    const report = adapter.structureReport();
    panel.renderReport(report, false);
    const copied = await copyReport(report);
    if (copied) panel.renderReport(report, true);
  }

  // ----------------------------------------------------------- historique

  const HARVEST_OUTCOMES = {
    window: 'Collecte terminée : la fin de la période demandée est atteinte.',
    end_of_list: 'Collecte terminée : toute la liste des conversations a été parcourue.',
    max: 'Collecte arrêtée au volume demandé. Relancez-la pour aller plus loin : elle reprend où elle s\'est arrêtée.',
    stopped: 'Collecte arrêtée. Ce qui a été lu est enregistré ; elle reprendra où elle s\'est arrêtée.',
    guard: 'Collecte interrompue : la liste des conversations se réécrit en boucle. Ce qui a été lu est enregistré.',
  };

  /** Ecran d'accueil de la collecte, avec un essai de lecture sur la conversation ouverte. */
  // La mise a jour de l'historique a-t-elle ete demandee depuis « Ma journée » ?
  let historyFromHome = false;
  const historyHome = () => {
    panel.showHome();
    showDossiers();
  };

  async function showHistory({ error, home } = {}) {
    if (state.harvesting) return;
    if (typeof home === 'boolean') historyFromHome = home;
    if (!harvest) {
      panel.renderMessage('Collecteur indisponible : rechargez l\'extension.', 'ko', { pane: 'outils' });
      return;
    }
    const status = await call('historyStatus');
    if (!status.ok) {
      panel.renderMessage(`Le relais ne répond pas : ${status.error}`, 'ko', { pane: 'outils' });
      panel.expand();
      refreshStatus();
      return;
    }
    let preview = null;
    const raw = adapter.readThreadRaw();
    if (raw) {
      const res = await call('historyPreview', {
        rows: raw.rows,
        listAge: raw.listAge || '',
        harvestedAt: new Date().toISOString(),
      });
      if (res.ok) preview = res.data;
    }
    panel.renderHarvest(
      { phase: 'idle', home: historyFromHome, status: status.data, preview, error, skipsUnread: Boolean(adapter.health().detectsUnread) },
      {
        onHome: historyHome,
        onStart: startHarvest,
        onReset: async () => {
          if (!window.confirm('Effacer toutes les conversations collectées ? Rien n\'est modifié dans Whatnot.')) return;
          const res = await call('historyReset');
          if (!res.ok) panel.flash(`Échec : ${res.error}`);
          showHistory();
        },
      },
    );
  }

  async function startHarvest({ months, maxThreads }) {
    if (state.harvesting || state.busy || state.scanning) return;
    // Une decision en attente (compte a rebours d'envoi compris) est abandonnee :
    // elle concernait une conversation que la collecte va quitter.
    dropDecision('cancelled');
    panel.renderIdle();
    state.harvesting = true;
    panel.renderHarvest(
      { phase: 'running', stats: { read: 0, messages: 0 }, note: 'démarrage…' },
      { onStop: () => harvest.stop() },
    );

    const result = await harvest.run({
      months,
      maxThreads,
      call,
      onProgress: ({ stats, note }) =>
        panel.renderHarvest({ phase: 'running', stats, note }, { onStop: () => harvest.stop() }),
    });

    // La conversation restee affichee est ancienne : on la tient pour deja vue,
    // sinon la veille l'analyserait (et pourrait y repondre) des la reprise.
    const open = adapter.readThread();
    state.lastSignature = open && open.messages.length ? signatureOf(open) : '';
    state.pendingSignature = '';
    state.harvesting = false;
    // Le releve des dossiers date d'avant la collecte : il sera refait.
    state.follow = null;
    state.queues = { todo: [], resume: [] };
    panel.setTodoCount(null);

    await call('historyDone', {
      reason: result.error ? 'error' : result.reason,
      read: result.stats?.read,
      saved: result.stats?.saved,
      alreadyKnown: result.stats?.alreadyKnown,
      unread: result.stats?.unread,
    });
    const status = await call('historyStatus');
    panel.renderHarvest(
      {
        phase: 'done',
        stats: result.stats,
        status: status.ok ? status.data : null,
        outcome: HARVEST_OUTCOMES[result.reason] || 'Collecte terminée.',
        error: result.error,
        home: historyFromHome,
      },
      { onBack: () => showHistory(), onDossiers: historyHome, onHome: historyHome },
    );
  }

  // ---------------------------------------------------------- calibration

  const CALIBRATION_STEPS = [
    {
      field: 'messageList',
      instruction:
        'Cliquez sur la zone qui contient la liste des messages de la conversation (le cadre scrollable, pas une bulle).',
    },
    {
      field: 'outgoingMessage',
      instruction:
        'Cliquez sur une bulle de message envoyé par VOTRE boutique. Cela permet de distinguer vos messages de ceux du client.',
    },
    {
      field: 'composer',
      instruction: 'Cliquez sur le champ de saisie où vous tapez vos réponses.',
    },
    {
      field: 'sendButton',
      instruction: 'Cliquez sur le bouton qui envoie le message.',
    },
    {
      field: 'customerName',
      instruction: 'Cliquez sur le nom du client affiché en haut de la conversation.',
    },
    {
      field: 'threadList',
      instruction:
        'Cliquez sur une conversation dans la LISTE des conversations (n\'importe laquelle). Sert uniquement à la collecte de l\'historique ; vous pouvez passer cette étape.',
    },
  ];

  async function startCalibration() {
    state.calibrating = true;
    const selectors = { ...(state.settings?.selectors || {}) };
    let signature = state.settings?.outgoingSignature || null;

    for (let i = 0; i < CALIBRATION_STEPS.length; i += 1) {
      const step = CALIBRATION_STEPS[i];
      const picked = await pickStep(step, i + 1, CALIBRATION_STEPS.length);
      if (picked === null) continue; // etape passee
      if (step.field === 'outgoingMessage') signature = picked.signature;
      else selectors[step.field] = picked.selector;
    }

    state.calibrating = false;
    adapter.setCalibration({ selectors, signature });
    const saved = await call('setSettings', { selectors, outgoingSignature: signature });
    state.settings = saved.data || state.settings;
    state.lastSignature = '';
    state.pendingSignature = '';
    panel.renderHealth(adapter.health());
    panel.flash('Calibration enregistrée');
  }

  function pickStep(step, index, total) {
    return new Promise((resolve) => {
      panel.renderCalibration(index, total, step.instruction, () => {
        adapter.stopPicker();
        resolve(null);
      });
      adapter.startPicker(step.field, (result) => resolve(result));
    });
  }

  boot();
})();
