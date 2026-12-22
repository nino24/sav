/**
 * Orchestration cote page.
 *
 * Enchainement : detection d'un nouveau message client -> lecture du fil ->
 * triage par le relais -> affichage -> envoi (automatique ou valide) -> compte
 * rendu au journal d'audit.
 *
 * Deux precautions structurent ce fichier :
 *  - on ne declenche un triage que si le DERNIER message est du client, jamais
 *    apres une reponse de la boutique ;
 *  - toute reponse de la boutique qui n'est pas la notre est signalee au relais
 *    comme reprise humaine, ce qui suspend l'automatique sur ce fil.
 */

(() => {
  const panel = window.SAV_PANEL;
  const adapter = window.SAV_ADAPTER;
  const harvest = window.SAV_HARVEST;
  if (!panel || !adapter) return;

  const POLL_MS = 1500;

  const state = {
    settings: null,
    lastSignature: '',
    decision: null,
    lastSentText: '',
    busy: false,
    calibrating: false,
    // Collecte de l'historique en cours : ni analyse ni envoi automatiques.
    harvesting: false,
    // Parcours de la liste pour le suivi des dossiers (aucune ouverture).
    scanning: false,
    stopScan: false,
  };

  // ------------------------------------------------------------ transport

  function call(action, payload) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ action, payload }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: 'Aucune réponse du service worker' });
      });
    });
  }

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

  async function refreshStatus() {
    const health = await call('health');
    if (!health.ok) {
      panel.setStatus('error', `Relais injoignable — ${health.error || 'vérifiez qu\'il tourne'}`);
      return false;
    }
    const config = await call('getConfig');
    if (config.ok) {
      panel.setKillSwitch(config.data.killSwitch);
      const mode = config.data.killSwitch
        ? 'coupe-circuit actif'
        : config.data.consignes
          ? 'consignes chargées, brouillons seulement'
          : config.data.autoSendEnabled
            ? 'envoi auto actif'
            : 'brouillons seulement';
      panel.setStatus(config.data.killSwitch ? 'warn' : 'ok', `Relais connecté — ${mode}`);
    } else {
      panel.setStatus('warn', `Relais connecté, configuration illisible (${config.error})`);
    }
    return true;
  }

  function wirePanel() {
    panel.on('triage', () => runTriage({ manual: true }));
    panel.on('health', () => panel.renderHealth(adapter.health()));
    panel.on('calibrate', startCalibration);
    panel.on('history', showHistory);
    panel.on('followup', showFollowUp);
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

  // ------------------------------------------------------- boucle de veille

  function signatureOf(thread) {
    const last = thread.messages[thread.messages.length - 1];
    return `${thread.threadId}|${thread.messages.length}|${last.author}|${last.text.slice(0, 80)}`;
  }

  function tick() {
    if (state.busy || state.calibrating || state.harvesting) return;
    const thread = adapter.readThread();
    if (!thread) return;

    const signature = signatureOf(thread);
    if (signature === state.lastSignature) return;
    state.lastSignature = signature;

    const last = thread.messages[thread.messages.length - 1];

    // Une reponse boutique que nous n'avons pas envoyee = un salarie a repris
    // la main : on le dit au relais pour couper l'automatique sur ce fil.
    if (last.author === 'shop') {
      if (state.decision && !isOurText(last.text)) {
        reportOutcome(state.decision.decisionId, 'sent_by_human', thread.threadId);
        state.decision = null;
      }
      return;
    }

    if (state.settings?.autoTriage !== false) runTriage({ manual: false, thread });
  }

  function isOurText(text) {
    if (!state.lastSentText) return false;
    const needle = state.lastSentText.slice(0, 60).trim();
    return needle.length > 10 && text.includes(needle);
  }

  // --------------------------------------------------------------- triage

  async function runTriage({ manual, thread }) {
    if (state.busy) return;
    if (state.harvesting) {
      if (manual) panel.flash('Collecte de l\'historique en cours : arrêtez-la d\'abord');
      return;
    }
    const current = thread || adapter.readThread();
    if (!current) {
      if (manual) {
        panel.renderMessage(
          'Impossible de lire la conversation. Ouvrez-en une et revenez en bas du fil ; si cela persiste, voyez « Diagnostic ».',
          'ko',
        );
        panel.expand();
      }
      return;
    }
    if (!current.threadId) {
      panel.renderMessage(
        'Identifiant de conversation introuvable : ouvrez la conversation en pleine page.',
        'ko',
      );
      return;
    }
    const last = current.messages[current.messages.length - 1];
    if (last.author !== 'customer') {
      if (manual) panel.renderMessage('Le dernier message n\'est pas du client.', 'muted');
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

    if (!res.ok) {
      panel.renderMessage(`Triage impossible : ${res.error}`, 'ko');
      panel.expand();
      return;
    }

    // Rien a repondre (partage de live, dernier mot a la boutique).
    if (res.data.action === 'ignore') {
      state.decision = null;
      if (manual) panel.renderMessage((res.data.reasons || []).join(' ') || 'Rien à répondre.', 'muted');
      return;
    }
    presentDecision(res.data, current);
  }

  /** Affiche une decision du relais et branche ses actions. */
  function presentDecision(decision, current) {
    state.decision = decision;
    // Le fil tel qu'il est maintenant sert de reference : la veille ne doit
    // pas prendre le dernier message de la boutique, deja la quand on reprend
    // un dossier, pour une reponse qu'un salarie viendrait d'envoyer a la main.
    const shown = adapter.readThread();
    if (shown?.messages.length) state.lastSignature = signatureOf(shown);

    panel.renderDecision(decision, {
      onMark: async (mark) => {
        const done = await markThread(current.customerName, mark);
        if (!done) return;
        reportOutcome(decision.decisionId, 'cancelled', current.threadId);
        state.decision = null;
        panel.renderMessage(mark === 'n1' ? 'Dossier passé au responsable (N+1).' : 'Dossier marqué traité.', 'ok');
      },
      onSend: (text, original, replyId) =>
        performSend(decision, text, original, current.threadId, replyId),
      onCancel: ({ keepPanel = false } = {}) => {
        // L'envoi automatique est abandonne. Si le salarie a simplement choisi
        // une autre reponse, il garde la main dans le panneau.
        if (keepPanel) {
          decision.action = 'draft';
          return;
        }
        reportOutcome(decision.decisionId, 'cancelled', current.threadId);
        panel.renderMessage('Envoi annulé. La réponse reste dans le champ pour édition.', 'muted');
        adapter.fillComposer(decision.reply?.text || decision.draft || '');
        state.decision = null;
      },
      onLink: (reference) => linkOrder(decision, reference, current),
      onIgnore: () => {
        reportOutcome(decision.decisionId, 'cancelled', current.threadId);
        panel.renderMessage('Conversation laissée de côté.', 'muted');
        state.decision = null;
      },
    });

    if (decision.action === 'auto_send') {
      if (decision.autoSendDelayMs > 0) {
        panel.startCountdown(decision.autoSendDelayMs, () =>
          performSend(decision, decision.reply.text, decision.reply.text, current.threadId),
        );
      } else {
        performSend(decision, decision.reply.text, decision.reply.text, current.threadId);
      }
    } else if (decision.action === 'escalate') {
      panel.expand();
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
    reportOutcome(decision.decisionId, 'cancelled', thread.threadId);
    state.decision = null;
    panel.flash(`Commande #${res.data.order.reference} rattachée`);
    runTriage({ manual: true });
  }

  // ---------------------------------------------------------------- envoi

  /** Donnee manquante laissee par une reponse enregistree : « [numéro de suivi ?] ». */
  const GAP = /\[[^\[\]\n]{1,60} \?\]/;

  async function performSend(decision, textToSend, originalText, threadId, replyId) {
    // Pendant la collecte, les conversations defilent : un envoi partirait
    // dans la mauvaise. Rien ne s'envoie, quelle qu'en soit l'origine.
    if (state.harvesting) {
      panel.flash('Collecte de l\'historique en cours : aucun envoi');
      return;
    }
    if (!textToSend?.trim()) {
      panel.flash('Rien à envoyer');
      return;
    }
    // Un texte a trous ne part jamais : ni par le bouton, ni automatiquement.
    if (GAP.test(textToSend)) {
      panel.flash('Complétez d\'abord les éléments entre crochets');
      return;
    }
    state.busy = true;
    panel.clearCountdown();

    const result = await adapter.sendReply(textToSend);
    state.busy = false;

    if (!result.ok) {
      panel.renderMessage(
        `Envoi échoué : ${result.error}. Le texte est dans le champ, envoyez-le manuellement.`,
        'ko',
      );
      adapter.fillComposer(textToSend);
      reportOutcome(decision.decisionId, 'failed', threadId, { error: result.error });
      return;
    }

    state.lastSentText = textToSend;
    const edited = textToSend.trim() !== (originalText || '').trim();
    reportOutcome(decision.decisionId, edited ? 'sent_edited' : 'sent', threadId, {
      sentText: textToSend,
      replyId: replyId || decision.reply?.id || decision.replyId,
    });
    panel.renderMessage(
      edited ? 'Réponse modifiée puis envoyée.' : 'Réponse envoyée.',
      'ok',
    );
    state.decision = null;
    refreshStatus();
    // Une reponse envoyee vaut « traite » ; la ligne de la liste est relue une
    // fois redessinee, pour reperer plus tard un nouveau message du client.
    const title = adapter.readThread()?.customerName;
    if (title) setTimeout(() => markThread(title, 'traite', { quiet: true }), 1800);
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
    const row = adapter.listThreads().find((item) => item.name && item.name.toLowerCase() === String(name).toLowerCase());
    const res = await call('followMark', { name, key: key || row?.key || '', state: mark });
    if (!res.ok && !quiet) panel.flash(`Échec : ${res.error}`);
    return res.ok;
  }

  function reportOutcome(decisionId, status, threadId, extra = {}) {
    if (!decisionId) return;
    call('outcome', { decisionId, status, threadId, ...extra });
  }

  // ----------------------------------------------------- suivi des dossiers
  //
  // Parcourt la liste des conversations SANS en ouvrir aucune, et demande au
  // relais l'etat de chacune d'apres l'historique collecte. Les pseudos restent
  // dans cette page : le relais s'en sert pour retrouver une empreinte et ne
  // les ecrit pas.

  const FOLLOW_MAX_ROWS = 600;
  const FOLLOW_HORIZON_DAYS = 90;

  async function showFollowUp() {
    if (state.harvesting) {
      panel.flash('Collecte de l\'historique en cours : arrêtez-la d\'abord');
      return;
    }
    if (state.scanning) return;
    if (!adapter.health().detectsUnread) {
      panel.renderFollowUp({ phase: 'unavailable', error: 'Le suivi fonctionne sur la messagerie Whatnot (tableau de bord vendeur, « Messages »).' });
      return;
    }
    state.scanning = true;
    state.stopScan = false;
    const handlers = { onStop: () => { state.stopScan = true; } };
    panel.renderFollowUp({ phase: 'running', seen: 0 }, handlers);

    const seen = new Map();
    let consignesLoaded = false;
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
            error = `Relais injoignable : ${res.error}`;
            break;
          }
          consignesLoaded = Boolean(res.data.consignes);
          fresh.forEach((row, index) => {
            const info = res.data.rows[index] || {};
            seen.set(row.name, { name: row.name, key: row.key, unread: row.unread, ageText: row.age, position, ...info });
            oldStreak = info.listDays !== null && info.listDays > FOLLOW_HORIZON_DAYS ? oldStreak + 1 : 0;
          });
          panel.renderFollowUp({ phase: 'running', seen: seen.size }, handlers);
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
      panel.renderFollowUp({ phase: 'unavailable', error });
      return;
    }

    const rows = [...seen.values()].map((row) => {
      let kind = 'closed';
      if (row.unread) kind = 'unread';
      else if (!row.known || !row.unchanged) kind = 'unknown';
      else if (row.status === 'awaiting_shop') kind = 'unanswered';
      else if (row.status === 'awaiting_customer') kind = 'awaiting_customer';
      else if (row.check) kind = 'check';
      return { ...row, kind, days: kind === 'unread' || kind === 'unknown' ? row.listDays : row.ageDays };
    });
    const view = { phase: 'done', result: { rows, seen: seen.size, reason, missingCases: 0 } };
    if (consignesLoaded) {
      const res = await call('consignes');
      if (res.ok && res.data.loaded) {
        const found = new Set(rows.filter((row) => row.resume).map((row) => row.ref));
        view.result.missingCases = (res.data.caseList || []).filter((c) => !found.has(c.conversation) && c.mark !== 'traite').length;
      }
    }
    const actions = {
      onRefresh: showFollowUp,
      onHistory: showHistory,
      onOpen: (item) => openFromList(item),
      onPrepare: async (item) => {
        if (!(await openFromList(item))) return;
        const current = adapter.readThread();
        const res = await call('consignesCase', { name: item.name, key: item.key, age: item.ageText });
        if (!res.ok) {
          panel.flash(res.error || 'Dossier introuvable');
          return;
        }
        presentDecision(res.data, { threadId: current?.threadId || `name:${item.name}`, customerName: item.name });
      },
      onMark: async (item, mark) => {
        if (!(await markThread(item.name, mark, { key: item.key }))) return;
        item.mark = mark === 'a_traiter' ? null : { state: mark, stale: false, keyed: true };
        panel.renderFollowUp(view, actions);
      },
    };
    panel.renderFollowUp(view, actions);
  }

  async function openFromList(item) {
    panel.flash(`Ouverture de ${item.name}…`);
    const opened = await adapter.openThreadByName(item.name, { position: item.position });
    if (!opened) panel.flash('Conversation introuvable dans la liste : actualisez');
    return opened;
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
  async function showHistory({ error } = {}) {
    if (state.harvesting) return;
    if (!harvest) {
      panel.renderMessage('Collecteur indisponible : rechargez l\'extension.', 'ko');
      return;
    }
    const status = await call('historyStatus');
    if (!status.ok) {
      panel.renderMessage(`Relais injoignable : ${status.error}`, 'ko');
      panel.expand();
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
      { phase: 'idle', status: status.data, preview, error, skipsUnread: Boolean(adapter.health().detectsUnread) },
      {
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
    panel.clearCountdown();
    if (state.decision) {
      reportOutcome(state.decision.decisionId, 'cancelled', '');
      state.decision = null;
    }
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
    state.lastSignature = open ? signatureOf(open) : '';
    state.harvesting = false;

    const status = await call('historyStatus');
    panel.renderHarvest(
      {
        phase: 'done',
        stats: result.stats,
        status: status.ok ? status.data : null,
        outcome: HARVEST_OUTCOMES[result.reason] || 'Collecte terminée.',
        error: result.error,
      },
      { onBack: () => showHistory() },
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
