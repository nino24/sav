/**
 * Adaptateur DOM Whatnot.
 *
 * Whatnot n'expose pas d'API et son interface change sans preavis. Cet
 * adaptateur ne fait donc jamais confiance a un selecteur fige :
 *
 *  1. il essaie les selecteurs calibres (enregistres par le salarie) ;
 *  2. a defaut, il applique des heuristiques (le plus grand champ de saisie
 *     visible, le bouton dont le libelle ressemble a « Envoyer », le conteneur
 *     scrollable contenant le plus de blocs de texte repetes) ;
 *  3. si rien ne marche, `health()` dit precisement ce qui manque, et le mode
 *     calibration permet de designer les elements au clic — sans reinstaller
 *     l'extension ni toucher au code.
 *
 * Expose `window.SAV_ADAPTER` (les content scripts MV3 ne sont pas des modules).
 */

(() => {
  const FIELDS = ['threadList', 'messageList', 'outgoingMessage', 'composer', 'sendButton', 'customerName'];

  /** Selecteurs calibres, charges depuis chrome.storage. */
  let calibrated = {};

  /** Signature de classe des messages sortants (deduite a la calibration). */
  let outgoingSignature = null;

  const SEND_LABELS = /^(envoyer|send|répondre|repondre|reply|valider)$/i;

  // ------------------------------------------------------------------ utils

  function visible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.05;
  }

  function area(el) {
    const r = el.getBoundingClientRect();
    return r.width * r.height;
  }

  function text(el) {
    return (el?.innerText || el?.textContent || '').trim();
  }

  /** Un token de classe genere par un bundler (hash) n'est pas un point d'ancrage fiable. */
  function looksGenerated(token) {
    if (!token) return true;
    if (token.length > 24) return true;
    if (/^[a-z]{1,3}[0-9]{2,}$/i.test(token)) return true;
    if (/[0-9a-f]{6,}/i.test(token)) return true;
    return false;
  }

  function stableClasses(el) {
    return [...(el.classList || [])].filter((t) => !looksGenerated(t));
  }

  /**
   * Construit un selecteur CSS raisonnablement stable pour un element.
   * Priorite : data-testid > aria-label > role+classe stable > chemin nth-child.
   */
  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.dataset?.testid) return `[data-testid="${cssEscape(el.dataset.testid)}"]`;
    const aria = el.getAttribute?.('aria-label');
    if (aria && aria.length < 60) return `${el.tagName.toLowerCase()}[aria-label="${cssEscape(aria)}"]`;
    if (el.id && !looksGenerated(el.id)) return `#${cssEscape(el.id)}`;

    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && node !== document.body && depth < 6) {
      let part = node.tagName.toLowerCase();
      const classes = stableClasses(node);
      if (classes.length) part += `.${classes.map(cssEscape).join('.')}`;
      else {
        const siblings = [...(node.parentElement?.children || [])].filter(
          (s) => s.tagName === node.tagName,
        );
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = node.parentElement;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function cssEscape(value) {
    return String(value).replace(/["\\]/g, '\\$&');
  }

  function query(field) {
    const selector = calibrated[field];
    if (!selector) return null;
    try {
      const found = [...document.querySelectorAll(selector)].filter(visible);
      return found[0] || null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------ heuristiques DOM

  /** Champ de saisie : le plus grand champ editable visible dans le bas de page. */
  function findComposer() {
    const explicit = query('composer');
    if (explicit) return explicit;
    const candidates = [
      ...document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'),
    ].filter(visible);
    if (!candidates.length) return null;
    // On privilegie le champ le plus bas, puis le plus grand : dans une
    // messagerie, le composer est en pied de conversation.
    return candidates.sort((a, b) => {
      const dy = b.getBoundingClientRect().top - a.getBoundingClientRect().top;
      if (Math.abs(dy) > 40) return dy;
      return area(b) - area(a);
    })[0];
  }

  /** Bouton d'envoi : libelle explicite, sinon bouton le plus proche du composer. */
  function findSendButton(composer) {
    const explicit = query('sendButton');
    if (explicit) return explicit;

    const buttons = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')]
      .filter(visible)
      .filter((b) => !b.disabled);

    const labelled = buttons.filter((b) => {
      const label = text(b) || b.getAttribute('aria-label') || b.title || '';
      return SEND_LABELS.test(label.trim());
    });
    if (labelled.length) return labelled[labelled.length - 1];

    if (!composer) return null;
    const anchor = composer.getBoundingClientRect();
    // Bouton le plus proche du champ de saisie, a droite ou juste en dessous.
    return (
      buttons
        .map((b) => {
          const r = b.getBoundingClientRect();
          const dist = Math.hypot(r.left - anchor.right, r.top - anchor.top);
          return { b, dist };
        })
        .filter((x) => x.dist < 400)
        .sort((a, b) => a.dist - b.dist)[0]?.b || null
    );
  }

  /**
   * Conteneur de messages : element scrollable contenant le plus grand nombre
   * d'enfants porteurs de texte de longueur comparable.
   */
  function findMessageList() {
    const explicit = query('messageList');
    if (explicit) return explicit;

    const scrollables = [...document.querySelectorAll('div, section, ul, ol, main')]
      .filter(visible)
      .filter((el) => el.scrollHeight > el.clientHeight + 40 && el.clientHeight > 150);

    let best = null;
    let bestScore = 0;
    for (const el of scrollables) {
      const rows = [...el.children].filter((c) => visible(c) && text(c).length > 0);
      if (rows.length < 2) continue;
      const withText = rows.filter((r) => text(r).length >= 2).length;
      const score = withText * Math.log2(1 + area(el));
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  /**
   * Determine si une ligne est un message sortant (boutique) ou entrant (client).
   * Trois signaux, du plus fiable au moins fiable :
   *  1. la signature de classe calibree
   *  2. l'alignement horizontal (les messages sortants sont a droite)
   *  3. la presence d'un avatar a gauche
   */
  function authorOf(row, listRect) {
    if (outgoingSignature) {
      if (matchesSignature(row, outgoingSignature)) return 'shop';
      return 'customer';
    }
    const r = row.getBoundingClientRect();
    const rowCenter = r.left + r.width / 2;
    const listCenter = listRect.left + listRect.width / 2;
    // Une bulle nettement a droite du centre est une reponse de la boutique.
    if (rowCenter - listCenter > listRect.width * 0.08) return 'shop';
    return 'customer';
  }

  function matchesSignature(row, signature) {
    if (signature.selector) {
      try {
        if (row.matches(signature.selector) || row.querySelector(signature.selector)) return true;
      } catch {
        /* selecteur devenu invalide */
      }
    }
    if (signature.classes?.length) {
      const own = new Set([...(row.classList || [])]);
      if (signature.classes.every((c) => own.has(c))) return true;
      for (const child of row.querySelectorAll('*')) {
        const set = new Set([...(child.classList || [])]);
        if (signature.classes.every((c) => set.has(c))) return true;
      }
    }
    return false;
  }

  /** Nom du client : selecteur calibre, sinon en-tete de conversation. */
  function findCustomerName() {
    const explicit = query('customerName');
    if (explicit) return text(explicit).split('\n')[0].slice(0, 60);

    const headings = [...document.querySelectorAll('h1, h2, h3, [role="heading"]')]
      .filter(visible)
      .map((h) => text(h))
      .filter((t) => t && t.length < 40);
    return headings[0] || '';
  }

  /** Identifiant de fil : le plus stable disponible dans l'URL, sinon le nom. */
  function threadIdFor(customerName) {
    const path = location.pathname + location.search;
    const idLike = path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (idLike) return idLike[1];
    const numeric = path.match(/\/(?:messages|conversations|chat|inbox)\/([\w-]{6,})/i);
    if (numeric) return numeric[1];
    return customerName ? `name:${customerName.toLowerCase()}` : '';
  }

  // -------------------------------------------------------------- lecture

  /**
   * Lit la conversation ouverte.
   * @param {number} maxMessages nombre de messages remontes (contexte du modele)
   * @returns {{threadId: string, customerName: string, messages: {author: string, text: string}[]}|null}
   */
  function readThread(maxMessages = 12) {
    const list = findMessageList();
    if (!list) return null;
    const listRect = list.getBoundingClientRect();

    const rows = [...list.children].filter((c) => visible(c) && text(c).length > 0);
    if (!rows.length) return null;

    const messages = rows
      .slice(-maxMessages)
      .map((row) => ({
        author: authorOf(row, listRect),
        text: normalizeMessage(text(row)),
      }))
      .filter((m) => m.text.length > 0);

    if (!messages.length) return null;

    const customerName = findCustomerName();
    return {
      threadId: threadIdFor(customerName),
      customerName,
      messages,
    };
  }

  /** Retire les horodatages et mentions d'etat collees au texte de la bulle. */
  function normalizeMessage(raw) {
    return raw
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .filter((line) => !/^(vu|lu|seen|delivered|envoyé|envoye|sent)$/i.test(line))
      .filter((line) => !/^\d{1,2}:\d{2}(\s?(am|pm))?$/i.test(line))
      .join('\n')
      .slice(0, 2000);
  }

  // -------------------------------------------------------------- ecriture

  /**
   * Ecrit le texte dans le champ de saisie. Utilise les evenements natifs pour
   * que React enregistre la valeur (une affectation directe de `.value` est
   * ignoree par les champs controles).
   * @returns {boolean}
   */
  function fillComposer(value) {
    const composer = findComposer();
    if (!composer) return false;
    composer.focus();

    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      const proto = composer.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(proto.prototype, 'value')?.set;
      setter?.call(composer, value);
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      composer.dispatchEvent(new Event('change', { bubbles: true }));
      return composer.value === value;
    }

    // Champ contenteditable : on passe par l'API d'edition du navigateur pour
    // declencher les memes evenements qu'une frappe reelle.
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    selection.removeAllRanges();
    selection.addRange(range);
    const inserted = document.execCommand('insertText', false, value);
    if (!inserted) {
      composer.textContent = value;
      composer.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }));
    }
    return text(composer).includes(value.slice(0, 40));
  }

  /**
   * Declenche l'envoi. Bouton d'abord, Entree en repli.
   * @returns {boolean}
   */
  function submit() {
    const composer = findComposer();
    const button = findSendButton(composer);
    if (button && !button.disabled) {
      button.click();
      return true;
    }
    if (composer) {
      const opts = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true };
      composer.dispatchEvent(new KeyboardEvent('keydown', opts));
      composer.dispatchEvent(new KeyboardEvent('keypress', opts));
      composer.dispatchEvent(new KeyboardEvent('keyup', opts));
      return true;
    }
    return false;
  }

  /** Ecrit puis envoie. Verifie que le champ s'est vide (signe d'un envoi reussi). */
  async function sendReply(value) {
    if (!fillComposer(value)) return { ok: false, error: 'Champ de saisie introuvable' };
    await sleep(150);
    if (!submit()) return { ok: false, error: "Bouton d'envoi introuvable" };
    await sleep(600);
    const composer = findComposer();
    const emptied = !composer || (composer.value ?? text(composer)).trim() === '';
    return emptied
      ? { ok: true }
      : { ok: false, error: "Le champ n'a pas ete vide : l'envoi a peut-etre echoue" };
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // ------------------------------------------------------------- diagnostic

  /** Etat de sante de l'adaptateur : ce qui est trouve, ce qui manque. */
  function health() {
    const composer = findComposer();
    const found = {
      messageList: Boolean(findMessageList()),
      composer: Boolean(composer),
      sendButton: Boolean(findSendButton(composer)),
      customerName: Boolean(findCustomerName()),
      outgoingSignature: Boolean(outgoingSignature),
    };
    const missing = Object.entries(found)
      .filter(([, ok]) => !ok)
      .map(([k]) => k);
    return {
      ok: found.messageList && found.composer && found.sendButton,
      found,
      missing,
      calibrated: Object.keys(calibrated),
      // Sans signature calibree, la distinction client/boutique repose sur
      // l'alignement : ca marche souvent, mais ca merite une verification.
      authorDetection: outgoingSignature ? 'calibree' : 'heuristique (alignement)',
    };
  }

  // ------------------------------------------------------------ calibration

  let pickerCleanup = null;

  /**
   * Mode calibration : le prochain clic du salarie designe l'element demande.
   * @param {string} field
   * @param {(result: {field: string, selector: string, signature?: object}) => void} done
   */
  function startPicker(field, done) {
    stopPicker();
    document.body.classList.add('sav-picking');

    const overlay = document.createElement('div');
    overlay.className = 'sav-picker-highlight';
    document.body.appendChild(overlay);

    const onMove = (event) => {
      const el = document.elementFromPoint(event.clientX, event.clientY);
      if (!el || el.closest('.sav-panel')) return;
      const r = el.getBoundingClientRect();
      Object.assign(overlay.style, {
        top: `${r.top}px`,
        left: `${r.left}px`,
        width: `${r.width}px`,
        height: `${r.height}px`,
      });
    };

    const onClick = (event) => {
      const el = document.elementFromPoint(event.clientX, event.clientY);
      if (!el || el.closest('.sav-panel')) return;
      event.preventDefault();
      event.stopPropagation();
      const selector = buildSelector(el);
      const result = { field, selector };
      if (field === 'outgoingMessage') {
        result.signature = { selector, classes: [...(el.classList || [])] };
      }
      stopPicker();
      done(result);
    };

    const onKey = (event) => {
      if (event.key === 'Escape') {
        stopPicker();
        done(null);
      }
    };

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);

    pickerCleanup = () => {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      document.body.classList.remove('sav-picking');
    };
  }

  function stopPicker() {
    pickerCleanup?.();
    pickerCleanup = null;
  }

  function setCalibration({ selectors = {}, signature = null } = {}) {
    calibrated = { ...selectors };
    outgoingSignature = signature;
  }

  window.SAV_ADAPTER = {
    FIELDS,
    readThread,
    fillComposer,
    submit,
    sendReply,
    health,
    startPicker,
    stopPicker,
    setCalibration,
    buildSelector,
    // exposes pour le debogage depuis la console
    _internals: { findComposer, findSendButton, findMessageList, findCustomerName, threadIdFor },
  };
})();
