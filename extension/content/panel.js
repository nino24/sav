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
    draft: { text: 'A valider', cls: 'sav-badge-draft' },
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
    els.statusText = h('span', { class: 'sav-status-text', text: 'Relais non contacte' });

    const header = h('div', { class: 'sav-header' }, [
      els.statusDot,
      els.statusText,
      h('button', {
        class: 'sav-icon-btn',
        title: 'Reduire',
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
    const badge = ACTION_LABELS[decision.action] || ACTION_LABELS.draft;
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

    if (decision.reasons?.length) {
      nodes.push(
        h('div', { class: 'sav-reasons' }, [
          h('div', {
            class: 'sav-reasons-title',
            text:
              decision.action === 'escalate'
                ? 'Motifs d\'escalade'
                : 'Pourquoi cette reponse n\'est pas envoyee seule',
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
          h('div', { class: 'sav-reasons-title', text: 'Informations a recuperer' }),
          h(
            'ul',
            {},
            decision.missingInformation.map((r) => h('li', { text: r })),
          ),
        ]),
      );
    }

    const initialText = decision.reply?.text || decision.draft || '';
    els.textarea = h('textarea', { class: 'sav-textarea', rows: '10' });
    els.textarea.value = initialText;
    nodes.push(els.textarea);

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
              handlers.onSend?.(els.textarea.value, initialText);
            },
          }),
        ]),
      );
    } else {
      nodes.push(
        h('div', { class: 'sav-actions' }, [
          h('button', {
            class: 'sav-btn sav-btn-primary',
            text: initialText ? 'Envoyer' : 'Rien a envoyer',
            disabled: initialText ? null : 'disabled',
            onclick: () => handlers.onSend?.(els.textarea.value, initialText),
          }),
          h('button', {
            class: 'sav-btn',
            text: 'Copier',
            onclick: async () => {
              await navigator.clipboard.writeText(els.textarea.value);
              flash('Copie dans le presse-papier');
            },
          }),
          h('button', {
            class: 'sav-btn sav-btn-ghost',
            text: 'Ignorer',
            onclick: () => handlers.onIgnore?.(),
          }),
        ]),
      );
    }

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
      h('div', { class: 'sav-reasons-title', text: 'Elements detectes dans la page' }),
      h('ul', { class: 'sav-health' }, rows),
      h('p', { class: 'sav-muted', text: `Detection de l'auteur : ${report.authorDetection}` }),
      report.ok
        ? h('p', { class: 'sav-ok', text: 'L\'adaptateur peut lire et repondre.' })
        : h('p', {
            class: 'sav-ko',
            text: 'Elements manquants : lancez « Calibrer l\'interface ».',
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
        text: 'Cliquez sur l\'element dans la page. Echap pour passer cette etape.',
      }),
      h('button', { class: 'sav-btn sav-btn-ghost', text: 'Passer', onclick: onSkip }),
    );
    expand();
  }

  const FULFILLMENT_LABELS = {
    pending: 'En preparation',
    shipped: 'Expediee',
    delivered: 'Livree',
    cancelled: 'Annulee',
  };

  const MATCH_LABELS = {
    buyer: 'acheteur identifie par Whatnot',
    link: 'rattachee par un salarie',
    csv: 'identifiee par l\'export',
    reference: 'numero cite par le client',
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
        lines.push(h('div', { class: 'sav-order-line', text: `A expedier au plus tard ${order.shipByDate}` }));
      }
      if (order.siblingOrders > 0) {
        lines.push(
          h('div', {
            class: 'sav-order-line sav-muted',
            text: `Colis regroupe avec ${order.siblingOrders} autre(s) commande(s)`,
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
            h('span', { text: 'Commande trouvee par le numero cite. Est-ce bien celle de ce client ?' }),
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
        h('div', { class: 'sav-reasons-title', text: 'Commandes qui ressemblent a ce que decrit le client' }),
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
          text: 'Aucune commande rattachee a ce client pour l\'instant.',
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
    startCountdown,
    clearCountdown,
    flash,
  };
})();
