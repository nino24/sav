/**
 * Collecte de l'historique des conversations.
 *
 * But : fonder la typologie du SAV et les reponses enregistrees sur ce que la
 * boutique a reellement recu et repondu ces derniers mois.
 *
 * Le collecteur fait ce que ferait un salarie qui relirait sa messagerie :
 * il ouvre les conversations une a une, de la plus recente a la plus ancienne,
 * remonte chaque fil, et transmet le texte au relais local — qui le nettoie de
 * toute donnee client avant de l'ecrire.
 *
 * Garanties :
 *  - LECTURE SEULE : aucun message n'est ecrit ni envoye ; le collecteur ne
 *    connait meme pas le champ de saisie. Pendant la collecte, l'analyse et
 *    l'envoi automatiques sont suspendus (voir main.js).
 *  - rythme humain : une conversation toutes les deux a trois secondes ;
 *  - arret a tout moment, reprise sans relire ce qui l'a deja ete ;
 *  - arret de lui-meme une fois la fenetre (3 a 6 mois) depassee.
 *
 * Ouvrir une conversation la marque comme lue dans Whatnot. Les conversations
 * NON LUES ne sont donc jamais ouvertes : elles servent au suivi de l'equipe.
 * Elles seront collectees a une prochaine passe, une fois traitees. (Hors
 * Whatnot, l'etat de lecture n'est pas detectable : l'ecran d'accueil le dit.)
 *
 * Expose `window.SAV_HARVEST`.
 */

