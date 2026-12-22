/**
 * Panneau lateral injecte dans le dashboard Whatnot.
 *
 * Il n'affiche jamais une reponse sans dire *pourquoi* elle est proposee ainsi :
 * l'intention detectee, la confiance, et — quand l'envoi automatique est bloque
 * — la liste exacte des garde-fous qui ont declenche. C'est ce qui permet au
 * salarie de faire confiance a l'outil, et de reperer un reglage trop strict.
 *
 * Expose `window.SAV_PANEL`.
 */

(() => {
  const ACTION_LABELS = {
    auto_send: { text: 'Envoi automatique', cls: 'sav-badge-auto' },
    draft: { text: 'À valider', cls: 'sav-badge-draft' },
    escalate: { text: 'Escalade', cls: 'sav-badge-escalate' },
  };

  const listeners = {};
  let root = null;
  let els = {};
  let countdownTimer = null;

  function emit(event, payload) {
    (listeners[event] || []).forEach((fn) => fn(payload));
  }

  function on(event, fn) {
    listeners[event] = listeners[event] || [];
    listeners[event].push(fn);
  }

  function h(tag, props = {}, children = []) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props)) {
      // Un attribut absent se note null/false : on ne le pose pas du tout.
      // (setAttribute('disabled', null) desactiverait le bouton.)
      if (value === null || value === undefined || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
      else el.setAttribute(key, value);
    }
    for (const child of [].concat(children)) {
      if (child) el.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return el;
  }

  function mount() {
    if (root) return root;

    root = h('div', { class: 'sav-panel sav-collapsed' });

    const toggle = h('button', {
      class: 'sav-toggle',
      title: 'Assistant SAV',
      onclick: () => root.classList.toggle('sav-collapsed'),
      text: 'SAV',
    });

    els.statusDot = h('span', { class: 'sav-dot sav-dot-unknown' });
    els.statusText = h('span', { class: 'sav-status-text', text: 'Relais non contacté' });

    const header = h('div', { class: 'sav-header' }, [
      els.statusDot,
      els.statusText,
      h('button', {
        class: 'sav-icon-btn',
        title: 'Réduire',
        text: '×',
        onclick: () => root.classList.add('sav-collapsed'),
      }),
    ]);

    els.killSwitch = h('input', { type: 'checkbox', id: 'sav-kill' });
    els.killSwitch.addEventListener('change', () =>
      emit('killswitch', els.killSwitch.checked),
    );

    const controls = h('div', { class: 'sav-controls' }, [
      h('button', {
        class: 'sav-btn sav-btn-primary',
        text: 'Analyser la conversation',
        onclick: () => emit('triage'),
      }),
      h('label', { class: 'sav-switch', for: 'sav-kill' }, [
        els.killSwitch,
        h('span', { text: 'Coupe-circuit' }),
      ]),
    ]);

    els.body = h('div', { class: 'sav-body' }, [
      h('p', { class: 'sav-muted', text: 'Ouvrez une conversation puis lancez l\'analyse.' }),
    ]);

    els.footer = h('div', { class: 'sav-footer' }, [
      h('button', {
        class: 'sav-link',
        text: 'Calibrer l\'interface',
        onclick: () => emit('calibrate'),
      }),
      h('button', {
        class: 'sav-link',
        text: 'Diagnostic',
        onclick: () => emit('health'),
      }),
      h('button', {
        class: 'sav-link',
        text: 'Historique',
        onclick: () => emit('history'),
      }),
      h('button', {
        class: 'sav-link',
        text: 'Traiter',
        onclick: () => emit('followup'),
      }),
    ]);

    root.append(toggle, header, controls, els.body, els.footer);
    document.body.appendChild(root);
    return root;
  }

  function setStatus(state, message) {
    if (!els.statusDot) return;
    els.statusDot.className = `sav-dot sav-dot-${state}`;
    els.statusText.textContent = message;
  }

  function setKillSwitch(enabled) {
    if (els.killSwitch) els.killSwitch.checked = Boolean(enabled);
  }

  function expand() {
    root?.classList.remove('sav-collapsed');
  }

  function renderLoading(message = 'Analyse en cours…') {
    clearCountdown();
    els.body.replaceChildren(h('p', { class: 'sav-muted', text: message }));
  }

  function renderMessage(message, kind = 'muted') {
    clearCountdown();
    els.body.replaceChildren(h('p', { class: `sav-${kind}`, text: message }));
  }

  /**
   * Affiche une decision.
   * @param {object} decision reponse du relais
   * @param {{onSend: Function, onCancel: Function, onIgnore: Function}} handlers
   */
  function renderDecision(decision, handlers) {
    clearCountdown();
    let badge = ACTION_LABELS[decision.action] || ACTION_LABELS.draft;
    // Avec les consignes de la boutique : rien ne part seul, et « humain »
    // veut dire qu'une personne verifie et decide.
    if (decision.playbook) {
      badge =
        decision.playbook.mode === 'humain'
          ? { text: 'Une personne décide', cls: 'sav-badge-escalate' }
          : { text: 'Brouillon à valider', cls: 'sav-badge-draft' };
    }
    const nodes = [];

    nodes.push(
      h('div', { class: 'sav-row' }, [
        h('span', { class: `sav-badge ${badge.cls}`, text: badge.text }),
        h('span', { class: 'sav-intent', text: decision.intentLabel || decision.intent }),
        decision.classification
          ? h('span', {
              class: 'sav-confidence',
              title: 'Confiance de classification',
              text: `${Math.round(decision.classification.confidence * 100)} %`,
            })
          : null,
      ]),
    );

    if (decision.classification?.summary) {
      nodes.push(h('p', { class: 'sav-summary', text: decision.classification.summary }));
    }

    // Commande rapprochee, ou de quoi la rapprocher. C'est la que se voit
    // l'apport de l'API Whatnot : etat reel du colis et numero de suivi.
    nodes.push(renderOrderBlock(decision, handlers));

    if (decision.alerts?.length) {
      nodes.push(
        h('div', { class: 'sav-alerts' }, [
          h('div', { class: 'sav-reasons-title', text: 'Attention' }),
          h('ul', {}, decision.alerts.map((a) => h('li', { text: a }))),
        ]),
      );
    }

    if (decision.reasons?.length) {
      nodes.push(
        h('div', { class: 'sav-reasons' }, [
          h('div', {
            class: 'sav-reasons-title',
            text: decision.playbook
              ? 'Ce que l\'outil a compris'
              : decision.action === 'escalate'
                ? 'Motifs d\'escalade'
                : 'Pourquoi cette réponse n\'est pas envoyée seule',
          }),
          h(
            'ul',
            {},
            decision.reasons.map((r) => h('li', { text: r })),
          ),
        ]),
      );
    }

    if (decision.missingInformation?.length) {
      nodes.push(
        h('div', { class: 'sav-missing' }, [
          h('div', { class: 'sav-reasons-title', text: decision.playbook ? 'Avant d\'envoyer' : 'Informations à récupérer' }),
          h(
            'ul',
            {},
            decision.missingInformation.map((r) => h('li', { text: r })),
          ),
        ]),
      );
    }

    // ---- reponse : bibliotheque de reponses enregistrees + redaction du modele
    const library = decision.library || [];
    const options = library.map((entry) => ({ ...entry, kind: 'library' }));
    if (decision.aiDraft) {
      options.push({ id: 'ai', title: 'Rédaction IA (à relire)', text: decision.aiDraft, missing: [], kind: 'ai' });
    }

    const initialText = decision.reply?.text || decision.draft || '';
    const initialId =
      decision.reply?.id || decision.replyId || (decision.draftSource === 'ai' ? 'ai' : '');
    // Etat de la reponse affichee : sert a dire au journal quel texte a servi et
    // s'il a ete retouche.
    const current = { id: initialId, original: initialText };

    els.textarea = h('textarea', { class: 'sav-textarea', rows: '10' });
    els.textarea.value = initialText;
    const gapNote = h('div', { class: 'sav-gap-note' });

    // Relecture : formules a eviter et fautes frequentes, signalees pendant la
    // saisie. Ce sont des avertissements, la decision reste au salarie.
    const lintNote = h('ul', { class: 'sav-lint' });
    const lintRules = (decision.lint || []).flatMap((rule) => {
      try {
        return [{ test: new RegExp(rule.source, rule.flags), message: rule.message }];
      } catch {
        return [];
      }
    });
    const condNote = h('div', { class: 'sav-cond-note' });
    const refreshGaps = () => {
      const gaps = [...els.textarea.value.matchAll(/\[([^\[\]\n]{1,60}) \?\]/g)].map((m) => m[1]);
      gapNote.textContent = gaps.length ? `À compléter avant envoi : ${[...new Set(gaps)].join(', ')}` : '';
      gapNote.style.display = gaps.length ? '' : 'none';
      const warnings = lintRules.filter((rule) => rule.test.test(els.textarea.value)).map((rule) => rule.message);
      lintNote.replaceChildren(...warnings.map((w) => h('li', { text: w })));
      lintNote.style.display = warnings.length ? '' : 'none';
    };
    els.textarea.addEventListener('input', refreshGaps);

    if (options.length) {
      const select = h('select', { class: 'sav-select', title: 'Réponses enregistrées' });
      if (!options.some((o) => o.id === initialId)) {
        select.appendChild(h('option', { value: '', text: initialText ? 'Réponse proposée' : 'Choisir une réponse…' }));
      }
      for (const option of options) {
        const label = `${option.suggested ? '★ ' : ''}${option.title}`;
        select.appendChild(h('option', { value: option.id, text: label }));
      }
      select.value = options.some((o) => o.id === initialId) ? initialId : '';
      select.addEventListener('change', () => {
        const chosen = options.find((o) => o.id === select.value);
        if (!chosen) return;
        // Choisir une autre reponse pendant le compte a rebours l'interrompt :
        // ce qui partirait ne serait plus ce que la politique a valide.
        if (countdownTimer) {
          clearCountdown();
          handlers.onCancel?.({ keepPanel: true });
        }
        els.textarea.value = chosen.text;
        current.id = chosen.id;
        current.original = chosen.text;
        // Message choisi a la main : rappeler ce qu'il suppose verifie.
        condNote.textContent = chosen.condition ? `À vérifier pour ce message : ${chosen.condition}` : '';
        condNote.style.display = chosen.condition ? '' : 'none';
        refreshGaps();
      });
      nodes.push(
        h('div', { class: 'sav-reply-picker' }, [
          h('span', { class: 'sav-reasons-title', text: 'Réponse' }),
          select,
        ]),
      );
    }

    condNote.style.display = 'none';
    nodes.push(condNote, els.textarea, gapNote, lintNote);
    const send = () => handlers.onSend?.(els.textarea.value, current.original, current.id);

    if (decision.action === 'auto_send' && decision.autoSendDelayMs > 0) {
      els.countdown = h('div', { class: 'sav-countdown' }, [
        h('div', { class: 'sav-countdown-bar' }),
        h('span', { class: 'sav-countdown-label', text: '' }),
      ]);
      nodes.push(els.countdown);
      nodes.push(
        h('div', { class: 'sav-actions' }, [
          h('button', {
            class: 'sav-btn sav-btn-danger',
            text: 'Annuler l\'envoi',
            onclick: () => {
              clearCountdown();
              handlers.onCancel?.();
            },
          }),
          h('button', {
            class: 'sav-btn',
            text: 'Envoyer maintenant',
            onclick: () => {
              clearCountdown();
              send();
            },
          }),
        ]),
      );
    } else {
      const nothing = !initialText && options.length === 0;
      nodes.push(
        h('div', { class: 'sav-actions' }, [
          h('button', {
            class: 'sav-btn sav-btn-primary',
            text: nothing ? 'Rien à envoyer' : 'Envoyer',
            disabled: nothing ? 'disabled' : null,
            onclick: send,
          }),
          h('button', {
            class: 'sav-btn',
            text: 'Copier',
            onclick: async () => {
              await navigator.clipboard.writeText(els.textarea.value);
              flash('Copié dans le presse-papier');
            },
          }),
          h('button', {
            class: 'sav-btn sav-btn-ghost',
            text: 'Ignorer',
            onclick: () => handlers.onIgnore?.(),
          }),
        ]),
      );
      // Suivi du dossier : traite sans passer par l'outil, ou a faire valider.
      if (handlers.onMark) {
        nodes.push(
          h('div', { class: 'sav-mark-row' }, [
            h('span', { class: 'sav-muted', text: 'Dossier :' }),
            h('button', { class: 'sav-link', text: 'marquer traité', onclick: () => handlers.onMark('traite') }),
            h('button', { class: 'sav-link', text: 'passer au responsable (N+1)', onclick: () => handlers.onMark('n1') }),
          ]),
        );
      }
    }

    refreshGaps();
    els.body.replaceChildren(...nodes.filter(Boolean));
    expand();
  }

  /**
   * Lance le compte a rebours avant envoi automatique.
   * @param {number} totalMs
   * @param {Function} onElapsed
   */
  function startCountdown(totalMs, onElapsed) {
    clearCountdown();
    if (!els.countdown) {
      onElapsed();
      return;
    }
    const bar = els.countdown.querySelector('.sav-countdown-bar');
    const label = els.countdown.querySelector('.sav-countdown-label');
    const startedAt = Date.now();

    countdownTimer = setInterval(() => {
      const elapsed = Date.now() - startedAt;
      const remaining = Math.max(0, totalMs - elapsed);
      bar.style.width = `${100 - (remaining / totalMs) * 100}%`;
      label.textContent = `Envoi automatique dans ${Math.ceil(remaining / 1000)} s`;
      if (remaining <= 0) {
        clearCountdown();
        onElapsed();
      }
    }, 200);
  }

  function clearCountdown() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = null;
  }

  function flash(message) {
    const note = h('div', { class: 'sav-flash', text: message });
    root.appendChild(note);
    setTimeout(() => note.remove(), 2200);
  }

  /** Affiche le rapport de diagnostic de l'adaptateur DOM. */
  function renderHealth(report) {
    clearCountdown();
    const rows = Object.entries(report.found).map(([key, ok]) =>
      h('li', { class: ok ? 'sav-ok' : 'sav-ko', text: `${ok ? '✓' : '✗'} ${key}` }),
    );
    els.body.replaceChildren(
      h('div', { class: 'sav-reasons-title', text: 'Éléments détectés dans la page' }),
      h('ul', { class: 'sav-health' }, rows),
      h('p', { class: 'sav-muted', text: `Détection de l'auteur : ${report.authorDetection}` }),
      report.ok
        ? h('p', {
            class: 'sav-ok',
            text: report.profile === 'whatnot'
              ? 'Messagerie Whatnot reconnue : lecture et réponse possibles, sans calibration.'
              : 'L\'adaptateur peut lire et répondre.',
          })
        : h('p', {
            class: 'sav-ko',
            text: report.profile === 'whatnot'
              ? 'Ouvrez une conversation, puis relancez le diagnostic. Si un élément manque encore, envoyez le rapport de structure.'
              : 'Éléments manquants : lancez « Calibrer l\'interface ».',
          }),
      h('p', {
        class: 'sav-muted',
        text: 'Pour un réglage à distance : le rapport décrit la page sans aucun texte de message ni pseudo.',
      }),
      h('button', { class: 'sav-btn sav-btn-ghost', text: 'Rapport de structure', onclick: () => emit('report') }),
    );
    expand();
  }

  /** Rapport de structure : a copier et transmettre pour un reglage a distance. */
  function renderReport(report, copied) {
    clearCountdown();
    const area = h('textarea', { class: 'sav-textarea sav-report', readonly: 'readonly', spellcheck: 'false' });
    area.value = report;
    els.body.replaceChildren(
      h('div', { class: 'sav-reasons-title', text: 'Rapport de structure' }),
      h('p', {
        class: copied ? 'sav-ok' : 'sav-muted',
        text: copied
          ? 'Copié dans le presse-papiers : collez-le dans votre message.'
          : 'Sélectionnez tout le texte ci-dessous et copiez-le.',
      }),
      h('p', {
        class: 'sav-muted',
        text: 'Il ne contient ni texte de message ni pseudo : lettres remplacées par x, chiffres par 9. Vous pouvez le relire avant de l\'envoyer.',
      }),
      area,
      h('button', {
        class: 'sav-btn sav-btn-ghost',
        text: 'Copier',
        onclick: () => {
          area.select();
          emit('copyReport', report);
        },
      }),
    );
    expand();
  }

  /** Guide de calibration pas a pas. */
  function renderCalibration(step, total, instruction, onSkip) {
    clearCountdown();
    els.body.replaceChildren(
      h('div', { class: 'sav-reasons-title', text: `Calibration ${step}/${total}` }),
      h('p', { text: instruction }),
      h('p', {
        class: 'sav-muted',
        text: 'Cliquez sur l\'élément dans la page. Échap pour passer cette étape.',
      }),
      h('button', { class: 'sav-btn sav-btn-ghost', text: 'Passer', onclick: onSkip }),
    );
    expand();
  }

  // ------------------------------------------------------------ historique

  const day = (iso) => (iso ? new Date(iso).toLocaleDateString('fr-FR') : '—');

  const HARVEST_COUNTERS = [
    ['read', 'conversations lues'],
    ['messages', 'messages'],
    ['unread', 'non lues, laissées telles quelles'],
    ['alreadyKnown', 'déjà collectées, sautées'],
    ['notOpened', 'non ouvertes'],
    ['empty', 'illisibles'],
    ['refused', 'refusées par le relais'],
    ['undated', 'sans date reconnue'],
    ['truncated', 'fils très longs, lus en partie'],
  ];

  function counterList(stats) {
    return h(
      'ul',
      { class: 'sav-health' },
      HARVEST_COUNTERS.filter(([key]) => key === 'read' || key === 'messages' || stats[key] > 0).map(([key, label]) =>
        h('li', { text: `${stats[key]} ${label}` }),
      ),
    );
  }

  /**
   * Ecran de collecte de l'historique.
   * @param {object} view
   * @param {'idle'|'running'|'done'} view.phase
   * @param {object} [view.status]  etat de l'historique cote relais
   * @param {object} [view.preview] lecture d'essai de la conversation ouverte
   * @param {object} [view.stats]   compteurs de la collecte
   * @param {string} [view.note]
   * @param {string} [view.outcome] phrase de conclusion
   * @param {string} [view.error]
   * @param {{onStart?: Function, onStop?: Function, onBack?: Function}} handlers
   */
  /** « 3 jours », « aujourd'hui », ou l'anciennete telle qu'affichee par la liste. */
  function waitText(item) {
    if (item.days === null || item.days === undefined) return item.ageText ? `depuis ${item.ageText}` : 'date inconnue';
    if (item.days === 0) return item.ageText ? `depuis ${item.ageText}` : 'aujourd\'hui';
    return `depuis ${item.days} jour${item.days > 1 ? 's' : ''}`;
  }

  const FOLLOW_TABS = [
    ['todo', 'À traiter'],
    ['n1', 'Responsable (N+1)'],
    ['done', 'Traités'],
  ];
  let followTab = 'todo';

  /** Dans quel onglet range-t-on cette conversation ? */
  function followTabOf(item) {
    if (item.mark?.state === 'n1') return 'n1';
    // Un dossier marque traite redevient a traiter si le client a reecrit.
    if (item.mark?.state === 'traite' && !item.mark.stale && (item.kind !== 'unread' || item.mark.keyed)) return 'done';
    if (item.resume || ['unread', 'unanswered', 'check'].includes(item.kind)) return 'todo';
    return item.kind === 'awaiting_customer' ? 'waiting' : 'none';
  }

  function followLine(item) {
    if (item.kind === 'unread') return `non lue, ${waitText(item)}`;
    if (item.kind === 'unanswered') return `sans réponse ${waitText(item)}`;
    if (item.kind === 'check') return 'répondu, mais le client avait relancé : à vérifier';
    if (item.kind === 'awaiting_customer') return `vous attendez sa réponse ${waitText(item)}`;
    if (item.kind === 'unknown') return 'a bougé depuis la dernière collecte';
    return 'répondu';
  }

  function followItem(item, tab, handlers) {
    const lines = [h('span', { class: 'sav-follow-name', text: item.name })];
    if (item.resume) {
      lines.push(
        h('span', { class: 'sav-follow-subject', text: `Priorité ${item.resume.priorite} · ${item.resume.sujet}` }),
        h('span', { class: 'sav-follow-state', text: item.resume.raison }),
      );
      if (item.resume.verification) lines.push(h('span', { class: 'sav-follow-check', text: `À vérifier : ${item.resume.verification}` }));
    }
    if (item.blocked?.date_limite_whatnot) {
      lines.push(h('span', { class: 'sav-follow-check', text: `Limite Whatnot : ${item.blocked.date_limite_whatnot}` }));
    }
    lines.push(h('span', { class: 'sav-follow-state', text: followLine(item) + (item.mark?.stale ? ' — le client a réécrit depuis' : '') }));

    const actions = [h('button', { class: 'sav-link', text: 'Ouvrir', onclick: () => handlers.onOpen(item) })];
    if (item.resume && tab !== 'done') {
      actions.push(h('button', { class: 'sav-link', text: 'Préparer la réponse', onclick: () => handlers.onPrepare(item) }));
    }
    if (tab === 'todo' || tab === 'waiting') {
      actions.push(
        h('button', { class: 'sav-link', text: 'Traité', onclick: () => handlers.onMark(item, 'traite') }),
        h('button', { class: 'sav-link', text: 'N+1', title: 'À faire valider par le responsable', onclick: () => handlers.onMark(item, 'n1') }),
      );
    } else if (tab === 'n1') {
      actions.push(
        h('button', { class: 'sav-link', text: 'Traité', onclick: () => handlers.onMark(item, 'traite') }),
        h('button', { class: 'sav-link', text: 'Remettre à traiter', onclick: () => handlers.onMark(item, 'a_traiter') }),
      );
    } else {
      actions.push(h('button', { class: 'sav-link', text: 'Remettre à traiter', onclick: () => handlers.onMark(item, 'a_traiter') }));
    }
    const urgent = item.resume?.priorite === 1 || item.days > 7;
    return h('li', { class: urgent && tab !== 'done' ? 'sav-follow-cold' : '' }, [
      h('div', { class: 'sav-follow-text' }, lines),
      h('div', { class: 'sav-follow-actions' }, actions),
    ]);
  }

  /**
   * Onglet « Traiter » : ce qui attend une reponse, ce qui attend le
   * responsable, ce qui est fait. Les noms viennent de la liste affichee par
   * Whatnot ; ils ne sont pas enregistres.
   * @param {object} view
   * @param {'running'|'done'|'unavailable'} view.phase
   * @param {number} [view.seen]
   * @param {object} [view.result] { rows[], seen, reason, missingCases }
   * @param {object} handlers onStop, onRefresh, onOpen, onPrepare, onMark, onHistory
   */
  function renderFollowUp(view, handlers = {}) {
    clearCountdown();
    const nodes = [h('div', { class: 'sav-reasons-title', text: 'Traiter' })];
    if (view.phase === 'unavailable') {
      nodes.push(h('p', { class: 'sav-ko', text: view.error || 'Indisponible sur cette page.' }));
    } else if (view.phase === 'running') {
      nodes.push(
        h('p', { text: 'Parcours de la liste des conversations… Aucune n\'est ouverte.' }),
        h('p', { class: 'sav-muted', text: `${view.seen || 0} conversation(s) vues` }),
        h('button', { class: 'sav-btn sav-btn-ghost', text: 'Arrêter', onclick: handlers.onStop }),
      );
    } else {
      const r = view.result;
      const groups = { todo: [], n1: [], done: [], waiting: [], none: [] };
      for (const item of r.rows) groups[followTabOf(item)].push(item);
      // Les dossiers des consignes d'abord, par priorite ; puis les plus anciens.
      const order = (a, b) =>
        (a.resume?.priorite ?? 9) - (b.resume?.priorite ?? 9) || (b.days ?? -1) - (a.days ?? -1);
      for (const list of Object.values(groups)) list.sort(order);

      nodes.push(
        h(
          'div',
          { class: 'sav-tabs' },
          FOLLOW_TABS.map(([key, label]) =>
            h('button', {
              class: `sav-tab${followTab === key ? ' sav-tab-on' : ''}`,
              text: `${label} (${groups[key].length})`,
              onclick: () => {
                followTab = key;
                renderFollowUp(view, handlers);
              },
            }),
          ),
        ),
      );

      const list = groups[followTab];
      const limit = 60;
      if (followTab === 'todo') {
        const cold = list.filter((item) => item.days > 7).length;
        nodes.push(
          h('p', {
            class: list.length ? (cold ? 'sav-ko' : '') : 'sav-ok',
            text: list.length
              ? `${list.length} conversation(s) à traiter${cold ? `, dont ${cold} en attente depuis plus de 7 jours` : ''}.`
              : 'Rien à traiter.',
          }),
        );
      } else if (!list.length) {
        nodes.push(h('p', { class: 'sav-muted', text: followTab === 'n1' ? 'Aucun dossier en attente du responsable.' : 'Aucun dossier marqué traité.' }));
      }
      if (list.length) {
        nodes.push(h('ul', { class: 'sav-follow' }, list.slice(0, limit).map((item) => followItem(item, followTab, handlers))));
        if (list.length > limit) nodes.push(h('p', { class: 'sav-muted', text: `… et ${list.length - limit} autres.` }));
      }
      if (followTab === 'todo' && groups.waiting.length) {
        nodes.push(
          h('details', { class: 'sav-follow-more' }, [
            h('summary', { text: `En attente du client (${groups.waiting.length})` }),
            h('ul', { class: 'sav-follow' }, groups.waiting.slice(0, 30).map((item) => followItem(item, 'waiting', handlers))),
          ]),
        );
      }

      const unknown = r.rows.filter((item) => item.kind === 'unknown' && !item.resume && !item.mark).length;
      nodes.push(
        h('p', {
          class: 'sav-muted',
          text: `${r.seen} conversation(s) parcourues${r.reason === 'stopped' ? ' (parcours arrêté)' : r.reason === 'horizon' ? ' (3 derniers mois)' : r.reason === 'max' ? ' (les plus récentes)' : ''}.`,
        }),
        unknown
          ? h('p', { class: 'sav-muted' }, [
              h('span', { text: `${unknown} conversation(s) lues ne sont pas dans l'historique, ou ont changé depuis : leur état n'est pas connu. ` }),
              h('button', { class: 'sav-link', text: 'Mettre à jour l\'historique', onclick: handlers.onHistory }),
            ])
          : null,
        r.missingCases
          ? h('p', { class: 'sav-muted', text: `${r.missingCases} dossier(s) des consignes n'ont pas été retrouvés dans la liste (conversation trop ancienne, ou pas encore collectée sur ce poste).` })
          : null,
        h('p', { class: 'sav-muted', text: 'Les pseudos sont lus sur cette page : ils ne sont enregistrés nulle part.' }),
        h('div', { class: 'sav-actions' }, [
          h('button', { class: 'sav-btn sav-btn-primary', text: 'Actualiser', onclick: handlers.onRefresh }),
        ]),
      );
    }
    els.body.replaceChildren(...nodes.filter(Boolean));
    expand();
  }

  /** Formes des dates non reconnues : a transmettre pour completer la lecture. */
  function unparsedNote(shapes) {
    if (!shapes || !shapes.length) return null;
    return h('p', {
      class: 'sav-muted',
      text: `Formes de date non reconnues (à transmettre pour réglage) : ${shapes.map((s) => `« ${s} »`).join(', ')}`,
    });
  }

  function renderHarvest(view, handlers = {}) {
    clearCountdown();
    const nodes = [h('div', { class: 'sav-reasons-title', text: 'Historique des conversations' })];

    if (view.phase === 'running') {
      nodes.push(
        h('p', { text: 'Collecte en cours. Laissez cet onglet ouvert et au premier plan.' }),
        counterList(view.stats),
        h('p', { class: 'sav-muted', text: view.note || '' }),
        h('p', { class: 'sav-muted', text: 'Analyse et envoi automatiques suspendus pendant la collecte.' }),
        h('button', { class: 'sav-btn sav-btn-ghost', text: 'Arrêter', onclick: handlers.onStop }),
      );
    } else if (view.phase === 'done') {
      nodes.push(
        h('p', { class: view.error ? 'sav-ko' : 'sav-ok', text: view.error || view.outcome }),
        counterList(view.stats),
        view.stats?.unread
          ? h('p', {
              class: 'sav-muted',
              text: 'Les conversations non lues n\'ont pas été ouvertes. Elles seront collectées à une prochaine passe, une fois traitées.',
            })
          : null,
        unparsedNote(view.stats?.dateShapes),
        view.status
          ? h('p', {
              class: 'sav-muted',
              text: `Au total : ${view.status.threads} conversation(s), du ${day(view.status.firstAt)} au ${day(view.status.lastAt)}.`,
            })
          : null,
        h('p', {
          text: 'Étape suivante : options de l\'extension, rubrique « Historique et typologie », bouton « Analyser ».',
        }),
        h('div', { class: 'sav-actions' }, [
          h('button', { class: 'sav-btn sav-btn-primary', text: 'Reprendre la collecte', onclick: handlers.onBack }),
        ]),
      );
    } else {
      els.harvestMonths = h('select', { class: 'sav-select' }, [
        h('option', { value: '6', text: '6 derniers mois' }),
        h('option', { value: '3', text: '3 derniers mois' }),
      ]);
      els.harvestMax = h('select', { class: 'sav-select' }, [
        h('option', { value: '300', text: '300 conversations au plus (≈ 30 min)' }),
        h('option', { value: '600', text: '600 conversations au plus (≈ 1 h)', selected: 'selected' }),
        h('option', { value: '1500', text: '1 500 conversations au plus (≈ 2 h 30)' }),
        h('option', { value: '5000', text: 'Toute la période' }),
      ]);
      const status = view.status;
      const preview = view.preview;
      nodes.push(
        h('p', {
          text: 'Relit vos conversations passées pour établir la typologie des demandes et retrouver les réponses que vous envoyez déjà.',
        }),
        h('p', {
          class: 'sav-muted',
          text:
            status && status.threads
              ? `Déjà collecté : ${status.threads} conversation(s), ${status.messages} messages, du ${day(status.firstAt)} au ${day(status.lastAt)}. La collecte reprend sans les relire.`
              : 'Rien n\'a encore été collecté.',
        }),
        preview
          ? h('p', {
              class: preview.messages && preview.fromShop && preview.fromCustomer ? 'sav-ok' : 'sav-ko',
              text: preview.messages
                ? `Essai sur la conversation ouverte : ${preview.messages} messages lus (${preview.fromCustomer} du client, ${preview.fromShop} de la boutique), dates reconnues sur ${Math.round(preview.datedShare * 100)} %.`
                : 'Essai sur la conversation ouverte : aucun message lu. Ne lancez pas la collecte : envoyez le rapport de structure (Diagnostic).',
            })
          : h('p', { class: 'sav-muted', text: 'Ouvrez une conversation pour vérifier la lecture avant de lancer.' }),
        preview && preview.messages && preview.datedShare === 0
          ? h('p', {
              class: 'sav-muted',
              text: 'Sans date reconnue, la collecte ne peut pas s\'arrêter d\'elle-même à la fin de la période : elle s\'arrêtera au nombre de conversations choisi.',
            })
          : null,
        unparsedNote(preview?.unparsedDates),
        h('label', { class: 'sav-field' }, [h('span', { text: 'Période' }), els.harvestMonths]),
        h('label', { class: 'sav-field' }, [h('span', { text: 'Volume' }), els.harvestMax]),
        h('ul', { class: 'sav-health' }, [
          h('li', { text: 'Lecture seule : rien n\'est écrit ni envoyé aux clients.' }),
          h('li', {
            text: view.skipsUnread
              ? 'Les conversations non lues ne sont pas ouvertes : elles restent non lues.'
              : 'Attention : ici, une conversation non lue ouverte par la collecte passe en « lue ».',
          }),
          h('li', { text: 'Aucun pseudo, prénom, e-mail ou téléphone n\'est enregistré.' }),
        ]),
        view.error ? h('p', { class: 'sav-ko', text: view.error }) : null,
        status && status.threads
          ? h('button', {
              class: 'sav-link',
              text: 'Effacer l\'historique collecté et repartir de zéro',
              onclick: handlers.onReset,
            })
          : null,
        h('div', { class: 'sav-actions' }, [
          h('button', {
            class: 'sav-btn sav-btn-primary',
            text: status && status.threads ? 'Reprendre la collecte' : 'Lancer la collecte',
            onclick: () =>
              handlers.onStart({
                months: Number(els.harvestMonths.value),
                maxThreads: Number(els.harvestMax.value),
              }),
          }),
        ]),
      );
    }
    els.body.replaceChildren(...nodes.filter(Boolean));
    expand();
  }

  const FULFILLMENT_LABELS = {
    pending: 'En préparation',
    shipped: 'Expédiée',
    delivered: 'Livrée',
    cancelled: 'Annulée',
  };

  const MATCH_LABELS = {
    buyer: 'acheteur identifié par Whatnot',
    link: 'rattachée par un salarié',
    csv: 'identifiée par l\'export',
    reference: 'numéro cité par le client',
  };

  /** Fiche d'une commande : ce qu'elle contient, ou elle en est, son suivi. */
  function orderCard(order, { compact = false } = {}) {
    const lines = [];
    const state = FULFILLMENT_LABELS[order.fulfillment] || order.status || '';
    lines.push(
      h('div', { class: 'sav-order-head' }, [
        order.url
          ? h('a', { class: 'sav-order-ref', href: order.url, target: '_blank', rel: 'noopener', text: `#${order.reference}` })
          : h('span', { class: 'sav-order-ref', text: `#${order.reference}` }),
        state ? h('span', { class: `sav-state sav-state-${order.fulfillment || 'unknown'}`, text: state }) : null,
        order.totalAmount !== undefined && order.totalAmount !== null
          ? h('span', { class: 'sav-order-amount', text: `${order.totalAmount} ${order.currency || ''}`.trim() })
          : null,
      ]),
    );
    if (order.items) lines.push(h('div', { class: 'sav-order-items', text: order.items }));

    if (!compact) {
      if (order.trackingNumber) {
        const label = `${order.carrier || 'Suivi'} ${order.trackingNumber}`;
        lines.push(
          h('div', { class: 'sav-order-line' }, [
            order.trackingUrl
              ? h('a', { href: order.trackingUrl, target: '_blank', rel: 'noopener', text: label })
              : h('span', { text: label }),
            order.deliveryMode ? h('span', { class: 'sav-muted', text: ` · ${order.deliveryMode}` }) : null,
          ]),
        );
      } else if (order.shipByDate) {
        lines.push(h('div', { class: 'sav-order-line', text: `À expédier au plus tard ${order.shipByDate}` }));
      }
      if (order.siblingOrders > 0) {
        lines.push(
          h('div', {
            class: 'sav-order-line sav-muted',
            text: `Colis regroupé avec ${order.siblingOrders} autre(s) commande(s)`,
          }),
        );
      }
    }
    return h('div', { class: 'sav-order' }, lines.filter(Boolean));
  }

  /**
   * Bloc « commande » d'une decision : la fiche si elle est connue, sinon les
   * propositions et le champ de rattachement manuel.
   */
  function renderOrderBlock(decision, handlers) {
    const wrap = h('div', { class: 'sav-order-block' });
    const order = decision.order;

    if (order) {
      wrap.appendChild(orderCard(order));
      const origin = MATCH_LABELS[order.matchedBy];
      if (order.verified === false) {
        // Le numero vient du client : c'est au salarie de confirmer que la
        // commande est bien la sienne. Un clic, et les messages suivants de ce
        // client sur cette commande pourront etre traites seuls.
        wrap.appendChild(
          h('div', { class: 'sav-order-confirm' }, [
            h('span', { text: 'Commande trouvée par le numéro cité. Est-ce bien celle de ce client ?' }),
            h('button', {
              class: 'sav-btn sav-btn-small',
              text: 'Oui, la rattacher',
              onclick: () => handlers.onLink?.(order.reference),
            }),
          ]),
        );
      } else if (origin) {
        wrap.appendChild(h('div', { class: 'sav-muted sav-order-origin', text: `Commande ${origin}` }));
      }
      if (order.ambiguous) {
        wrap.appendChild(
          h('div', { class: 'sav-ko sav-order-origin', text: 'Ce client a plusieurs colis en cours.' }),
        );
      }
      return wrap;
    }

    const candidates = (decision.candidates || []).filter(Boolean);
    if (candidates.length) {
      wrap.appendChild(
        h('div', { class: 'sav-reasons-title', text: 'Commandes qui ressemblent à ce que décrit le client' }),
      );
      for (const candidate of candidates) {
        wrap.appendChild(
          h('div', { class: 'sav-candidate' }, [
            orderCard(candidate, { compact: true }),
            h('button', {
              class: 'sav-btn sav-btn-small',
              text: 'Rattacher',
              onclick: () => handlers.onLink?.(candidate.reference),
            }),
          ]),
        );
      }
    }

    const input = h('input', {
      class: 'sav-input',
      type: 'text',
      placeholder: 'N° de commande ou lien du dashboard',
    });
    const submit = () => {
      const value = input.value.trim();
      if (value) handlers.onLink?.(value);
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submit();
    });
    wrap.appendChild(
      h('div', { class: 'sav-link-row' }, [
        input,
        h('button', { class: 'sav-btn sav-btn-small', text: 'Rattacher', onclick: submit }),
      ]),
    );
    if (!candidates.length) {
      wrap.appendChild(
        h('div', {
          class: 'sav-muted sav-order-origin',
          text: 'Aucune commande rattachée à ce client pour l\'instant.',
        }),
      );
    }
    return wrap;
  }

  window.SAV_PANEL = {
    mount,
    on,
    setStatus,
    setKillSwitch,
    expand,
    renderLoading,
    renderMessage,
    renderDecision,
    renderHealth,
    renderCalibration,
    renderHarvest,
    renderFollowUp,
    renderReport,
    startCountdown,
    clearCountdown,
    flash,
  };
})();
