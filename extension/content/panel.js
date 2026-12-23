/**
 * Panneau lateral injecte dans le dashboard Whatnot.
 *
 * Deux onglets, un par moment du travail :
 *   « Dossiers » : ce qui attend une reponse, ce qui attend le responsable,
 *                  ce qui est fait ;
 *   « Réponse »  : ce que l'outil propose pour la conversation ouverte.
 * Les outils occasionnels (collecte, diagnostic, coupe-circuit) sont ranges
 * derriere le bouton « ⋯ ».
 *
 * Le panneau n'affiche jamais une reponse sans dire ce qu'il faut verifier
 * avant de l'envoyer, et pourquoi elle est proposee.
 *
 * Expose `window.SAV_PANEL`.
 */

(() => {
  const ACTION_LABELS = {
    auto_send: { text: 'Envoi automatique', cls: 'sav-badge-auto' },
    draft: { text: 'À valider', cls: 'sav-badge-draft' },
    escalate: { text: 'Une personne décide', cls: 'sav-badge-escalate' },
  };
  const POSITION_KEY = 'sav-panel-position';

  const listeners = {};
  let root = null;
  let els = { panes: {}, tabs: {}, counts: {} };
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

  // ------------------------------------------------------------ structure

  function mount() {
    if (root) return root;

    root = h('div', { class: 'sav-panel sav-collapsed' });

    els.toggleCount = h('span', { class: 'sav-toggle-count' });
    const toggle = h(
      'button',
      {
        class: 'sav-toggle',
        title: 'Assistant SAV',
        onclick: () => {
          expand();
          emit('open');
        },
      },
      [h('span', { text: 'SAV' }), els.toggleCount],
    );

    els.statusDot = h('span', { class: 'sav-dot sav-dot-unknown' });
    els.statusText = h('span', { class: 'sav-status-text', text: 'Connexion…' });
    els.toolsButton = h('button', {
      class: 'sav-icon-btn',
      title: 'Outils : historique, diagnostic, coupe-circuit',
      'aria-label': 'Outils',
      text: '⋯',
      onclick: () => emit('tools'),
    });
    const header = h('div', { class: 'sav-header', title: 'Glissez pour déplacer le panneau' }, [
      els.statusDot,
      els.statusText,
      els.toolsButton,
      h('button', {
        class: 'sav-icon-btn',
        title: 'Réduire',
        'aria-label': 'Réduire',
        text: '–',
        onclick: () => root.classList.add('sav-collapsed'),
      }),
    ]);

    const tab = (name, label) => {
      els.counts[name] = h('span', { class: 'sav-count' });
      els.tabs[name] = h(
        'button',
        {
          class: 'sav-maintab',
          onclick: () => {
            show(name);
            emit('pane', name);
          },
        },
        [h('span', { text: label }), els.counts[name]],
      );
      return els.tabs[name];
    };
    const tabs = h('div', { class: 'sav-maintabs' }, [tab('dossiers', 'Dossiers'), tab('reponse', 'Réponse')]);

    for (const name of ['dossiers', 'reponse', 'outils']) {
      els.panes[name] = h('div', { class: 'sav-body', 'data-pane': name });
    }
    els.panes.dossiers.appendChild(h('p', { class: 'sav-muted', text: 'Chargement…' }));

    root.append(toggle, header, tabs, els.panes.dossiers, els.panes.reponse, els.panes.outils);
    document.body.appendChild(root);
    renderIdle();
    show('dossiers');
    enableDrag(header);
    return root;
  }

  /** Affiche un volet et rend son conteneur. */
  function show(name) {
    for (const [key, pane] of Object.entries(els.panes)) pane.hidden = key !== name;
    for (const [key, tab] of Object.entries(els.tabs)) tab.classList.toggle('sav-on', key === name);
    els.toolsButton.classList.toggle('sav-on', name === 'outils');
    return els.panes[name];
  }

  function activePane() {
    return Object.keys(els.panes).find((key) => !els.panes[key].hidden) || 'dossiers';
  }

  // Deplacement du panneau : il flotte au-dessus de la page et peut masquer un
  // message. On le glisse par son en-tete ; double-clic pour le remettre.
  function enableDrag(handle) {
    let grip = null;
    const place = (left, top) => {
      const maxLeft = Math.max(0, window.innerWidth - root.offsetWidth);
      const maxTop = Math.max(0, window.innerHeight - 60);
      root.style.left = `${Math.min(Math.max(0, left), maxLeft)}px`;
      root.style.top = `${Math.min(Math.max(0, top), maxTop)}px`;
      root.style.right = 'auto';
    };
    const reset = () => {
      root.style.left = '';
      root.style.top = '';
      root.style.right = '';
      try {
        localStorage.removeItem(POSITION_KEY);
      } catch {
        // stockage indisponible : la position ne sera simplement pas retenue
      }
    };
    handle.addEventListener('mousedown', (event) => {
      if (event.button !== 0 || event.target.closest('button')) return;
      const rect = root.getBoundingClientRect();
      grip = { x: event.clientX - rect.left, y: event.clientY - rect.top };
      event.preventDefault();
    });
    window.addEventListener('mousemove', (event) => {
      if (grip) place(event.clientX - grip.x, event.clientY - grip.y);
    });
    window.addEventListener('mouseup', () => {
      if (!grip) return;
      grip = null;
      try {
        localStorage.setItem(POSITION_KEY, JSON.stringify({ left: root.offsetLeft, top: root.offsetTop }));
      } catch {
        // idem
      }
    });
    handle.addEventListener('dblclick', (event) => {
      if (!event.target.closest('button')) reset();
    });
    window.addEventListener('resize', () => {
      if (root.style.left) place(root.offsetLeft, root.offsetTop);
    });
    try {
      const saved = JSON.parse(localStorage.getItem(POSITION_KEY) || 'null');
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) place(saved.left, saved.top);
    } catch {
      // position illisible : place par defaut
    }
  }

  function setStatus(state, message) {
    if (!els.statusDot) return;
    els.statusDot.className = `sav-dot sav-dot-${state}`;
    els.statusText.textContent = message;
    els.statusText.title = message;
  }

  /** Nombre de dossiers a traiter, sur l'onglet et sur la pastille repliee. */
  function setTodoCount(count) {
    const text = count === null || count === undefined ? '' : String(count);
    els.counts.dossiers.textContent = text;
    els.counts.dossiers.classList.toggle('sav-count-hot', count > 0);
    els.toggleCount.textContent = count > 0 ? text : '';
  }

  function expand() {
    root?.classList.remove('sav-collapsed');
  }

  function isCollapsed() {
    return Boolean(root?.classList.contains('sav-collapsed'));
  }

  // ------------------------------------------------------- volet « Réponse »

  /** Rien d'ouvert, ou rien a proposer pour l'instant. */
  function renderIdle(message) {
    clearCountdown();
    els.panes.reponse.replaceChildren(
      h('p', {
        class: 'sav-muted',
        text: message || 'Ouvrez une conversation : la réponse proposée s\'affiche ici.',
      }),
      h('div', { class: 'sav-actions' }, [
        h('button', { class: 'sav-btn', text: 'Analyser la conversation ouverte', onclick: () => emit('triage') }),
      ]),
    );
  }

  function renderLoading(message = 'Analyse en cours…') {
    clearCountdown();
    show('reponse').replaceChildren(h('p', { class: 'sav-muted', text: message }));
  }

  /**
   * Message simple dans un volet.
   * @param {string} message
   * @param {'muted'|'ok'|'ko'} kind
   * @param {{pane?: string, actions?: {label: string, onclick: Function, primary?: boolean}[]}} [options]
   */
  function renderMessage(message, kind = 'muted', { pane = 'reponse', actions = [] } = {}) {
    if (pane === 'reponse') clearCountdown();
    const nodes = [
      pane === 'outils' ? toolsBack() : null,
      h('p', { class: `sav-${kind}`, text: message }),
    ];
    if (actions.length) {
      nodes.push(
        h(
          'div',
          { class: 'sav-actions' },
          actions.map((a) => h('button', { class: `sav-btn${a.primary ? ' sav-btn-primary' : ''}`, text: a.label, onclick: a.onclick })),
        ),
      );
    }
    show(pane).replaceChildren(...nodes.filter(Boolean));
  }

  /** Barre de navigation d'un dossier : retour a la liste, position, suivant. */
  function navBar(nav, handlers) {
    if (!nav) return null;
    return h('div', { class: 'sav-nav' }, [
      h('button', { class: 'sav-link', text: '← Liste', title: 'Revenir à la liste des dossiers', onclick: () => handlers.onBack?.() }),
      h('span', { class: 'sav-nav-pos', text: nav.total ? `${nav.position} sur ${nav.total}` : '' }),
      nav.hasNext ? h('button', { class: 'sav-link', text: 'Suivant →', onclick: () => handlers.onNext?.() }) : null,
    ]);
  }

  /** « Rien a envoyer » : classer le dossier quand meme. */
  function markRow(handlers) {
    if (!handlers.onMark) return null;
    return h('div', { class: 'sav-mark-row' }, [
      h('span', { text: 'Rien à envoyer ? Classez le dossier :' }),
      h('button', { class: 'sav-btn sav-btn-small', text: 'Traité', onclick: () => handlers.onMark('traite') }),
      h('button', {
        class: 'sav-btn sav-btn-small',
        text: 'Responsable (N+1)',
        title: 'Passer au responsable (N+1) pour décision',
        onclick: () => handlers.onMark('n1'),
      }),
    ]);
  }

  /**
   * Conversation ouverte pour laquelle il n'y a pas de reponse a proposer
   * (le dernier message est le votre, partage de live…).
   * @param {{name: string, text: string}} view
   */
  function renderThreadNote(view, handlers = {}, nav = null) {
    clearCountdown();
    show('reponse').replaceChildren(
      ...[
        navBar(nav, handlers),
        h('div', { class: 'sav-row' }, [h('span', { class: 'sav-client', text: view.name || 'Conversation' })]),
        h('p', { text: view.text }),
        nav?.hasNext
          ? h('div', { class: 'sav-actions' }, [
              h('button', { class: 'sav-btn sav-btn-primary', text: 'Dossier suivant', onclick: () => handlers.onNext?.() }),
            ])
          : null,
        markRow(handlers),
      ].filter(Boolean),
    );
    expand();
  }

  /**
   * Dossier regle : reponse envoyee, ou dossier classe.
   * @param {{text: string, hasNext: boolean}} view
   */
  function renderDone(view, handlers = {}) {
    clearCountdown();
    show('reponse').replaceChildren(
      h('div', { class: 'sav-card sav-card-ok' }, [h('div', { class: 'sav-card-title', text: view.text })]),
      h('div', { class: 'sav-actions' }, [
        view.hasNext
          ? h('button', { class: 'sav-btn sav-btn-primary', text: 'Dossier suivant', onclick: () => handlers.onNext?.() })
          : null,
        h('button', {
          class: `sav-btn${view.hasNext ? '' : ' sav-btn-primary'}`,
          text: 'Retour aux dossiers',
          onclick: () => handlers.onBack?.(),
        }),
      ]),
    );
  }

  /**
   * Affiche une decision.
   * @param {object} decision reponse du relais
   * @param {object} handlers onSend, onCancel, onLink, onMark, onBack, onNext
   * @param {{name?: string, position?: number, total?: number, hasNext?: boolean}|null} [nav]
   */
  function renderDecision(decision, handlers, nav = null) {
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
    // Pas de texte propose : la pastille ne doit pas promettre un brouillon.
    if (!(decision.reply?.text || decision.draft) && badge.cls === 'sav-badge-draft') {
      badge = { text: 'À rédiger', cls: 'sav-badge-draft' };
    }
    const nodes = [navBar(nav, handlers)];

    nodes.push(
      h('div', { class: 'sav-row' }, [
        h('span', { class: 'sav-client', text: nav?.name || decision.customerName || 'Conversation ouverte' }),
        h('span', { class: `sav-badge ${badge.cls}`, text: badge.text }),
      ]),
      h('div', { class: 'sav-intent' }, [
        h('span', { text: decision.intentLabel || decision.intent || '' }),
        decision.classification
          ? h('span', {
              class: 'sav-confidence',
              title: 'Confiance de classification',
              text: ` · ${Math.round(decision.classification.confidence * 100)} %`,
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

    // Un seul encadre pour tout ce qui doit etre regarde avant d'envoyer.
    const checks = [...(decision.alerts || []), ...(decision.missingInformation || [])];
    if (checks.length) {
      nodes.push(
        h('div', { class: 'sav-check' }, [
          h('div', { class: 'sav-title', text: 'Avant d\'envoyer' }),
          h('ul', {}, checks.map((c) => h('li', { text: c }))),
        ]),
      );
    }

    if (decision.reasons?.length) {
      // Quand une personne doit decider, la raison se lit sans cliquer.
      const open = decision.action === 'escalate' || decision.playbook?.mode === 'humain';
      nodes.push(
        h('details', { class: 'sav-why', open: open ? 'open' : null }, [
          h('summary', { text: 'Pourquoi cette proposition' }),
          h('ul', {}, decision.reasons.map((r) => h('li', { text: r }))),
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

    els.textarea = h('textarea', { class: 'sav-textarea', rows: '3', placeholder: 'Écrivez la réponse, ou choisissez un message ci-dessus.' });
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
    condNote.hidden = true;

    // Dans une file de dossiers, le bouton principal envoie puis ouvre le
    // suivant : un clic par dossier une fois la reponse relue.
    const chain = Boolean(nav?.hasNext) && decision.action !== 'auto_send';
    const sendButton = h('button', { class: 'sav-btn sav-btn-primary sav-btn-wide', text: chain ? 'Envoyer et suivant' : 'Envoyer' });
    sendButton.dataset.label = sendButton.textContent;
    const send = (options) => {
      if (sendButton.disabled) return;
      handlers.onSend?.(els.textarea.value, current.original, current.id, options);
    };
    sendButton.addEventListener('click', () => send({ thenNext: chain }));
    const sendOnly = chain
      ? h('button', { class: 'sav-btn', text: 'Envoyer', title: 'Envoyer et rester sur ce dossier', onclick: () => send({ thenNext: false }) })
      : null;

    const copyButton = h('button', {
      class: 'sav-btn',
      text: 'Copier',
      title: 'Copier le texte pour le coller vous-même',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(els.textarea.value);
          flash('Copié dans le presse-papiers');
        } catch {
          els.textarea.select();
          flash('Texte sélectionné : Ctrl+C pour le copier');
        }
      },
    });

    // La zone de texte prend la hauteur de la reponse (dans des bornes) : un
    // message court ne repousse pas le bouton d'envoi sous l'ecran.
    const fit = () => {
      const area = els.textarea;
      if (!area.isConnected) return;
      area.style.height = 'auto';
      area.style.height = `${Math.min(Math.max(area.scrollHeight + 2, 96), 300)}px`;
    };

    const refresh = () => {
      const value = els.textarea.value;
      const gaps = [...value.matchAll(/\[([^\[\]\n]{1,60}) \?\]/g)].map((m) => m[1]);
      gapNote.textContent = gaps.length ? `À compléter avant d'envoyer : ${[...new Set(gaps)].join(', ')}` : '';
      gapNote.hidden = gaps.length === 0;
      const warnings = lintRules.filter((rule) => rule.test.test(value)).map((rule) => rule.message);
      lintNote.replaceChildren(...warnings.map((w) => h('li', { text: w })));
      lintNote.hidden = warnings.length === 0;
      // Un texte vide ou a trous ne part pas : le bouton le dit avant le clic.
      const blocked = !value.trim() || gaps.length > 0;
      sendButton.disabled = blocked;
      if (sendOnly) sendOnly.disabled = blocked;
      copyButton.disabled = !value.trim();
      sendButton.title = !value.trim() ? 'Aucun texte à envoyer' : gaps.length ? 'Complétez d\'abord les éléments entre crochets' : '';
    };
    els.textarea.addEventListener('input', refresh);

    if (options.length) {
      const select = h('select', { class: 'sav-select', title: 'Choisir un autre message' });
      if (!options.some((o) => o.id === initialId)) {
        select.appendChild(h('option', { value: '', text: initialText ? 'Réponse proposée' : 'Choisir un message…' }));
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
        fit();
        // Message choisi a la main : rappeler ce qu'il suppose verifie.
        condNote.textContent = chosen.condition ? `À vérifier pour ce message : ${chosen.condition}` : '';
        condNote.hidden = !chosen.condition;
        refresh();
      });
      nodes.push(
        h('div', { class: 'sav-reply-picker' }, [
          h('span', { class: 'sav-title', text: 'Message' }),
          select,
        ]),
      );
    }

    nodes.push(condNote, els.textarea, gapNote, lintNote);

    if (decision.action === 'auto_send' && decision.autoSendDelayMs > 0) {
      els.countdown = h('div', { class: 'sav-countdown' }, [
        h('div', { class: 'sav-countdown-bar' }),
        h('span', { class: 'sav-countdown-label', text: '' }),
      ]);
      nodes.push(els.countdown);
      nodes.push(
        h('div', { class: 'sav-actions sav-actions-send' }, [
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
      els.countdown = null;
      nodes.push(
        // Barre d'envoi : reste visible en bas du volet, meme sur petit ecran.
        h('div', { class: 'sav-actions sav-actions-send' }, [sendButton, sendOnly, copyButton]),
        markRow(handlers),
      );
    }

    refresh();
    show('reponse').replaceChildren(...nodes.filter(Boolean));
    expand();
    fit();
    els.panes.reponse.scrollTop = 0;
  }

  /** Pendant l'envoi : le bouton ne doit pas pouvoir partir deux fois. */
  function setSending(sending) {
    for (const button of els.panes.reponse.querySelectorAll('.sav-actions .sav-btn, .sav-mark-row .sav-btn')) {
      if (sending) {
        button.dataset.wasDisabled = button.disabled ? '1' : '';
        button.disabled = true;
      } else if (!button.dataset.wasDisabled) button.disabled = false;
    }
    const primary = els.panes.reponse.querySelector('.sav-btn-primary');
    if (primary && sending) primary.textContent = 'Envoi…';
    if (primary && !sending && primary.textContent === 'Envoi…') primary.textContent = primary.dataset.label || 'Envoyer';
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
    for (const previous of root.querySelectorAll('.sav-flash')) previous.remove();
    const note = h('div', { class: 'sav-flash', role: 'status', text: message });
    root.appendChild(note);
    setTimeout(() => note.remove(), 2600);
  }

  // --------------------------------------------------------- volet « Outils »

  function toolsBack() {
    return h('div', { class: 'sav-nav' }, [
      h('button', { class: 'sav-link', text: '← Outils', onclick: () => emit('tools') }),
    ]);
  }

  /**
   * Outils occasionnels.
   * @param {{killSwitch: boolean, consignes: boolean, calibration: boolean}} view
   */
  function renderTools(view = {}) {
    const kill = h('input', { type: 'checkbox' });
    kill.checked = Boolean(view.killSwitch);
    kill.addEventListener('change', () => emit('killswitch', kill.checked));
    const tool = (title, text, event) =>
      h('li', {}, [
        h('button', { class: 'sav-tool', onclick: () => emit(event) }, [
          h('strong', { text: title }),
          h('span', { text }),
        ]),
      ]);
    show('outils').replaceChildren(
      h('div', { class: 'sav-title', text: 'Outils' }),
      h('ul', { class: 'sav-tools' }, [
        tool('Mettre à jour l\'historique', 'Relit les conversations déjà lues, sans rien envoyer. C\'est l\'étape 1 de « Ma journée ».', 'history'),
        tool('Options et consignes', 'Importer vos messages, exporter les conversations, régler la connexion.', 'options'),
        tool('Vérifier la lecture de la page', 'À utiliser si le panneau ne lit plus les conversations.', 'health'),
        view.calibration ? tool('Calibrer l\'interface', 'Indiquer à la main où se trouvent les messages et le champ de saisie.', 'calibrate') : null,
        h('li', {}, [
          h('label', { class: 'sav-switch' }, [
            kill,
            h('span', {}, [
              h('strong', { text: 'Coupe-circuit' }),
              h('span', {
                text: view.consignes
                  ? 'Bloque tout envoi automatique. Avec vos consignes, tout est déjà proposé en brouillon.'
                  : 'Bloque tout envoi automatique : chaque réponse attend votre validation.',
              }),
            ]),
          ]),
        ]),
      ]),
    );
    expand();
  }

  /** Affiche le rapport de diagnostic de l'adaptateur DOM. */
  function renderHealth(report) {
    const LABELS = {
      messageList: 'Messages de la conversation',
      composer: 'Champ de saisie',
      sendButton: 'Bouton d\'envoi',
      customerName: 'Nom du client',
      outgoingSignature: 'Reconnaissance de vos messages',
      threadList: 'Liste des conversations',
    };
    const rows = Object.entries(report.found).map(([key, ok]) =>
      h('li', { class: ok ? 'sav-ok' : 'sav-ko', text: `${ok ? '✓' : '✗'} ${LABELS[key] || key}` }),
    );
    show('outils').replaceChildren(
      toolsBack(),
      h('div', { class: 'sav-title', text: 'Lecture de la page' }),
      h('ul', { class: 'sav-health' }, rows),
      report.ok
        ? h('p', {
            class: 'sav-ok',
            text: report.profile === 'whatnot'
              ? 'Messagerie Whatnot reconnue : lecture et réponse possibles.'
              : 'Le panneau peut lire et répondre.',
          })
        : h('p', {
            class: 'sav-ko',
            text: report.profile === 'whatnot'
              ? 'Ouvrez une conversation, puis relancez la vérification. Si un élément manque encore, envoyez le rapport ci-dessous.'
              : 'Éléments manquants : ouvrez une conversation, ou lancez « Calibrer l\'interface » depuis les outils.',
          }),
      h('p', {
        class: 'sav-muted sav-small',
        text: 'Pour un réglage à distance : le rapport décrit la page sans aucun texte de message ni pseudo.',
      }),
      h('div', { class: 'sav-actions' }, [
        h('button', { class: 'sav-btn', text: 'Rapport de structure', onclick: () => emit('report') }),
      ]),
    );
    expand();
  }

  /** Rapport de structure : a copier et transmettre pour un reglage a distance. */
  function renderReport(report, copied) {
    const area = h('textarea', { class: 'sav-textarea sav-report', readonly: 'readonly', spellcheck: 'false' });
    area.value = report;
    show('outils').replaceChildren(
      toolsBack(),
      h('div', { class: 'sav-title', text: 'Rapport de structure' }),
      h('p', {
        class: copied ? 'sav-ok' : 'sav-muted',
        text: copied
          ? 'Copié dans le presse-papiers : collez-le dans votre message.'
          : 'Sélectionnez tout le texte ci-dessous et copiez-le.',
      }),
      h('p', {
        class: 'sav-muted sav-small',
        text: 'Il ne contient ni texte de message ni pseudo : lettres remplacées par x, chiffres par 9. Vous pouvez le relire avant de l\'envoyer.',
      }),
      area,
      h('div', { class: 'sav-actions' }, [
        h('button', {
          class: 'sav-btn',
          text: 'Copier',
          onclick: () => {
            area.select();
            emit('copyReport', report);
          },
        }),
      ]),
    );
    expand();
  }

  /** Guide de calibration pas a pas. */
  function renderCalibration(step, total, instruction, onSkip) {
    show('outils').replaceChildren(
      h('div', { class: 'sav-title', text: `Calibration ${step}/${total}` }),
      h('p', { text: instruction }),
      h('p', {
        class: 'sav-muted',
        text: 'Cliquez sur l\'élément dans la page. Échap pour passer cette étape.',
      }),
      h('button', { class: 'sav-btn sav-btn-ghost', text: 'Passer', onclick: onSkip }),
    );
    expand();
  }

  // ------------------------------------------------------ volet « Dossiers »

  /**
   * Le relais ne repond pas, ou le jeton manque : quoi faire, en clair.
   * @param {{kind: 'relay'|'token'|'refused', detail?: string}} view
   */
  function renderSetup(view, handlers = {}) {
    const CASES = {
      relay: {
        title: 'Le relais ne répond pas',
        steps: [
          'Sur ce poste, lancez « Demarrer-SAV » (une fenêtre noire s\'ouvre : laissez-la ouverte).',
          'Revenez ici et cliquez « Réessayer ».',
        ],
      },
      token: {
        title: 'Il manque le jeton d\'accès',
        steps: [
          'Dans la fenêtre du relais, copiez la ligne « jeton d\'accès ».',
          'Ouvrez les options et collez-le dans « Jeton d\'accès », puis « Enregistrer ».',
        ],
      },
      refused: {
        title: 'Le relais refuse le jeton',
        steps: [
          'Le jeton enregistré ne correspond plus à celui du relais.',
          'Copiez celui affiché dans la fenêtre du relais et collez-le dans les options.',
        ],
      },
    };
    const info = CASES[view.kind] || CASES.relay;
    show('dossiers').replaceChildren(
      h('div', { class: 'sav-card sav-card-ko' }, [
        h('div', { class: 'sav-card-title', text: info.title }),
        h('ol', {}, info.steps.map((s) => h('li', { text: s }))),
      ]),
      view.detail ? h('p', { class: 'sav-muted sav-small', text: `Détail technique : ${view.detail}` }) : null,
      h('div', { class: 'sav-actions' }, [
        h('button', { class: 'sav-btn sav-btn-primary', text: 'Réessayer', onclick: () => handlers.onRetry?.() }),
        h('button', { class: 'sav-btn', text: 'Ouvrir les options', onclick: () => emit('options') }),
      ].filter(Boolean)),
    );
    setTodoCount(null);
  }

  /** « 3 j », « aujourd'hui », ou l'anciennete telle qu'affichee par la liste. */
  function ageText(item) {
    if (item.days === null || item.days === undefined || item.days === 0) return item.ageText || '';
    return `${item.days} j`;
  }

  const FOLLOW_TABS = [
    ['todo', 'À traiter', 'Conversations qui attendent une réponse'],
    ['resume', 'À reprendre', 'Dossiers préparés par Claude à partir de votre historique : la réponse est déjà écrite'],
    ['n1', 'Responsable', 'Dossiers passés au responsable (N+1), en attente de sa décision'],
    ['done', 'Traités', 'Dossiers classés'],
  ];
  let followTab = 'todo';
  // Accueil du volet : le parcours de la journee. Les listes s'ouvrent depuis lui.
  let followHome = true;

  /** « 1 dossier », « 3 dossiers ». */
  const count = (n, one, many) => `${n} ${n > 1 ? many : one}`;

  /** « aujourd'hui à 09:12 », « hier », « il y a 3 jours », « jamais ». */
  function when(iso) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return 'jamais';
    const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((startOfDay(new Date()) - startOfDay(new Date(ms))) / 86400000);
    const time = new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    if (days <= 0) return `aujourd'hui à ${time}`;
    if (days === 1) return `hier à ${time}`;
    return `il y a ${days} jours`;
  }

  /**
   * « Ma journée » : les etapes a faire chaque jour, dans l'ordre, avec ce
   * qu'il reste a chacune. La premiere etape non faite est mise en avant.
   */
  function dayHome(r, view, handlers) {
    const d = r.day || {};
    const groups = r.groups;
    const openList = (tab) => () => {
      followHome = false;
      followTab = tab;
      renderFollowUp(view, handlers);
    };
    const urgent = groups.resume.filter((item) => item.resume.priorite === 1).length;
    // Lecture de la liste arretee avant la fin : « rien en attente » ne prouve rien.
    const partial = r.reason === 'stopped';
    // Le relais compte tous les dossiers passes au responsable, meme ceux qui
    // ne sont plus dans la partie de la liste qui a ete lue.
    const waiting = Math.max(groups.n1.length, d.waitingManager || 0);
    const steps = [
      {
        key: 'historique',
        done: Boolean(d.historyToday),
        title: 'Mettre à jour l\'historique',
        text: d.historyAt
          ? `Dernière mise à jour : ${when(d.historyAt)}.${r.unknown ? ` Reste à relire : ${count(r.unknown, 'conversation', 'conversations')}.` : ''}`
          : 'Pas encore fait sur ce poste. Les conversations non lues ne sont jamais ouvertes.',
        button: d.historyToday ? 'Refaire' : 'Mettre à jour',
        onclick: handlers.onHistory,
      },
      {
        key: 'todo',
        done: groups.todo.length === 0 && !partial,
        title: 'Répondre aux nouveaux messages',
        text: groups.todo.length
          ? `${count(groups.todo.length, 'conversation attend', 'conversations attendent')} une réponse.`
          : partial
            ? 'Rien trouvé, mais la liste n\'a été lue qu\'en partie : cliquez « Actualiser ».'
            : 'Aucune conversation en attente.',
        button: 'Ouvrir',
        onclick: openList('todo'),
      },
      r.consignes || groups.resume.length
        ? {
            key: 'resume',
            done: groups.resume.length === 0 && !partial,
            title: 'Reprendre les dossiers préparés',
            text: groups.resume.length
              ? `${count(groups.resume.length, 'dossier', 'dossiers')} avec la réponse déjà écrite${urgent ? `, dont ${count(urgent, 'urgent', 'urgents')}` : ''}.`
              : r.missingList?.length
                ? `Aucun dans la liste lue (${r.missingList.length} non retrouvés).`
                : 'Tous les dossiers préparés sont classés.',
            button: 'Ouvrir',
            onclick: openList('resume'),
          }
        : {
            key: 'resume',
            done: false,
            optional: true,
            title: 'Reprendre les dossiers préparés',
            text: 'Aucun fichier de consignes chargé : importez celui que Claude a préparé à partir de votre historique.',
            button: 'Importer',
            onclick: () => handlers.onOptions?.('consignes'),
          },
      {
        key: 'rapport',
        done: Boolean(d.reportToday),
        title: 'Envoyer le rapport au responsable',
        text: `${count(d.sentToday || 0, 'réponse envoyée', 'réponses envoyées')} aujourd'hui · ${count(waiting, 'dossier attend', 'dossiers attendent')} sa décision.${d.reportToday ? ` Rapport copié ou envoyé ${when(d.reportAt)}.` : ''}`,
        button: d.reportToday ? 'Refaire' : 'Préparer',
        onclick: handlers.onReport,
      },
    ];
    const next = steps.find((step) => !step.done && !step.optional);

    const nodes = [
      h('div', { class: 'sav-day-title' }, [
        h('span', { text: 'Ma journée' }),
        h('span', { class: 'sav-muted', text: new Date().toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }) }),
      ]),
      h(
        'ol',
        { class: 'sav-day' },
        steps.map((step, index) =>
          h('li', { class: `sav-step${step.done ? ' sav-step-done' : ''}${step === next ? ' sav-step-next' : ''}`, 'data-step': step.key }, [
            h('span', { class: 'sav-step-n', text: step.done ? '✓' : String(index + 1) }),
            h('div', { class: 'sav-step-body' }, [
              h('div', { class: 'sav-step-title', text: step.title }),
              h('div', { class: 'sav-step-text', text: step.text }),
            ]),
            h('button', { class: `sav-btn sav-btn-small${step === next ? ' sav-btn-primary' : ''}`, text: step.button, onclick: step.onclick }),
          ]),
        ),
      ),
      next ? null : h('div', { class: 'sav-card sav-card-ok', text: 'Journée à jour : tout est traité et le rapport est transmis. 🎉' }),
      h('div', { class: 'sav-day-week' }, [
        h('div', { class: 'sav-step-body' }, [
          h('div', { class: 'sav-step-title', text: 'Une fois par semaine : faire analyser l\'historique par Claude' }),
          h('div', {
            class: 'sav-step-text',
            text: `Dernier export : ${when(d.exportAt)} · consignes importées : ${d.consignes ? when(d.consignes.importedAt) : 'jamais'}.`,
          }),
        ]),
        h('button', { class: 'sav-btn sav-btn-small', text: 'Exporter', title: 'Ouvrir les options : export CSV puis import du fichier de Claude', onclick: () => handlers.onOptions?.('suivi') }),
      ]),
      h('div', { class: 'sav-foot' }, [
        h('span', {}, [
          h('button', { class: 'sav-link', text: `Chez le responsable (${groups.n1.length})`, onclick: openList('n1') }),
          h('span', { text: ' · ' }),
          h('button', { class: 'sav-link', text: `Traités (${groups.done.length})`, onclick: openList('done') }),
        ]),
        h('button', { class: 'sav-btn sav-btn-small', text: 'Actualiser', title: 'Relire la liste des conversations Whatnot', onclick: handlers.onRefresh }),
      ]),
      r.readAt
        ? h('p', {
            class: 'sav-muted sav-small sav-read-at',
            text: `Liste des conversations lue à ${new Date(r.readAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}${partial ? ', en partie seulement' : ''}. Elle est relue d'elle-même au bout d'un quart d'heure.`,
          })
        : null,
    ];
    return nodes;
  }

  /** Revient a « Ma journée » au prochain affichage du volet. */
  function showHome() {
    followHome = true;
  }

  /** Ou en est le dossier. L'anciennete est deja affichee a droite du nom. */
  function followLine(item) {
    if (item.kind === 'unread') return 'Non lue';
    if (item.kind === 'unanswered') return 'Le client attend votre réponse';
    if (item.kind === 'check') return 'Répondu, mais le client avait relancé : à vérifier';
    if (item.kind === 'awaiting_customer') return 'Vous attendez sa réponse';
    if (item.kind === 'moved') return 'Le client a écrit en dernier';
    if (item.kind === 'unknown') return 'A bougé depuis la dernière mise à jour';
    if (item.kind === 'answered') return 'Répondu';
    return 'Clos';
  }

  function followItem(item, tab, handlers) {
    const stop = (fn) => (event) => {
      event.stopPropagation();
      fn();
    };
    const small = (text, mark, title) =>
      h('button', { class: 'sav-btn sav-btn-small', text, title, onclick: stop(() => handlers.onMark(item, mark)) });
    const actions = [];
    if (tab === 'todo' || tab === 'resume' || tab === 'waiting') actions.push(small('Traité', 'traite', 'Classer sans répondre'), small('Responsable', 'n1', 'Passer au responsable (N+1) pour décision'));
    else if (tab === 'n1') actions.push(small('Traité', 'traite'), small('À traiter', 'a_traiter', 'Remettre dans les dossiers à traiter'));
    else actions.push(small('À traiter', 'a_traiter', 'Remettre dans les dossiers à traiter'));

    const lines = [
      h('div', { class: 'sav-follow-head' }, [
        item.resume ? h('span', { class: `sav-pill sav-pill-p${item.resume.priorite}`, text: `P${item.resume.priorite}`, title: `Priorité ${item.resume.priorite}` }) : null,
        h('span', { class: 'sav-follow-name', text: item.name }),
        h('span', { class: 'sav-follow-age', text: ageText(item) }),
      ]),
      // Deuxieme ligne : ou en est le dossier, et les deux gestes rapides.
      h('div', { class: 'sav-follow-line' }, [
        h('span', { class: item.resume ? 'sav-follow-subject' : 'sav-follow-state', text: item.resume ? item.resume.sujet : followLine(item) }),
        h('span', { class: 'sav-follow-actions' }, actions),
      ]),
    ];
    // Un dossier classe n'a plus rien a signaler : sa ligne reste courte.
    const live = tab !== 'done';
    if (live && item.resume?.raison) lines.push(h('span', { class: 'sav-follow-state', text: item.resume.raison }));
    // Etat du colis, lu chez Whatnot : visible sans ouvrir le dossier.
    if (live && item.parcel?.text) {
      lines.push(
        h('span', { class: 'sav-follow-parcel' }, [
          h('span', { class: `sav-state sav-state-${item.parcel.state || 'unknown'}`, text: 'Colis' }),
          h('span', { text: item.parcel.text }),
        ]),
      );
      if (item.parcel.alert) lines.push(h('span', { class: 'sav-follow-check', text: item.parcel.alert }));
    }
    if (live && item.resume?.verification) lines.push(h('span', { class: 'sav-follow-check', text: `À vérifier : ${item.resume.verification}` }));
    if (live && item.blocked?.date_limite_whatnot) {
      lines.push(h('span', { class: 'sav-follow-check', text: `Limite Whatnot : ${item.blocked.date_limite_whatnot}` }));
    }
    if (item.mark?.stale) lines.push(h('span', { class: 'sav-follow-check', text: 'Le client a réécrit depuis' }));
    if (tab === 'resume') {
      if (item.kind === 'unread') lines.push(h('span', { class: 'sav-follow-check', text: 'Le client a réécrit depuis l\'export : relisez avant d\'envoyer' }));
      const gaps = item.resume.aCompleter || [];
      lines.push(
        h('span', { class: 'sav-follow-reply' }, [
          h('span', {
            class: `sav-reply-tag${gaps.length ? ' sav-reply-tag-gap' : ''}`,
            text: gaps.length ? `À compléter : ${gaps.join(', ')}` : 'Réponse prête',
          }),
          h('span', { class: 'sav-reply-preview', text: item.resume.apercu || '' }),
        ]),
      );
    }

    const cold = tab !== 'done' && (item.resume?.priorite === 1 || item.days > 7);
    return h(
      'li',
      {
        class: `${cold ? 'sav-follow-cold' : ''}${item.current ? ' sav-follow-current' : ''}`,
        title: 'Ouvrir la conversation',
        tabindex: '0',
        onclick: () => handlers.onOpen(item),
        onkeydown: (event) => {
          if (event.key === 'Enter' && event.target === event.currentTarget) handlers.onOpen(item);
        },
      },
      lines.filter(Boolean),
    );
  }

  /**
   * Volet « Dossiers » : ce qui attend une reponse, ce qui attend le
   * responsable, ce qui est fait. Les noms viennent de la liste affichee par
   * Whatnot ; ils ne sont pas enregistres.
   * @param {object} view
   * @param {'running'|'done'|'unavailable'} view.phase
   * @param {number} [view.seen]
   * @param {object} [view.result] { groups: {todo, resume, n1, done, waiting}, seen, reason, unknown, missingList, consignes, whatnotApi }
   * @param {object} handlers onStop, onRefresh, onOpen, onMark, onHistory
   * @param {{activate?: boolean}} [options] `activate: false` met a jour sans changer de volet
   */
  function renderFollowUp(view, handlers = {}, { activate = true } = {}) {
    const pane = activate ? show('dossiers') : els.panes.dossiers;
    const nodes = [];
    if (view.phase === 'unavailable') {
      nodes.push(
        h('div', { class: 'sav-card' }, [
          h('div', { class: 'sav-card-title', text: 'Liste des conversations introuvable' }),
          h('span', { text: view.error || 'Ouvrez la messagerie Whatnot (tableau de bord vendeur, « Messages »).' }),
        ]),
        h('div', { class: 'sav-actions' }, [
          h('button', { class: 'sav-btn sav-btn-primary', text: 'Réessayer', onclick: handlers.onRefresh }),
        ]),
      );
      setTodoCount(null);
    } else if (view.phase === 'running') {
      nodes.push(
        h('p', { text: 'Lecture de la liste des conversations…' }),
        h('p', { class: 'sav-muted', text: `${count(view.seen || 0, 'conversation vue', 'conversations vues')}. Aucune n'est ouverte.` }),
        h('div', { class: 'sav-actions' }, [h('button', { class: 'sav-btn', text: 'Arrêter', onclick: handlers.onStop })]),
      );
    } else {
      const r = view.result;
      const groups = r.groups;
      setTodoCount(groups.todo.length + groups.resume.length);
      // L'onglet « À reprendre » n'existe que si un fichier de consignes est charge.
      const hasCases = Boolean(r.consignes || groups.resume.length || r.missingList?.length);
      const tabs = FOLLOW_TABS.filter(([key]) => key !== 'resume' || hasCases);
      if (followTab === 'resume' && !hasCases) followTab = 'todo';
      if (followHome) {
        pane.replaceChildren(...dayHome(r, view, handlers).filter(Boolean));
        if (activate) expand();
        return;
      }
      nodes.push(
        h('button', {
          class: 'sav-link sav-home-link',
          text: '← Ma journée',
          onclick: () => {
            followHome = true;
            renderFollowUp(view, handlers);
          },
        }),
      );

      nodes.push(
        h(
          'div',
          { class: 'sav-tabs' },
          // Libelle au-dessus, nombre en dessous : quatre colonnes egales, qui
          // tiennent dans le volet quel que soit le nombre de dossiers.
          tabs.map(([key, label, title]) =>
            h(
              'button',
              {
                class: `sav-tab${followTab === key ? ' sav-tab-on' : ''}${groups[key].length ? '' : ' sav-tab-zero'}`,
                title,
                'data-tab': key,
                'data-count': String(groups[key].length),
                'aria-pressed': followTab === key ? 'true' : 'false',
                'aria-label': `${label} : ${groups[key].length}`,
                onclick: () => {
                  followTab = key;
                  renderFollowUp(view, handlers);
                },
              },
              [h('span', { class: 'sav-tab-label', text: label }), h('span', { class: 'sav-tab-count', text: String(groups[key].length) })],
            ),
          ),
        ),
      );

      const list = groups[followTab];
      const limit = 80;
      if (!list.length) {
        const EMPTY = {
          todo: groups.resume.length
            ? `Aucune nouvelle conversation en attente. ${count(groups.resume.length, 'dossier', 'dossiers')} à reprendre dans l'onglet voisin.`
            : 'Rien à traiter pour l\'instant. 🎉',
          resume: r.missingList?.length
            ? 'Aucun dossier à reprendre n\'a été retrouvé dans la liste des conversations.'
            : 'Aucun dossier à reprendre : tout est classé. 🎉',
          n1: 'Aucun dossier en attente du responsable.',
          done: 'Aucun dossier marqué traité.',
        };
        nodes.push(h('div', { class: 'sav-card', text: EMPTY[followTab] }));
      } else {
        if (followTab === 'resume') {
          nodes.push(
            h('div', { class: 'sav-resume-head' }, [
              h('span', { text: 'Dossiers repérés dans votre historique. La réponse est déjà écrite : ouvrez, relisez, envoyez.' }),
              h('button', { class: 'sav-btn sav-btn-primary sav-btn-small', text: 'Commencer', title: 'Ouvrir le premier dossier', onclick: () => handlers.onOpen(list[0]) }),
            ]),
          );
        }
        if ((followTab === 'todo' || followTab === 'resume') && list.length > 1) {
          nodes.push(
            h('div', { class: 'sav-foot sav-sort' }, [
              h('span', { text: followTab === 'resume' ? 'Les plus urgents d\'abord : P1, puis P2, P3.' : 'Cliquez un dossier pour l\'ouvrir.' }),
              h('button', {
                class: 'sav-link',
                title: 'Changer l\'ordre de la liste',
                text: r.newestFirst ? 'Plus récents d\'abord ⇅' : 'Plus anciens d\'abord ⇅',
                onclick: handlers.onSort,
              }),
            ]),
          );
        }
        nodes.push(h('ul', { class: 'sav-follow' }, list.slice(0, limit).map((item) => followItem(item, followTab, handlers))));
        if (list.length > limit) nodes.push(h('p', { class: 'sav-muted sav-small', text: `… et ${list.length - limit} autres.` }));
      }
      if (followTab === 'resume' && r.missingList?.length) {
        nodes.push(
          h('details', { class: 'sav-follow-more' }, [
            h('summary', { text: `Non retrouvés dans la liste Whatnot (${r.missingList.length})` }),
            h('p', {
              class: 'sav-muted sav-small',
              text: 'Conversation trop ancienne pour la liste lue, ou historique collecté sur un autre poste. Leur réponse reste visible dans les options, onglet Consignes.',
            }),
            h('ul', { class: 'sav-missing' }, r.missingList.slice(0, 60).map((c) => h('li', {}, [
              h('span', { class: `sav-pill sav-pill-p${c.priorite}`, text: `P${c.priorite}` }),
              h('span', { text: c.sujet || `Dossier ${c.ref}` }),
            ]))),
          ]),
        );
      }
      if (followTab === 'resume' && list.length && r.whatnotApi === false) {
        nodes.push(
          h('div', { class: 'sav-foot' }, [
            h('span', { text: 'État des colis non vérifié : la clé Whatnot n\'est pas installée sur ce poste.' }),
            h('button', { class: 'sav-link', text: 'Comment faire', onclick: () => handlers.onOptions?.('demarrage') }),
          ]),
        );
      }
      if (followTab === 'todo' && groups.waiting.length) {
        nodes.push(
          h('details', { class: 'sav-follow-more' }, [
            h('summary', { text: `En attente du client (${groups.waiting.length})` }),
            h('ul', { class: 'sav-follow' }, groups.waiting.slice(0, 40).map((item) => followItem(item, 'waiting', handlers))),
          ]),
        );
      }

      const REASONS = { stopped: ' (lecture arrêtée)', horizon: ' (3 derniers mois)', max: ' (les plus récentes)' };
      nodes.push(
        h('div', { class: 'sav-foot' }, [
          h('span', {
            text: `${count(r.seen, 'conversation parcourue', 'conversations parcourues')} dans la liste Whatnot${REASONS[r.reason] || ''}, sans en ouvrir aucune.`,
          }),
          h('button', { class: 'sav-btn sav-btn-small', text: 'Actualiser', onclick: handlers.onRefresh }),
        ]),
        r.unknown
          ? h('div', { class: 'sav-foot' }, [
              h('span', {
                text: `${count(r.unknown, 'autre conversation n\'est pas', 'autres conversations ne sont pas')} à jour dans l'historique.`,
              }),
              h('button', { class: 'sav-link', text: 'Mettre à jour', onclick: handlers.onHistory }),
            ])
          : null,
      );
    }
    pane.replaceChildren(...nodes.filter(Boolean));
    if (activate) expand();
  }

  // ------------------------------------------------- rapport au responsable

  /**
   * Rapport de la journee, pret a partir par e-mail. L'outil n'envoie rien :
   * le salarie copie le texte ou ouvre sa messagerie.
   * @param {object} view { phase: 'loading'|'done'|'error', text, subject, summary, withNames, email, error }
   * @param {object} handlers onBack, onNames
   */
  function renderDayReport(view, handlers = {}) {
    const pane = show('dossiers');
    const back = h('button', { class: 'sav-link sav-home-link', text: '← Ma journée', onclick: handlers.onBack });
    const title = h('div', { class: 'sav-title', text: 'Rapport au responsable' });
    if (view.phase === 'loading') {
      pane.replaceChildren(back, title, h('p', { class: 'sav-muted', text: 'Préparation du rapport…' }));
      return;
    }
    if (view.phase === 'error') {
      pane.replaceChildren(back, title, h('div', { class: 'sav-card', text: `Rapport indisponible : ${view.error}` }));
      return;
    }
    const s = view.summary;
    const area = h('textarea', { class: 'sav-textarea sav-report', rows: '17', spellcheck: 'false' });
    area.value = view.text;
    const names = h('input', { type: 'checkbox', id: 'sav-report-names' });
    names.checked = view.withNames;
    names.addEventListener('change', () => {
      // Le texte est recompose : ne pas perdre en silence ce qui a ete ajoute.
      if (area.value !== view.text && !window.confirm('Le rapport va être recomposé : ce que vous avez ajouté à la main sera perdu. Continuer ?')) {
        names.checked = !names.checked;
        return;
      }
      handlers.onNames?.(names.checked);
    });
    // L'adresse est mise telle quelle dans le lien (un « @ » encode n'est pas
    // compris par toutes les messageries) : on n'accepte donc qu'une adresse simple.
    const email = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(view.email || '') ? view.email : '';
    // Dans un nouvel onglet : avec une messagerie web (Gmail…), ouvrir le lien
    // dans celui-ci ferait quitter Whatnot.
    const openMail = (href) => {
      const link = document.createElement('a');
      link.href = href;
      link.target = '_blank';
      link.rel = 'noopener';
      link.click();
    };

    const copy = async () => {
      try {
        await navigator.clipboard.writeText(area.value);
        return true;
      } catch {
        area.select();
        return false;
      }
    };
    const nodes = [
      back,
      title,
      h('p', {
        class: 'sav-muted sav-small',
        text: `${count(s.sent, 'réponse envoyée', 'réponses envoyées')}, ${count(s.classified, 'dossier classé', 'dossiers classés')} sans réponse, ${count(s.waiting, 'dossier', 'dossiers')} à décider. Vous pouvez compléter le texte avant de l'envoyer.`,
      }),
      area,
      h('label', { class: 'sav-report-names', for: 'sav-report-names', title: 'Sans les pseudos, les dossiers sont désignés par une référence et l\'état des colis n\'est pas joint' }, [
        names,
        h('span', { text: 'Nommer les clients par leur pseudo (et joindre l\'état de leur colis)' }),
      ]),
      h('div', { class: 'sav-actions' }, [
        h('button', {
          class: 'sav-btn sav-btn-primary sav-btn-wide',
          text: 'Copier le rapport',
          onclick: async () => {
            const copied = await copy();
            flash(copied ? 'Rapport copié : collez-le dans votre e-mail' : 'Texte sélectionné : Ctrl+C pour le copier');
            if (copied) handlers.onShared?.('copy');
          },
        }),
        h('button', {
          class: 'sav-btn',
          text: 'Ouvrir un e-mail',
          title: email ? `À : ${email}` : 'Sans adresse enregistrée : vous la saisirez dans l\'e-mail',
          onclick: async () => {
            // Un lien « mailto » trop long est coupe par certaines messageries :
            // au-dela, le texte est copie et il reste a le coller.
            const head = `mailto:${email}?subject=${encodeURIComponent(view.subject)}`;
            const full = `${head}&body=${encodeURIComponent(area.value)}`;
            if (full.length <= 1900) openMail(full);
            else {
              const copied = await copy();
              openMail(`${head}&body=${encodeURIComponent('(Collez ici le rapport : Ctrl+V)')}`);
              flash(copied ? 'Rapport copié : collez-le dans l\'e-mail (Ctrl+V)' : 'Copiez le texte puis collez-le dans l\'e-mail');
            }
            handlers.onShared?.('mail');
          },
        }),
      ]),
      email
        ? null
        : h('p', { class: 'sav-muted sav-small' }, [
            h('span', { text: 'Adresse du responsable non enregistrée : vous la saisirez dans l\'e-mail. ' }),
            h('button', { class: 'sav-link', text: 'L\'enregistrer une fois pour toutes', onclick: () => handlers.onOptions?.('demarrage') }),
          ]),
      h('p', { class: 'sav-muted sav-small', text: 'L\'outil n\'envoie aucun e-mail : c\'est vous qui l\'envoyez. Le rapport n\'est pas enregistré.' }),
    ];
    // Sans filtre, une ligne absente (null) s'afficherait en toutes lettres.
    pane.replaceChildren(...nodes.filter(Boolean));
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
    // Lancee depuis « Ma journée » (etape 1), on y revient ; sinon, aux outils.
    const back = view.home
      ? h('div', { class: 'sav-nav' }, [h('button', { class: 'sav-link', text: '← Ma journée', onclick: () => handlers.onHome?.() })])
      : toolsBack();
    const nodes = [view.phase === 'running' ? null : back, h('div', { class: 'sav-title', text: 'Mettre à jour l\'historique' })];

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
              text: `Au total : ${count(view.status.threads, 'conversation', 'conversations')}, du ${day(view.status.firstAt)} au ${day(view.status.lastAt)}.`,
            })
          : null,
        h('p', { class: 'sav-muted', text: 'Le suivi des dossiers est à jour avec ce qui vient d\'être lu.' }),
        h('div', { class: 'sav-actions' }, [
          h('button', { class: 'sav-btn sav-btn-primary', text: 'Voir les dossiers', title: 'Retour à « Ma journée », étape 2', onclick: handlers.onDossiers }),
          h('button', { class: 'sav-btn', text: 'Relancer', title: 'Refaire une mise à jour', onclick: handlers.onBack }),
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
          text: 'L\'outil relit vos conversations déjà lues (c\'est la « collecte ») pour savoir qui attend une réponse, et depuis quand. À faire une fois par jour : seules les conversations qui ont changé sont relues, cela prend quelques minutes.',
        }),
        h('p', {
          class: 'sav-muted',
          text:
            status && status.threads
              ? `Déjà collecté : ${count(status.threads, 'conversation', 'conversations')}, ${count(status.messages, 'message', 'messages')}, du ${day(status.firstAt)} au ${day(status.lastAt)}. La mise à jour reprend sans les relire.`
              : 'Rien n\'a encore été collecté.',
        }),
        // Rouge seulement quand rien n'est lu. Une conversation ou un seul des
        // deux a ecrit (nouveau message d'un client) est normale : pas d'alarme.
        preview
          ? h('p', {
              class: !preview.messages ? 'sav-ko' : preview.fromShop && preview.fromCustomer ? 'sav-ok' : 'sav-muted',
              text: preview.messages
                ? `Essai sur la conversation ouverte : ${count(preview.messages, 'message lu', 'messages lus')} (${preview.fromCustomer} du client, ${preview.fromShop} de la boutique), dates reconnues sur ${Math.round(preview.datedShare * 100)} %.${
                    preview.fromShop && preview.fromCustomer ? '' : ' Pour vérifier aussi la lecture de vos propres messages, ouvrez une conversation où vous avez déjà répondu.'
                  }`
                : 'Essai sur la conversation ouverte : aucun message lu. Ne lancez pas la mise à jour : envoyez le rapport de structure (Outils, « Vérifier la lecture de la page »).',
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
            text: 'Lancer la mise à jour',
            onclick: () =>
              handlers.onStart({
                months: Number(els.harvestMonths.value),
                maxThreads: Number(els.harvestMax.value),
              }),
          }),
        ]),
      );
    }
    show('outils').replaceChildren(...nodes.filter(Boolean));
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

  /** Numero de suivi, a copier d'un clic pour le coller dans une reponse. */
  function copyTracking(order) {
    if (!order.trackingNumber) return null;
    return h('button', {
      class: 'sav-link sav-order-copy',
      text: 'Copier le suivi',
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(order.trackingNumber);
          flash('Numéro de suivi copié');
        } catch {
          flash(`Suivi : ${order.trackingNumber}`);
        }
      },
    });
  }

  /**
   * Toutes les commandes du client, relues chez Whatnot au clic.
   * @param {HTMLElement} wrap bloc ou afficher la liste
   * @param {object} handlers onOrders
   */
  async function showCustomerOrders(wrap, button, handlers) {
    button.disabled = true;
    button.textContent = 'Lecture chez Whatnot…';
    const data = (await handlers.onOrders?.({ refresh: true })) || { error: 'indisponible' };
    const nodes = [];
    if (data.error) nodes.push(h('div', { class: 'sav-ko sav-order-origin', text: `Lecture impossible : ${data.error}` }));
    else if (!data.orders.length) {
      nodes.push(h('div', { class: 'sav-muted sav-order-origin', text: 'Aucune commande rattachée à ce client pour l\'instant.' }));
    } else {
      const time = new Date(data.checkedAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
      nodes.push(
        h('div', { class: 'sav-title', text: `Commandes du client (${data.orders.length + (data.more || 0)})` }),
        ...data.orders.map((order) =>
          h('div', { class: 'sav-order-entry' }, [
            orderCard(order),
            order.parcel ? h('div', { class: 'sav-order-line sav-order-parcel', text: order.parcel }) : null,
            order.alert ? h('div', { class: 'sav-follow-check', text: order.alert }) : null,
            copyTracking(order),
          ]),
        ),
        data.more ? h('div', { class: 'sav-muted sav-order-origin', text: `… et ${count(data.more, 'commande plus ancienne', 'commandes plus anciennes')}.` }) : null,
        h('div', {
          class: 'sav-muted sav-order-origin',
          text: data.stale ? 'Whatnot ne répond pas : dernier état connu.' : `Suivi relu chez Whatnot à ${time}.`,
        }),
      );
    }
    // La liste relue remplace la fiche affichee jusque-la.
    if (!data.error && data.orders.length) {
      for (const el of wrap.querySelectorAll(':scope > .sav-order, :scope > .sav-order-parcel, :scope > .sav-order-origin, :scope > .sav-order-tools > .sav-order-copy')) el.hidden = true;
    }
    const previous = wrap.querySelector('.sav-order-live');
    if (data.error && previous) {
      // Une relecture qui echoue ne doit pas effacer ce qui avait ete lu.
      previous.querySelector('.sav-order-error')?.remove();
      previous.appendChild(
        h('div', { class: 'sav-ko sav-order-origin sav-order-error', text: `Actualisation impossible : ${data.error}. Ci-dessus, le dernier état lu.` }),
      );
    } else {
      previous?.remove();
      wrap.appendChild(h('div', { class: 'sav-order-live' }, nodes.filter(Boolean)));
    }
    button.disabled = false;
    button.textContent = 'Actualiser le suivi';
  }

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
            text: `Colis regroupé avec ${count(order.siblingOrders, 'autre commande', 'autres commandes')}`,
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
    // Un clic : toutes les commandes du client, suivi relu a l'instant.
    const ordersButton = (label) => {
      const button = h('button', { class: 'sav-btn sav-btn-small', text: label });
      button.addEventListener('click', () => showCustomerOrders(wrap, button, handlers));
      return h('div', { class: 'sav-order-tools' }, [button]);
    };

    if (!order && decision.whatnotApi === false && !(decision.candidates || []).length) {
      // Sans cle Whatnot sur ce poste, rien ne peut etre verifie : on le dit.
      wrap.appendChild(
        h('div', { class: 'sav-order-off' }, [
          h('span', { text: 'Colis non vérifié : le suivi Whatnot n\'est pas branché sur ce poste.' }),
          handlers.onOptions ? h('button', { class: 'sav-link', text: 'Comment faire', onclick: () => handlers.onOptions?.('demarrage') }) : null,
        ]),
      );
      return wrap;
    }

    if (order) {
      wrap.appendChild(orderCard(order));
      if (order.parcel) wrap.appendChild(h('div', { class: 'sav-order-line sav-order-parcel', text: order.parcel }));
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
      if (order.verified !== false && handlers.onOrders) {
        const tools = ordersButton(order.otherOrders > 0 ? `Voir ses ${order.otherOrders + 1} commandes` : 'Actualiser le suivi');
        const copy = copyTracking(order);
        if (copy) tools.appendChild(copy);
        wrap.appendChild(tools);
      }
      return wrap;
    }

    const candidates = (decision.candidates || []).filter(Boolean);
    if (candidates.length) {
      wrap.appendChild(
        h('div', { class: 'sav-title', text: 'Commandes qui ressemblent à ce que décrit le client' }),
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
    const linkRow = h('div', { class: 'sav-link-row' }, [
      input,
      h('button', { class: 'sav-btn sav-btn-small', text: 'Rattacher', onclick: submit }),
    ]);
    if (candidates.length) wrap.appendChild(linkRow);
    else {
      wrap.appendChild(
        h('details', { class: 'sav-order-none' }, [
          h('summary', { text: 'Aucune commande rattachée à ce client — en rattacher une' }),
          linkRow,
        ]),
      );
    }
    return wrap;
  }

  window.SAV_PANEL = {
    mount,
    on,
    show,
    activePane,
    setStatus,
    setTodoCount,
    expand,
    isCollapsed,
    renderIdle,
    renderLoading,
    renderMessage,
    renderDecision,
    renderThreadNote,
    renderDone,
    renderSetup,
    renderTools,
    renderHealth,
    renderCalibration,
    renderHarvest,
    renderFollowUp,
    renderDayReport,
    showHome,
    renderReport,
    setSending,
    startCountdown,
    clearCountdown,
    flash,
  };
})();
