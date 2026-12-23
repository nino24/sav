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
    // Les classes a variante (« hover:bg-… », « w-(--size) ») cassent un
    // selecteur si elles ne sont pas echappees : on s'en passe.
    return [...(el.classList || [])].filter((t) => /^[\w-]+$/.test(t) && !looksGenerated(t));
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
    // Sur la messagerie Whatnot, la structure de la page fait foi : un
    // selecteur calibre a la main y est moins sur que les reperes de la page.
    if (wnActive()) return null;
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
    if (wnActive()) {
      const input = [...document.querySelectorAll(WN.input)].find(visible);
      if (input) return input;
    }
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
    if (wnActive() && composer) {
      // Whatnot : le bouton est accole au champ, juste apres lui. Il est
      // grise tant que le champ est vide — c'est quand meme lui.
      let scope = composer.parentElement;
      for (let depth = 0; scope && depth < 3; depth += 1, scope = scope.parentElement) {
        const after = [...scope.querySelectorAll('button, [role="button"], input[type="submit"]')]
          .filter(visible)
          .filter((b) => composer.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
        if (after.length) return after[0];
      }
    }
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
    if (wnActive()) return wnThread()?.list || null;
    const explicit = query('messageList');
    if (explicit) return unwrapRows(explicit, 2);

    // Zones qui defilent, ou qui defileraient si la conversation etait plus
    // longue : un fil de trois messages ne deborde pas, mais reste le fil.
    let scrollables = [...document.querySelectorAll('div, section, ul, ol, main')]
      .filter(visible)
      .filter((el) => {
        if (el.clientHeight <= 150 || el.closest('.sav-panel')) return false;
        if (el.scrollHeight > el.clientHeight + 40) return true;
        const overflow = getComputedStyle(el).overflowY;
        return overflow === 'auto' || overflow === 'scroll';
      });

    // Le fil est la zone qui surmonte le champ de saisie. Sans ce critere, la
    // liste des conversations (souvent plus fournie) passerait pour le fil.
    const composer = findComposer();
    if (composer) {
      const c = composer.getBoundingClientRect();
      const above = scrollables.filter((el) => {
        const r = el.getBoundingClientRect();
        const overlap = Math.min(r.right, c.right) - Math.max(r.left, c.left);
        return overlap > c.width * 0.5 && r.top < c.top && !el.contains(composer);
      });
      if (above.length) scrollables = above;
    }

    // Une zone defilante enveloppe souvent ses messages dans un conteneur
    // unique : les lignes sont alors un niveau plus bas.
    const candidates = [];
    for (const el of scrollables) {
      const inner = unwrapRows(el, 2);
      const rows = textRows(inner);
      if (rows.length < 2) continue;
      const withText = rows.filter((r) => text(r).length >= 2).length;
      candidates.push({ el: inner, rows: rows.length, score: withText * Math.log2(1 + area(el)) });
    }
    if (!candidates.length) return null;
    let best = candidates.reduce((a, b) => (b.score > a.score ? b : a));
    // Entre un conteneur et l'un de ses descendants qui porte au moins autant
    // de lignes, le descendant est le fil ; l'autre n'est que son cadre
    // (en-tete + fil, par exemple).
    for (let pass = 0; pass < 4; pass += 1) {
      const deeper = candidates.find((c) => c !== best && best.el.contains(c.el) && c.rows >= best.rows);
      if (!deeper) break;
      best = deeper;
    }
    return best.el;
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
    const r = contentRect(row);
    const rowCenter = r.left + r.width / 2;
    const listCenter = listRect.left + listRect.width / 2;
    // Une bulle nettement a droite du centre est une reponse de la boutique.
    if (rowCenter - listCenter > listRect.width * 0.08) return 'shop';
    return 'customer';
  }

  /**
   * Rectangle de ce qu'une ligne contient reellement. Une ligne occupe souvent
   * toute la largeur du fil, la bulle etant poussee a droite a l'interieur :
   * c'est la position de la bulle qui dit qui parle, pas celle de la ligne.
   */
  function contentRect(row) {
    let node = row;
    for (let depth = 0; depth < 5; depth += 1) {
      const children = [...node.children].filter(visible);
      if (children.length !== 1) break;
      node = children[0];
    }
    const children = [...node.children].filter(visible);
    if (node === row && children.length > 1) {
      const rects = children.map((c) => c.getBoundingClientRect());
      const left = Math.min(...rects.map((x) => x.left));
      const right = Math.max(...rects.map((x) => x.right));
      return { left, width: right - left };
    }
    return node.getBoundingClientRect();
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
    if (wnActive()) {
      const title = [...document.querySelectorAll(WN.title)].find(visible);
      if (title) return text(title).split('\n')[0].trim().slice(0, 60);
    }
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
    if (wnActive()) return wnReadThread(maxMessages);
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

  // ------------------------------------------------------------ historique
  //
  // Lecture seule : ces fonctions parcourent la liste des conversations et
  // lisent les fils. Elles n'ecrivent jamais dans le champ de saisie et ne
  // cliquent sur rien d'autre qu'une ligne de la liste (ou un bouton « messages
  // precedents »).

  const OLDER_LABELS = /(messages? pr[ée]c[ée]dents?|plus anciens|voir plus|charger plus|afficher plus|load (more|earlier|older)|show (more|earlier|older)|earlier messages|older messages)/i;

  function textRows(el) {
    return [...(el?.children || [])].filter((c) => visible(c) && text(c).length > 0);
  }

  /**
   * Descend dans les enveloppes a enfant unique jusqu'au niveau des lignes.
   * @param {number} min nombre de lignes attendu sous l'enveloppe pour descendre
   */
  function unwrapRows(el, min) {
    let node = el;
    for (let depth = 0; node && depth < 4; depth += 1) {
      const rows = textRows(node);
      if (rows.length === 1 && textRows(rows[0]).length >= min) node = rows[0];
      else break;
    }
    return node;
  }

  function unwrapList(el) {
    return unwrapRows(el, 3);
  }

  /** Premier ancetre (ou l'element lui-meme) qui defile verticalement. */
  function scrollerOf(el) {
    let node = el;
    while (node && node !== document.body && node.nodeType === 1) {
      const overflow = getComputedStyle(node).overflowY;
      if ((overflow === 'auto' || overflow === 'scroll') && node.scrollHeight > node.clientHeight + 20) {
        return node;
      }
      node = node.parentElement;
    }
    return null;
  }

  /**
   * A partir d'un element clique dans une ligne de la liste des conversations,
   * remonte jusqu'au conteneur des lignes : le premier ancetre dont le parent
   * porte au moins trois enfants de meme balise.
   */
  function listContainerFor(el) {
    let node = el;
    while (node && node.parentElement && node !== document.body) {
      const parent = node.parentElement;
      const alike = [...parent.children].filter((c) => c.tagName === node.tagName && visible(c));
      if (alike.length >= 3) return parent;
      node = parent;
    }
    return null;
  }

  /** Une ligne de conversation se clique : lien, role, ou curseur « main ». */
  function looksClickable(row) {
    if (row.matches('a[href], button, [role="link"], [role="button"], [role="option"], [role="listitem"], [role="row"], [tabindex]')) return true;
    if (row.querySelector('a[href], [role="link"], [role="button"]')) return true;
    return getComputedStyle(row).cursor === 'pointer';
  }

  /**
   * Liste des conversations : selecteur calibre, sinon le conteneur de lignes
   * cliquables le plus fourni situe hors de la zone des messages.
   */
  function findThreadList() {
    if (wnActive()) return document.querySelector(WN.inbox)?.querySelector(WN.items) || null;
    const explicit = query('threadList');
    if (explicit) return unwrapList(explicit);

    const messages = findMessageList();
    const candidates = [...document.querySelectorAll('ul, ol, nav, aside, section, div')].filter(visible);
    let best = null;
    let bestScore = 0;
    for (const el of candidates) {
      if (el.closest('.sav-panel')) continue;
      if (messages && (el === messages || el.contains(messages) || messages.contains(el))) continue;
      const rows = textRows(el);
      if (rows.length < 3) continue;
      const sameTag = rows.filter((r) => r.tagName === rows[0].tagName).length;
      if (sameTag < rows.length * 0.8) continue;
      const clickable = rows.filter(looksClickable).length;
      if (clickable < rows.length * 0.8) continue;
      // Des lignes de hauteur comparable : une liste, pas une mise en page.
      const heights = rows.map((r) => r.getBoundingClientRect().height);
      const tallest = Math.max(...heights);
      if (tallest > 220 || Math.min(...heights) < tallest * 0.4) continue;
      const score = rows.length * Math.log2(2 + el.getBoundingClientRect().height);
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  }

  /** Position de defilement de la liste des conversations (0 si elle ne defile pas). */
  function threadListPosition() {
    const list = findThreadList();
    return (list && scrollerOf(list)?.scrollTop) || 0;
  }

  /** Replace la liste des conversations a une position donnee. */
  async function scrollThreadListTo(top, { wait = 350 } = {}) {
    const list = findThreadList();
    const scroller = list && scrollerOf(list);
    if (!scroller) return false;
    scroller.scrollTop = Math.max(0, top);
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    await sleep(wait);
    return true;
  }

  /**
   * Ouvre la conversation d'un client donne, en la cherchant dans la liste :
   * d'abord la ou elle a ete vue, puis depuis le haut. Reserve a la messagerie
   * Whatnot, ou chaque ligne porte un nom.
   * @param {string} name pseudo affiche dans la liste
   * @param {{position?: number}} [hint] position de la liste ou la ligne a ete vue
   * @returns {Promise<boolean>}
   */
  async function openThreadByName(name, { position } = {}) {
    if (!wnActive() || !name) return false;
    const find = () => wnListThreads().find((row) => sameName(row.name, name));
    let row = find();
    if (!row && Number.isFinite(position)) {
      await scrollThreadListTo(position - 100);
      row = find();
    }
    if (!row) {
      await scrollThreadListTo(0);
      let stuck = 0;
      for (let step = 0; step < 150 && !row && stuck < 3; step += 1) {
        row = find();
        if (row) break;
        stuck = (await scrollThreadList({ wait: 300 })) ? 0 : stuck + 1;
        row = find();
      }
    }
    return row ? wnOpenThread(row.el) : false;
  }

  /**
   * Lignes visibles de la liste des conversations.
   * @returns {{el: Element, key: string}[]} `key` : texte de la ligne, sert d'empreinte
   */
  function listThreads() {
    if (wnActive()) return wnListThreads();
    const list = findThreadList();
    if (!list) return [];
    return textRows(list).map((el) => ({
      el,
      key: text(el).replace(/\s+/g, ' ').slice(0, 240),
      // Hors Whatnot, rien ne dit de facon sure si une conversation est lue.
      unread: null,
    }));
  }

  /**
   * Fait defiler la liste des conversations d'un ecran.
   * @returns {Promise<boolean>} false si elle n'a pas bouge (fin de liste)
   */
  async function scrollThreadList({ wait = 900 } = {}) {
    const list = findThreadList();
    if (!list) return false;
    const scroller = scrollerOf(list);
    if (scroller) {
      const before = scroller.scrollTop;
      scroller.scrollTop = before + Math.max(120, scroller.clientHeight * 0.8);
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      await sleep(wait);
      return scroller.scrollTop > before + 2;
    }
    const before = window.scrollY;
    window.scrollBy(0, window.innerHeight * 0.8);
    await sleep(900);
    return window.scrollY > before + 2;
  }

  /** Empreinte du fil affiche : change quand une autre conversation s'ouvre. */
  function threadFingerprint() {
    if (wnActive()) return `${findCustomerName()}#${wnBodyPrint()}`;
    const list = findMessageList();
    const rows = list ? textRows(list) : [];
    const head = rows.slice(0, 2).map((r) => text(r).slice(0, 80)).join('|');
    const tail = rows.slice(-2).map((r) => text(r).slice(0, 80)).join('|');
    return `${location.pathname}${location.search}#${rows.length}#${head}#${tail}`;
  }

  /**
   * Ouvre une conversation en cliquant sa ligne, comme le ferait un salarie,
   * puis attend que le fil affiche ait change et soit stable.
   * @returns {Promise<boolean>} false si rien n'a change (deja ouverte, ou clic sans effet)
   */
  async function openThread(row, options = {}) {
    if (!row?.isConnected) return false;
    if (wnActive()) return wnOpenThread(row, options);
    const before = threadFingerprint();
    row.scrollIntoView({ block: 'center' });
    await sleep(120);

    // On clique la ou un doigt se poserait : au milieu de la ligne. Le clic
    // remonte ainsi par tous les ancetres, quel que soit celui qui ecoute. Si
    // rien ne se passe (marge non cliquable), on essaie le lien de la ligne,
    // puis ses textes, puis la ligne elle-meme.
    const rect = row.getBoundingClientRect();
    const atCenter = document.elementFromPoint(rect.left + rect.width * 0.4, rect.top + rect.height / 2);
    const textLeaves = [...row.querySelectorAll('*')]
      .filter((el) => visible(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()))
      .slice(0, 2);
    const targets = [atCenter && row.contains(atCenter) ? atCenter : null, row.querySelector('a[href]'), ...textLeaves, row]
      .filter(Boolean)
      .filter((el, index, all) => all.indexOf(el) === index)
      .slice(0, 4);

    let changed = false;
    for (const [index, target] of targets.entries()) {
      if (!target.isConnected) continue;
      const init = { bubbles: true, cancelable: true, view: window, button: 0 };
      target.dispatchEvent(new PointerEvent('pointerdown', init));
      target.dispatchEvent(new MouseEvent('mousedown', init));
      target.dispatchEvent(new PointerEvent('pointerup', init));
      target.dispatchEvent(new MouseEvent('mouseup', init));
      target.click();
      const patience = index === 0 ? 3000 : 1500;
      for (let waited = 0; waited < patience && !changed; waited += 150) {
        await sleep(150);
        changed = threadFingerprint() !== before;
      }
      if (changed) break;
    }
    if (!changed) return false;

    // Le fil se remplit parfois en deux temps : on attend qu'il ne bouge plus.
    let last = threadFingerprint();
    let stable = 0;
    for (let waited = 0; waited < 4000 && stable < 3; waited += 200) {
      await sleep(200);
      const now = threadFingerprint();
      stable = now === last ? stable + 1 : 0;
      last = now;
    }
    return true;
  }

  /**
   * Remonte en haut du fil jusqu'a ce que plus aucun message ancien n'arrive.
   * @param {{maxRounds?: number, maxRows?: number}} options
   * @returns {Promise<{rounds: number, complete: boolean}>} `complete` faux si un plafond a arrete la remontee
   */
  async function loadOlderMessages({ maxRounds = 40, maxRows = 800 } = {}) {
    let idle = 0;
    let rounds = 0;
    while (rounds < maxRounds) {
      const list = findMessageList();
      if (!list) return { rounds, complete: false };
      const scroller = scrollerOf(list) || list;
      const before = `${textRows(list).length}|${scroller.scrollHeight}`;
      if (textRows(list).length >= maxRows) return { rounds, complete: false };

      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
      const more = [...scroller.querySelectorAll('button, [role="button"], a')]
        .filter(visible)
        .find((b) => OLDER_LABELS.test(text(b)) && text(b).length < 50);
      if (more) more.click();

      await sleep(700);
      rounds += 1;
      const after = `${textRows(findMessageList() || list).length}|${scroller.scrollHeight}`;
      idle = after === before ? idle + 1 : 0;
      if (idle >= 2) return { rounds, complete: true };
    }
    return { rounds, complete: false };
  }

  /** Indice de date porte par une ligne : balise <time>, sinon un attribut qui en a l'air. */
  function dateHintOf(row) {
    const time = row.matches('time') ? row : row.querySelector('time');
    if (time) return time.getAttribute('datetime') || text(time);
    for (const el of [row, ...row.querySelectorAll('[title], [data-timestamp], [data-time], [data-date]')]) {
      const raw =
        el.getAttribute('data-timestamp') || el.getAttribute('data-time') || el.getAttribute('data-date') || el.getAttribute('title');
      if (!raw) continue;
      // Horodatage numerique (secondes ou millisecondes).
      if (/^\d{10}$/.test(raw)) return new Date(Number(raw) * 1000).toISOString();
      if (/^\d{13}$/.test(raw)) return new Date(Number(raw)).toISOString();
      if (raw.length <= 40 && /\d/.test(raw)) return raw;
    }
    return '';
  }

  /**
   * Lit TOUT le fil affiche, sans le tronquer, avec les indices de date.
   * Le texte est rendu brut : c'est le relais qui date, nettoie et anonymise.
   * @returns {{threadId: string, customerName: string, rows: {author: string, text: string, dateHint: string}[]}|null}
   */
  function readThreadRaw(maxRows = 800) {
    if (wnActive()) {
      const map = new Map();
      wnSnapshot(map);
      return wnRaw(map, maxRows);
    }
    const list = findMessageList();
    if (!list) return null;
    const listRect = list.getBoundingClientRect();
    const rows = textRows(list)
      .slice(-maxRows)
      .map((row) => ({
        author: authorOf(row, listRect),
        text: text(row).slice(0, 4000),
        dateHint: dateHintOf(row),
      }));
    if (!rows.length) return null;
    const customerName = findCustomerName();
    return { threadId: threadIdFor(customerName), customerName, rows };
  }

  // -------------------------------------------------------- profil Whatnot
  //
  // La messagerie Whatnot etiquette ses elements (data-testid) : on s'y fie
  // plutot qu'aux heuristiques. Ses deux listes sont « virtualisees » : seuls
  // les elements proches de l'ecran existent dans la page. Lire un fil entier
  // demande donc de le faire defiler en relevant les messages au passage ;
  // chaque element porte un numero stable (data-item-index) qui permet de les
  // remettre dans l'ordre sans doublon.

  const WN = {
    thread: '[data-testid="conversation-messages"]',
    scroller: '[data-testid="virtuoso-scroller"]',
    items: '[data-testid="virtuoso-item-list"]',
    message: '[data-testid="conversation-message"]',
    messageAvatar: '[data-testid="conversation-message-avatar"]',
    title: '[data-testid="conversation-title"]',
    inbox: '[data-testid="inbox-conversation-list"]',
    preview: '[data-testid="conversation-preview"]',
    previewText: '[data-testid="conversation-preview-text"]',
    previewAvatar: '[data-testid="conversation-preview-avatar"]',
    input: '[data-testid="input-message"]',
  };

  const sameName = (a, b) => Boolean(a) && Boolean(b) && a.trim().toLowerCase() === b.trim().toLowerCase();

  function wnActive() {
    return Boolean(document.querySelector(`${WN.thread}, ${WN.inbox}`));
  }

  function wnThread() {
    const root = [...document.querySelectorAll(WN.thread)].find(visible);
    if (!root) return null;
    return { root, scroller: root.querySelector(WN.scroller), list: root.querySelector(WN.items) };
  }

  /** Classe d'alignement portee par un ancetre, entre l'element et sa ligne. */
  function wnSide(el, item) {
    for (let node = el; node && node !== item; node = node.parentElement) {
      if (node.classList?.contains('justify-end')) return 'shop';
      if (node.classList?.contains('justify-start')) return 'customer';
    }
    return '';
  }

  function wnAuthor(el, item, frame) {
    const side = wnSide(el, item);
    if (side) return side;
    // Repli si les classes changent : la boutique est a droite, sans avatar.
    const r = el.getBoundingClientRect();
    if (frame && r.width > 0 && frame.width > 0) {
      return r.left + r.width / 2 > frame.left + frame.width / 2 ? 'shop' : 'customer';
    }
    return item.querySelector(WN.messageAvatar) ? 'customer' : 'shop';
  }

  /**
   * Lignes portees par un element du fil, dans l'ordre de la page : messages,
   * separateurs de date (texte court centre), pieces jointes sans texte.
   * Le nom affiche au-dessus d'une bulle n'est pas repris.
   */
  function wnRowsOfItem(item, frame, title = '') {
    const found = [];
    for (const el of item.querySelectorAll(WN.message)) {
      const value = text(el);
      if (value) found.push({ el, row: { kind: 'message', author: wnAuthor(el, item, frame), text: value.slice(0, 4000), dateHint: '' } });
    }
    for (const el of item.querySelectorAll('time[datetime]')) {
      found.push({ el, row: { kind: 'date', text: el.getAttribute('datetime') } });
    }
    for (const el of item.querySelectorAll('section, div')) {
      if (el.closest(WN.message) || el.closest(WN.messageAvatar)) continue;
      const classes = el.classList;
      if (classes.contains('justify-center')) {
        if (wnSide(el, item) || el.querySelector(`${WN.message}, img, video, picture, time[datetime]`)) continue;
        const value = text(el).replace(/\s+/g, ' ');
        if (!value || value.length > 60) continue;
        if (found.some((f) => f.row.kind === 'date' && (f.el.contains(el) || el.contains(f.el)))) continue;
        found.push({ el, row: { kind: 'date', text: value } });
      } else if ((classes.contains('justify-start') || classes.contains('justify-end')) && !wnSide(el.parentElement, item)) {
        if (el.querySelector(WN.message)) continue;
        const media = [...el.querySelectorAll('img, video, picture')].some((m) => !m.closest(WN.messageAvatar));
        // Ni l'initiale de l'avatar ni le nom affiche au-dessus de la bulle.
        const avatar = text(el.querySelector(WN.messageAvatar));
        const value = text(el)
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line && line !== avatar && !sameName(line, title))
          .join('\n')
          .slice(0, 500);
        if (!media && !value) continue;
        found.push({
          el,
          row: {
            kind: 'message',
            author: classes.contains('justify-end') ? 'shop' : 'customer',
            text: `${media ? '[photo] ' : ''}${value}`.trim(),
            dateHint: '',
          },
        });
      }
    }
    found.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
    return found.map((f) => f.row);
  }

  /** Releve les elements du fil presents dans la page, par numero stable. */
  function wnSnapshot(map, thread = wnThread()) {
    if (!thread?.list) return;
    const frame = (thread.scroller || thread.list).getBoundingClientRect();
    const title = findCustomerName();
    [...thread.list.children].forEach((item, position) => {
      const stable = Number(item.dataset.itemIndex ?? item.dataset.index);
      const index = Number.isFinite(stable) && (item.dataset.itemIndex ?? item.dataset.index) !== undefined ? stable : position;
      const rows = wnRowsOfItem(item, frame, title);
      if (rows.length || !map.has(index)) map.set(index, rows);
    });
  }

  function wnFlatten(map) {
    return [...map.keys()].sort((a, b) => a - b).flatMap((index) => map.get(index));
  }

  /** Empreinte du contenu affiche (sans le titre). */
  function wnBodyPrint() {
    const map = new Map();
    wnSnapshot(map);
    const keys = [...map.keys()].sort((a, b) => a - b);
    const rows = wnFlatten(map).filter((r) => r.kind === 'message');
    if (!rows.length) return '';
    return `${keys[0]}-${keys[keys.length - 1]}|${rows.length}|${rows[0].text.slice(0, 60)}|${rows[rows.length - 1].text.slice(0, 60)}`;
  }

  function wnAtBottom(thread) {
    const s = thread?.scroller;
    return !s || s.scrollHeight - s.scrollTop - s.clientHeight < 160;
  }

  /**
   * Derniers messages de la conversation ouverte. Rend null si le fil a ete
   * remonte : les derniers messages ne sont alors plus dans la page, et l'on
   * prendrait un ancien message pour le plus recent.
   */
  function wnReadThread(maxMessages) {
    const thread = wnThread();
    if (!thread?.list || !wnAtBottom(thread)) return null;
    const map = new Map();
    wnSnapshot(map, thread);
    const messages = wnFlatten(map)
      .filter((r) => r.kind === 'message')
      .slice(-maxMessages)
      .map((r) => ({ author: r.author, text: normalizeMessage(r.text) }))
      .filter((m) => m.text.length > 0);
    if (!messages.length) return null;
    const customerName = findCustomerName();
    return { threadId: threadIdFor(customerName), customerName, messages };
  }

  /** Nom, anciennete et apercu d'une ligne de la liste des conversations. */
  function wnRowInfo(button) {
    const previewEl = button.querySelector(WN.previewText);
    const preview = previewEl ? text(previewEl).replace(/\s+/g, ' ') : '';
    const head = previewEl?.previousElementSibling || null;
    let lines = (head ? text(head) : text(button)).split('\n').map((l) => l.trim()).filter(Boolean);
    if (!head) {
      // Sans en-tete reperable : on retire l'initiale de l'avatar et l'apercu.
      const avatar = text(button.querySelector(WN.previewAvatar));
      if (avatar && lines[0] === avatar) lines = lines.slice(1);
      lines = lines.filter((l) => l !== preview);
    }
    lines = lines.filter((l) => !/^[•·\-–|]+$/.test(l));
    const name = lines[0] || '';
    const rest = lines.slice(1).filter((l) => !/^\d+$/.test(l) && l.length <= 24);
    return { name, age: rest[rest.length - 1] || '', preview, unread: wnIsUnread(button) };
  }

  /**
   * Conversation non lue : Whatnot met son apercu en gras (balise <strong>).
   * Dans le doute — apercu introuvable — on la tient pour non lue : mieux vaut
   * laisser une conversation de cote que la faire passer pour traitee.
   */
  function wnIsUnread(button) {
    const previewEl = button?.querySelector?.(WN.previewText);
    if (!previewEl) return true;
    if (/^(STRONG|B)$/.test(previewEl.tagName) || previewEl.querySelector('strong, b')) return true;
    return Number(getComputedStyle(previewEl).fontWeight) >= 600;
  }

  function wnListThreads() {
    const inbox = document.querySelector(WN.inbox);
    if (!inbox) return [];
    return [...inbox.querySelectorAll(WN.preview)].filter(visible).map((el) => {
      const info = wnRowInfo(el);
      return { el, key: `${info.name} | ${info.preview}`.slice(0, 240), name: info.name, age: info.age, unread: info.unread };
    });
  }

  /** Anciennete affichee dans la liste pour la conversation ouverte. */
  function wnOpenAge() {
    const name = findCustomerName();
    return wnListThreads().find((row) => sameName(row.name, name))?.age || '';
  }

  async function wnOpenThread(row, { skipUnread = false } = {}) {
    let button = row.matches(WN.preview) ? row : row.querySelector(WN.preview) || row;
    const { name } = wnRowInfo(button);
    const beforeTitle = findCustomerName();
    const beforeBody = wnBodyPrint();
    const alreadyOpen = sameName(beforeTitle, name);

    button.scrollIntoView({ block: 'nearest' });
    await sleep(120);
    // La liste recycle ses lignes en defilant : si celle-ci a ete redessinee,
    // on la retrouve par son nom.
    if (!button.isConnected) button = wnListThreads().find((r) => sameName(r.name, name))?.el;
    if (!button) return false;
    // Dernier controle au moment du clic : un message a pu arriver entre-temps.
    if (skipUnread && !alreadyOpen && wnIsUnread(button)) return false;
    if (!alreadyOpen) button.click();

    let opened = alreadyOpen;
    for (let waited = 0; waited < 4000 && !opened; waited += 150) {
      await sleep(150);
      const title = findCustomerName();
      opened = Boolean(title) && (sameName(title, name) || title !== beforeTitle);
    }
    if (!opened) return false;

    // Le titre change avant les messages : on attend que le fil ne soit plus
    // celui de la conversation precedente, puis qu'il ne bouge plus.
    let stable = 0;
    let last = null;
    for (let waited = 0; waited < 7000 && stable < 2; waited += 200) {
      await sleep(200);
      const now = wnBodyPrint();
      const loaded = now !== '' && (alreadyOpen || now !== beforeBody || waited >= 3000);
      stable = loaded && now === last ? stable + 1 : 0;
      last = now;
    }
    return true;
  }

  function wnRaw(map, maxRows) {
    const rows = wnFlatten(map).slice(-maxRows);
    if (!rows.some((r) => r.kind === 'message')) return null;
    const customerName = findCustomerName();
    return { threadId: threadIdFor(customerName), customerName, rows, listAge: wnOpenAge() };
  }

  /**
   * Lit tout le fil ouvert : remonte jusqu'au premier message (les anciens se
   * chargent en arrivant en haut), puis redescend pas a pas en relevant les
   * messages, et laisse le fil en bas.
   */
  async function wnReadFullThread({ maxRounds = 80, maxRows = 800 } = {}) {
    const thread = wnThread();
    if (!thread?.list) return { raw: null, complete: false };
    const scroller = thread.scroller || thread.list;
    const map = new Map();
    const lowest = () => Math.min(...map.keys());
    const nudge = (top) => {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
    };
    wnSnapshot(map, thread);

    // 1. Remontee. Tant qu'un indicateur de chargement est affiche en tete,
    // on laisse aux anciens messages le temps d'arriver.
    let complete = false;
    let idle = 0;
    for (let round = 0; round < maxRounds && map.size < maxRows; round += 1) {
      const before = `${lowest()}|${scroller.scrollHeight}`;
      nudge(0);
      const loading = [...thread.root.querySelectorAll('[role="status"], [aria-busy="true"]')].some(visible);
      const patience = loading ? (idle === 0 ? 1600 : 800) : 700;
      let changed = false;
      for (let waited = 0; waited < patience && !changed; waited += 160) {
        await sleep(160);
        wnSnapshot(map, thread);
        changed = `${lowest()}|${scroller.scrollHeight}` !== before;
      }
      idle = changed ? 0 : idle + 1;
      // Un fil qui tient a l'ecran, sans chargement en cours : rien a remonter.
      if (!changed && !loading && scroller.scrollHeight <= scroller.clientHeight + 4) idle += 1;
      if (idle >= 2) {
        complete = true;
        break;
      }
    }

    // 2. Descente : chaque pas laisse a la page le temps d'afficher.
    const descend = async (step, wait) => {
      nudge(0);
      await sleep(wait);
      for (let guard = 0; guard < 600; guard += 1) {
        wnSnapshot(map, thread);
        const max = scroller.scrollHeight - scroller.clientHeight;
        if (scroller.scrollTop >= max - 4) break;
        nudge(Math.min(max, scroller.scrollTop + Math.max(160, scroller.clientHeight * step)));
        await sleep(wait);
      }
      wnSnapshot(map, thread);
    };
    const holes = () => Math.max(...map.keys()) - lowest() + 1 - map.size;
    await descend(0.7, 140);
    if (holes() > 0) await descend(0.4, 260);
    if (holes() > 0) complete = false;

    nudge(scroller.scrollHeight);
    await sleep(120);
    return { raw: wnRaw(map, maxRows), complete };
  }

  /**
   * Lit toute la conversation ouverte, anciens messages compris.
   * @returns {Promise<{raw: object|null, complete: boolean}>} `complete` faux si la lecture a ete plafonnee
   */
  async function readFullThread() {
    if (wnActive()) return wnReadFullThread();
    const older = await loadOlderMessages();
    return { raw: readThreadRaw(), complete: older.complete };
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
    if (button && !isDisabled(button)) {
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

  /**
   * Ecrit puis envoie. Verifie que le champ s'est vide (signe d'un envoi reussi).
   *
   * `expectThreadId` : la conversation pour laquelle le texte a ete prepare.
   * Entre l'ecriture et le clic, il s'ecoule un instant (le bouton met un
   * moment a s'activer) : si une autre conversation a ete ouverte entre-temps,
   * rien n'est envoye. La verification se fait dans le meme tour d'execution
   * que le clic, sans attente entre les deux.
   * @returns {Promise<{ok: boolean, error?: string, wrongThread?: boolean}>}
   */
  async function sendReply(value, { expectThreadId = '' } = {}) {
    const elsewhere = () => Boolean(expectThreadId) && readThread()?.threadId !== expectThreadId;
    // Comparaison sans les espaces : un champ editable ne rend pas les retours
    // a la ligne comme un champ de texte.
    const squash = (content) => String(content ?? '').replace(/\s+/g, '');
    const needle = squash(value).slice(0, 30);
    const holdsText = () => {
      const composer = findComposer();
      return Boolean(composer) && squash(composer.value ?? text(composer)).includes(needle);
    };
    const abandon = () => {
      // Notre texte ne doit pas rester dans le champ d'une autre conversation.
      if (holdsText()) fillComposer('');
      return { ok: false, wrongThread: true, error: 'La conversation affichée a changé pendant l\'envoi' };
    };

    if (elsewhere()) return { ok: false, wrongThread: true, error: 'La conversation affichée a changé pendant l\'envoi' };
    if (!fillComposer(value)) return { ok: false, error: 'Champ de saisie introuvable' };
    await sleep(150);
    // Un bouton grise tant que le champ est vide met un instant a s'activer.
    const button = findSendButton(findComposer());
    for (let waited = 0; button && isDisabled(button) && waited < 1500; waited += 100) await sleep(100);

    // Dernieres verifications, puis le clic, sans rendre la main entre les deux.
    if (elsewhere()) return abandon();
    // Champ reconstruit par la page (changement de conversation, rechargement
    // partiel) : il ne contient plus notre texte, il n'y a rien a envoyer.
    if (!holdsText()) return { ok: false, wrongThread: true, composerReset: true, error: 'Le champ de saisie a été réinitialisé avant l\'envoi' };
    if (!submit()) return { ok: false, error: "Bouton d'envoi introuvable" };

    await sleep(600);
    const composer = findComposer();
    const emptied = !composer || (composer.value ?? text(composer)).trim() === '';
    return emptied
      ? { ok: true }
      : { ok: false, error: 'Whatnot n\'a pas vidé son champ de saisie : le message n\'est sans doute pas parti' };
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function isDisabled(button) {
    return Boolean(button.disabled) || button.getAttribute('aria-disabled') === 'true';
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
      // Utile seulement a la collecte de l'historique.
      threadList: Boolean(findThreadList()),
    };
    const missing = Object.entries(found)
      .filter(([, ok]) => !ok)
      .map(([k]) => k);
    const whatnot = wnActive();
    // Sur Whatnot, l'auteur se lit dans la structure de la page : la signature
    // calibree ne sert pas.
    if (whatnot) delete found.outgoingSignature;
    return {
      ok: found.messageList && found.composer && found.sendButton,
      found,
      missing: missing.filter((k) => k in found),
      profile: whatnot ? 'whatnot' : null,
      calibrated: Object.keys(calibrated),
      // Sans signature calibree, la distinction client/boutique repose sur
      // l'alignement : ca marche souvent, mais ca merite une verification.
      authorDetection: whatnot ? 'structure de la page Whatnot' : outgoingSignature ? 'calibree' : 'heuristique (alignement)',
      // La collecte de l'historique sait-elle laisser de cote les non lues ?
      detectsUnread: whatnot,
    };
  }

  // ------------------------------------------------- rapport de structure
  //
  // Whatnot n'est pas accessible a celui qui regle l'outil : ce rapport lui
  // decrit la page. Il ne contient AUCUN texte de message ni pseudo : seulement
  // des noms de balises, de classes et d'attributs, des dimensions, des
  // comptes, et la « forme » des textes (lettres remplacees par x, chiffres
  // par 9). Seuls les mots de date (« Hier », « oct. », « PM »…) sont gardes
  // en clair, parce que c'est d'eux que depend la lecture des dates.

  // Mots de date sans ambiguite : gardes en clair.
  const CLEAR_WORDS = new Set(
    ('hier aujourd hui today yesterday now maintenant instant am pm ago il y a at le the s m mn min mins h j d sem w mo an ans ' +
      'jours jour days day semaines semaine weeks week mois months month vu lu seen delivered sent read envoye distribue').split(' '),
  );
  // Jours et mois : remplaces par leur categorie. Beaucoup sont aussi des
  // prenoms ou des pseudos (Sam, Mai, April, June…) : on ne les ecrit jamais.
  const DATE_CLASSES = [
    ['‹jour›', 'lundi mardi mercredi jeudi vendredi samedi dimanche monday tuesday wednesday thursday friday saturday sunday'],
    ['‹jour abr.›', 'lun mar mer jeu ven sam dim mon tue tues wed thu thur thurs fri sat sun'],
    ['‹mois›', 'janvier fevrier mars avril mai juin juillet aout septembre octobre novembre decembre january february march april may june july august september october november december'],
    ['‹mois abr.›', 'janv jan fevr fev avr juil sept sep oct nov dec feb apr jun jul aug'],
  ].map(([label, words]) => [label, new Set(words.split(' '))]);

  const bareWord = (token) =>
    token
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z]/g, '');

  /** Vrai si le texte ressemble a une date (mot de date, ou chiffres). */
  function looksLikeDate(value) {
    if (/\d/.test(value)) return true;
    return value.split(/\s+/).some((token) => {
      const bare = bareWord(token);
      return CLEAR_WORDS.has(bare) || DATE_CLASSES.some(([, set]) => set.has(bare));
    });
  }

  /** Forme d'un texte : structure visible, contenu illisible. */
  function shape(raw, max = 40) {
    return String(raw ?? '')
      .slice(0, max)
      .split(/(\s+)/)
      .map((token) => {
        if (/^\s+$/.test(token)) return token.includes('\n') ? ' ⏎ ' : ' ';
        const bare = bareWord(token);
        if (bare && !/\d/.test(token)) {
          if (CLEAR_WORDS.has(bare)) return token;
          const found = DATE_CLASSES.find(([, set]) => set.has(bare));
          if (found) return found[0] + token.replace(/[\p{L}]/gu, '');
        }
        return token.replace(/\p{L}/gu, (c) => (c !== c.toLowerCase() ? 'X' : 'x')).replace(/\d/g, '9');
      })
      .join('');
  }

  /** Chemin d'adresse : mots de route gardes, identifiants masques. */
  function shapePath(pathname) {
    const ROUTES = /^(dashboard|inbox|messages?|chats?|conversations?|seller|orders?|users?|dms?|direct|live|home|activity|support|help|settings|notifications|[a-z]{1,2})$/i;
    return String(pathname || '')
      .split('/')
      .map((segment) => (ROUTES.test(segment) ? segment : shape(segment, 24)))
      .join('/')
      .slice(0, 120);
  }

  const SAFE_ATTRS = ['role', 'data-testid', 'data-test', 'data-cy', 'type', 'dir', 'aria-live', 'aria-orientation'];

  /** Balise, identifiant, classes et attributs d'un element — sans contenu. */
  function describe(el) {
    if (!el || el.nodeType !== 1) return '(absent)';
    let out = el.tagName.toLowerCase();
    if (el.id) out += `#${el.id.replace(/\d/g, '9').slice(0, 30)}`;
    const classes = [...(el.classList || [])].slice(0, 6).map((c) => c.slice(0, 40));
    if (classes.length) out += `.${classes.join('.')}`;
    const attrs = [];
    for (const attr of el.attributes || []) {
      const name = attr.name;
      if (name === 'class' || name === 'id' || name === 'style') continue;
      if (SAFE_ATTRS.includes(name)) attrs.push(`${name}="${attr.value.slice(0, 40)}"`);
      else if (name === 'href' || name === 'src') attrs.push(`${name}="${shapePath(attr.value.replace(/^https?:\/\/[^/]+/, ''))}"`);
      else if (/^(aria-label|title|datetime|alt|placeholder)$/.test(name) || name.startsWith('data-')) {
        attrs.push(`${name}="${shape(attr.value, 40)}"`);
      } else attrs.push(name);
    }
    if (attrs.length) out += `[${attrs.slice(0, 8).join(' ')}]`;
    return out;
  }

  /** Arborescence d'un element, freres identiques regroupes. */
  function outline(el, depth, indent = '    ') {
    if (depth <= 0) return [];
    const lines = [];
    const groups = [];
    for (const child of el.children) {
      const key = describe(child);
      const last = groups[groups.length - 1];
      if (last && last.key === key) last.items.push(child);
      else groups.push({ key, items: [child] });
    }
    for (const group of groups.slice(0, 8)) {
      const first = group.items[0];
      const own = [...first.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim()).map((n) => n.textContent.trim()).join(' ');
      lines.push(
        `${indent}${group.key}${group.items.length > 1 ? ` ×${group.items.length}` : ''}` +
          `${visible(first) ? '' : ' (masqué)'}${own ? ` texte="${shape(own, 30)}"` : ''}`,
      );
      lines.push(...outline(first, depth - 1, `${indent}  `));
    }
    if (groups.length > 8) lines.push(`${indent}… ${groups.length - 8} autre(s) groupe(s)`);
    return lines;
  }

  function box(el) {
    const r = el.getBoundingClientRect();
    return `x=${Math.round(r.left)} y=${Math.round(r.top)} l=${Math.round(r.width)} h=${Math.round(r.height)}`;
  }

  function scrollInfo(el) {
    return `defilement=${el.scrollHeight}/${el.clientHeight} overflow-y=${getComputedStyle(el).overflowY}`;
  }

  function describeRows(list, lines, { withAuthor }) {
    const rows = textRows(list);
    const listRect = list.getBoundingClientRect();
    lines.push(`  enfants: ${list.children.length}, dont ${rows.length} visible(s) avec texte`);
    const picked = rows.length <= 10 ? rows.map((r, i) => [i, r]) : [...rows.slice(0, 4).map((r, i) => [i, r]), ...rows.slice(-6).map((r, i) => [rows.length - 6 + i, r])];
    for (const [index, row] of picked) {
      const r = contentRect(row);
      const raw = text(row);
      const left = listRect.width ? Math.round(((r.left - listRect.left) / listRect.width) * 100) : 0;
      const width = listRect.width ? Math.round((r.width / listRect.width) * 100) : 0;
      lines.push(
        `  [${index}] ${describe(row)} | descendants=${row.querySelectorAll('*').length} | texte=${raw.length} car., ${raw.split('\n').length} ligne(s)` +
          ` | contenu a ${left} %, large de ${width} %` +
          (withAuthor ? ` | auteur lu=${authorOf(row, listRect)}` : '') +
          ` | indice de date="${shape(dateHintOf(row), 40)}"`,
      );
      lines.push(`      forme: "${shape(raw, 90)}"`);
      lines.push(...outline(row, 4, '      '));
    }
  }

  /**
   * Description de la page pour le reglage a distance. Aucun texte de message,
   * aucun pseudo : voir l'en-tete de cette section.
   * @returns {string}
   */
  function structureReport() {
    const lines = [];
    const safe = (label, fn) => {
      try {
        fn();
      } catch (err) {
        lines.push(`  (${label} : erreur ${err.message})`);
      }
    };
    lines.push('SAV — rapport de structure (ni texte de message, ni pseudo)');
    lines.push(`page: ${shapePath(location.pathname)}${location.search ? ' ?…' : ''} | fenetre ${window.innerWidth}x${window.innerHeight}`);
    safe('diagnostic', () => {
      const report = health();
      lines.push(`diagnostic: ${Object.entries(report.found).map(([k, ok]) => `${k}=${ok ? 'oui' : 'NON'}`).join(' ')}`);
      lines.push(`calibre: ${report.calibrated.join(', ') || 'rien'} | auteur: ${report.authorDetection}`);
      for (const [field, selector] of Object.entries(calibrated)) lines.push(`  selecteur ${field}: ${selector}`);
      if (outgoingSignature) lines.push(`  signature boutique: ${outgoingSignature.selector} | classes: ${(outgoingSignature.classes || []).join(' ')}`);
    });

    lines.push('', '== FIL (liste des messages) ==');
    safe('fil', () => {
      const list = findMessageList();
      if (!list) {
        lines.push('  introuvable');
        return;
      }
      lines.push(`  element: ${describe(list)} | ${box(list)} | ${scrollInfo(list)}`);
      let node = list.parentElement;
      for (let i = 0; node && node !== document.body && i < 5; i += 1, node = node.parentElement) {
        lines.push(`  parent ${i + 1}: ${describe(node)} | enfants=${node.children.length} | ${box(node)} | ${scrollInfo(node)}`);
      }
      describeRows(list, lines, { withAuthor: true });
    });

    if (wnActive()) {
      lines.push('', '== LECTURE WHATNOT ==');
      safe('lecture', () => {
        const thread = wnThread();
        if (!thread?.list) {
          lines.push('  aucun fil ouvert');
        } else {
          const map = new Map();
          wnSnapshot(map, thread);
          const rows = wnFlatten(map);
          const keys = [...map.keys()].sort((a, b) => a - b);
          const count = (kind, author) => rows.filter((r) => r.kind === kind && (!author || r.author === author)).length;
          lines.push(
            `  elements=${map.size} (numeros ${shape(String(keys[0] ?? ''))}…) | messages client=${count('message', 'customer')} boutique=${count('message', 'shop')} | separateurs=${count('date')} | en bas du fil=${wnAtBottom(thread) ? 'oui' : 'non'}`,
          );
          lines.push(`  suite: ${rows.map((r) => (r.kind === 'date' ? `[${shape(r.text, 30)}]` : r.author === 'shop' ? 'B' : 'C')).join(' ')}`.slice(0, 600));
          lines.push(`  titre=${findCustomerName() ? 'oui' : 'NON'} | anciennete lue dans la liste="${shape(wnOpenAge(), 20)}"`);
        }
        const list = wnListThreads();
        lines.push(`  liste: ${list.length} ligne(s) | anciennetes: ${[...new Set(list.map((row) => `"${shape(row.age, 16)}"`))].slice(0, 12).join(' ')}`);
        lines.push(`  noms lus: ${list.filter((row) => row.name).length}/${list.length} | apercus lus: ${list.filter((row) => row.key.split(' | ')[1]).length}/${list.length}`);
        const tally = (values) => Object.entries(values.reduce((acc, v) => ({ ...acc, [v]: (acc[v] || 0) + 1 }), {})).map(([k, n]) => `${k}×${n}`).join(' ');
        const previews = list.map((row) => row.el.querySelector(WN.previewText)).filter(Boolean);
        lines.push(
          `  non lues: ${list.filter((row) => row.unread).length}/${list.length} | balise de l'apercu: ${tally(previews.map((el) => el.tagName.toLowerCase()))} | graisse: ${tally(previews.map((el) => getComputedStyle(el).fontWeight))}`,
        );
        const composer = findComposer();
        const button = findSendButton(composer);
        lines.push(`  bouton d'envoi: ${describe(button)}${button ? ` | grise=${isDisabled(button) ? 'oui' : 'non'}` : ''}`);
      });
    }

    lines.push('', '== ZONES DEFILANTES DE LA PAGE ==');
    safe('zones', () => {
      const zones = [...document.querySelectorAll('div, section, ul, ol, main, aside, nav')]
        .filter(visible)
        .filter((el) => !el.closest('.sav-panel') && el.clientHeight > 120)
        .filter((el) => el.scrollHeight > el.clientHeight + 20 || /auto|scroll/.test(getComputedStyle(el).overflowY))
        .slice(0, 12);
      for (const el of zones) {
        const inner = unwrapRows(el, 2);
        lines.push(`  ${describe(el)} | ${box(el)} | ${scrollInfo(el)} | lignes=${textRows(el).length}${inner !== el ? ` (sous enveloppe: ${textRows(inner).length})` : ''}`);
      }
      if (!zones.length) lines.push('  aucune');
    });

    lines.push('', '== LISTE DES CONVERSATIONS ==');
    safe('liste', () => {
      const list = findThreadList();
      if (!list) {
        lines.push('  introuvable');
        return;
      }
      lines.push(`  element: ${describe(list)} | ${box(list)} | ${scrollInfo(list)}`);
      const scroller = scrollerOf(list);
      lines.push(`  zone qui defile: ${scroller ? describe(scroller) : '(la page entiere)'}`);
      const rows = textRows(list);
      lines.push(`  lignes visibles avec texte: ${rows.length}`);
      for (const row of rows.slice(0, 3)) {
        lines.push(`  - ${describe(row)} | ${box(row)} | forme: "${shape(text(row), 90)}"`);
        lines.push(...outline(row, 4, '      '));
      }
    });

    lines.push('', '== DATES ==');
    safe('dates', () => {
      const scope = findMessageList()?.parentElement?.parentElement || document.body;
      const times = [...scope.querySelectorAll('time')];
      lines.push(`  balises <time> autour du fil: ${times.length}`);
      for (const t of times.slice(0, 5)) lines.push(`    datetime="${shape(t.getAttribute('datetime') || '', 40)}" texte="${shape(text(t), 40)}" parent=${describe(t.parentElement)}`);
      const titled = [...scope.querySelectorAll('[title], [aria-label], [data-timestamp], [data-time], [data-date]')]
        .filter((el) => /\d/.test(el.getAttribute('title') || el.getAttribute('aria-label') || el.getAttribute('data-timestamp') || el.getAttribute('data-time') || el.getAttribute('data-date') || ''))
        .slice(0, 6);
      lines.push(`  attributs contenant des chiffres: ${titled.length}`);
      for (const el of titled) lines.push(`    ${describe(el)}`);
      // Textes courts : c'est la que se trouvent heures et separateurs de date.
      const short = [...scope.querySelectorAll('*')]
        .filter((el) => visible(el) && el.children.length === 0)
        .map((el) => ({ el, value: text(el) }))
        .filter((x) => x.value.length > 0 && x.value.length <= 30 && looksLikeDate(x.value));
      const seen = new Set();
      for (const { el, value } of short) {
        const key = `${describe(el)}|${shape(value, 30)}`;
        if (seen.has(key) || seen.size >= 12) continue;
        seen.add(key);
        lines.push(`    court: "${shape(value, 30)}" dans ${describe(el)} < ${describe(el.parentElement)}`);
      }
    });

    lines.push('', '== SAISIE ==');
    safe('saisie', () => {
      const composer = findComposer();
      lines.push(`  champ: ${describe(composer)}${composer ? ` | ${box(composer)}` : ''}`);
      lines.push(`  bouton d'envoi: ${describe(findSendButton(composer))}`);
      const headings = [...document.querySelectorAll('h1, h2, h3, [role="heading"]')].filter(visible).slice(0, 5);
      lines.push(`  titres visibles: ${headings.map((h) => `${describe(h)} "${shape(text(h), 24)}"`).join(' ; ') || 'aucun'}`);
    });

    return lines.join('\n').slice(0, 24000);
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
      // Pour la liste des conversations, le salarie clique UNE conversation :
      // on retient le conteneur de toutes les lignes.
      const picked = field === 'threadList' ? listContainerFor(el) || el : el;
      const selector = buildSelector(picked);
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
    // collecte de l'historique (lecture seule)
    listThreads,
    scrollThreadList,
    openThread,
    loadOlderMessages,
    readThreadRaw,
    readFullThread,
    // suivi des dossiers
    threadListPosition,
    scrollThreadListTo,
    openThreadByName,
    // reglage a distance
    structureReport,
    // exposes pour le debogage depuis la console
    _internals: { findComposer, findSendButton, findMessageList, findCustomerName, findThreadList, threadIdFor },
  };
})();