(() => {
  const adapter = window.SAV_ADAPTER;
  if (!adapter) return;

  const DAY = 86400000;
  /** Conversations consecutives hors fenetre avant de conclure qu'on en est sorti. */
  const OLD_STREAK_LIMIT = 5;
  /** Defilements consecutifs sans nouvelle ligne avant de conclure a la fin de liste. */
  const IDLE_SCROLL_LIMIT = 3;
  /** Echecs consecutifs (relais, lecture) avant d'abandonner. */
  const ERROR_LIMIT = 4;

  let stopRequested = false;
  let running = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pause = () => sleep(1200 + Math.random() * 900);

  function emptyStats() {
    return {
      seen: 0, // lignes de la liste parcourues
      read: 0, // conversations ouvertes et lues
      saved: 0, // conversations enregistrees (nouvelles ou plus completes)
      alreadyKnown: 0, // sautees : deja collectees dans cet etat
      unread: 0, // non lues : jamais ouvertes
      notOpened: 0, // clic sans effet
      empty: 0, // fil illisible
      refused: 0, // refusees par le relais
      messages: 0,
      undated: 0, // conversations lues sans aucune date reconnue
      truncated: 0, // fils dont la remontee a ete plafonnee
    };
  }

  /**
   * @param {object} options
   * @param {number} options.months     profondeur de la fenetre
   * @param {number} options.maxThreads plafond de conversations lues
   * @param {(action: string, payload?: object) => Promise<{ok: boolean, data?: any, error?: string}>} options.call
   * @param {(progress: {stats: object, note: string}) => void} options.onProgress
   * @returns {Promise<{reason: string, stats: object, error?: string}>}
   */
  async function run({ months = 6, maxThreads = 600, call, onProgress = () => {} }) {
    if (running) return { reason: 'busy', stats: emptyStats() };
    running = true;
    stopRequested = false;

    const stats = emptyStats();
    const cutoff = Date.now() - months * 30.44 * DAY;
    const processed = new Set();
    const usedIds = new Set();
    // Anciennete des conversations non lues croisees : jamais ouvertes, elles
    // comptent quand meme dans le suivi (« N demandes attendent d'etre lues »).
    const unreadAges = [];
    // Formes des dates que le relais n'a pas su lire (diagnostic).
    const dateShapes = new Set();
    let oldStreak = 0;
    let idleScrolls = 0;
    let errors = 0;
    let lastError = '';
    let deadClicks = 0;
    let reason = '';
    // Garde-fou contre une liste qui se reecrit sans cesse.
    let guard = maxThreads * 4 + 200;

    const report = (note) => onProgress({ stats: { ...stats }, note });

    try {
      if (adapter.listThreads().length === 0) {
        return {
          reason: 'no_list',
          stats,
          error: 'Liste des conversations introuvable : lancez « Calibrer l\'interface » et désignez une conversation de la liste.',
        };
      }

      while (!reason) {
        if (stopRequested) {
          reason = 'stopped';
          break;
        }
        guard -= 1;
        if (guard <= 0) {
          reason = 'guard';
          break;
        }

        const fresh = adapter.listThreads().filter((item) => !processed.has(item.key));
        if (fresh.length === 0) {
          report('défilement de la liste…');
          await adapter.scrollThreadList();
          // Les lignes suivantes arrivent parfois avec un temps de retard : on
          // insiste plusieurs fois avant de conclure a la fin de la liste.
          const arrived = adapter.listThreads().some((item) => !processed.has(item.key));
          idleScrolls = arrived ? 0 : idleScrolls + 1;
          if (idleScrolls >= IDLE_SCROLL_LIMIT) reason = 'end_of_list';
          continue;
        }
        idleScrolls = 0;

        const knownRes = await call('historyKnown', { listKeys: fresh.map((item) => item.key) });
        if (!knownRes.ok) {
          return { reason: 'relay', stats, error: knownRes.error };
        }
        const known = knownRes.data.known || [];
        const knownLastAt = knownRes.data.lastAt || [];

        for (let i = 0; i < fresh.length; i += 1) {
          if (stopRequested) {
            reason = 'stopped';
            break;
          }
          const item = fresh[i];
          // La liste a ete redessinee : on la relit plutot que de cliquer un
          // element detache.
          if (!item.el.isConnected) break;

          processed.add(item.key);
          stats.seen += 1;
          // Une conversation non lue reste non lue : on ne l'ouvre pas.
          if (item.unread) {
            stats.unread += 1;
            unreadAges.push(String(item.age || '').slice(0, 24));
            continue;
          }
          if (known[i]) {
            stats.alreadyKnown += 1;
            // Une conversation deja lue compte aussi pour savoir si l'on est
            // sorti de la periode demandee.
            if (knownLastAt[i]) oldStreak = Date.parse(knownLastAt[i]) < cutoff ? oldStreak + 1 : 0;
            if (oldStreak >= OLD_STREAK_LIMIT) {
              reason = 'window';
              break;
            }
            continue;
          }

          const opened = await adapter.openThread(item.el, { skipUnread: true });
          // La toute premiere conversation peut etre celle deja affichee.
          if (!opened && stats.read > 0) {
            stats.notOpened += 1;
            deadClicks += 1;
            if (deadClicks >= ERROR_LIMIT) {
              return {
                reason: 'dead_clicks',
                stats,
                error: 'Les conversations ne s\'ouvrent pas au clic : relancez « Calibrer l\'interface » en désignant une conversation de la liste.',
              };
            }
            report('conversation non ouverte, suivante');
            continue;
          }
          deadClicks = 0;

          const { raw, complete } = await adapter.readFullThread();
          if (!raw || raw.rows.length === 0) {
            stats.empty += 1;
            continue;
          }
          if (!complete) stats.truncated += 1;

          // Identifiant du fil : celui de la page s'il distingue bien les
          // conversations ; sinon la ligne de la liste. (Une adresse qui ne
          // change pas d'une conversation a l'autre donnerait le meme
          // identifiant a toutes : elles s'ecraseraient.)
          let threadId = raw.threadId;
          if (!threadId || usedIds.has(threadId)) threadId = `ligne:${item.key}`;
          usedIds.add(threadId);

          const res = await call('historySave', {
            threadId,
            customerName: raw.customerName,
            listKey: item.key,
            listAge: item.age || raw.listAge || '',
            rows: raw.rows,
            harvestedAt: new Date().toISOString(),
          });
          if (!res.ok) {
            errors += 1;
            stats.refused += 1;
            lastError = res.error || 'erreur du relais';
            if (errors >= ERROR_LIMIT) {
              return { reason: 'relay', stats, error: `Le relais refuse les conversations : ${lastError}` };
            }
            continue;
          }
          errors = 0;

          stats.read += 1;
          stats.messages += res.data.messages || 0;
          if (res.data.saved) stats.saved += 1;
          if (!res.data.lastAt) stats.undated += 1;
          for (const shape of res.data.unparsedDates || []) {
            if (dateShapes.size < 12) dateShapes.add(shape);
          }
          stats.dateShapes = [...dateShapes];

          // Sortie de fenetre : la liste est triee par activite recente, mais
          // pas toujours strictement — on attend plusieurs conversations
          // anciennes d'affilee avant de s'arreter.
          if (res.data.lastAt) {
            oldStreak = Date.parse(res.data.lastAt) < cutoff ? oldStreak + 1 : 0;
          }
          report(`conversation ${stats.read} lue (${res.data.messages} messages)`);

          if (oldStreak >= OLD_STREAK_LIMIT) {
            reason = 'window';
            break;
          }
          if (stats.read >= maxThreads) {
            reason = 'max';
            break;
          }
          await pause();
        }
      }
      if (adapter.health().detectsUnread) await call('historyUnread', { ages: unreadAges });
      return { reason, stats };
    } catch (err) {
      return { reason: 'error', stats, error: err.message };
    } finally {
      running = false;
    }
  }

  function stop() {
    stopRequested = true;
  }

  window.SAV_HARVEST = { run, stop, isRunning: () => running };
})();
