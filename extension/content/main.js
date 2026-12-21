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
  if (!panel || !adapter) return;

  const POLL_MS = 1500;

  const state = {
    settings: null,
    lastSignature: '',
    decision: null,
    lastSentText: '',
    busy: false,
    calibrating: false,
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
    if (state.busy || state.calibrating) return;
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
    const current = thread || adapter.readThread();
    if (!current) {
      if (manual) {
        panel.renderMessage(
          'Impossible de lire la conversation. Lancez « Calibrer l\'interface ».',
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

    const decision = res.data;
    state.decision = decision;

    panel.renderDecision(decision, {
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
  }

  function reportOutcome(decisionId, status, threadId, extra = {}) {
    if (!decisionId) return;
    call('outcome', { decisionId, status, threadId, ...extra });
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
