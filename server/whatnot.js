/**
 * Client de l'API vendeur Whatnot.
 *
 * Contrainte dominante, mesuree sur l'API reelle : l'en-tete renvoye est
 * `ratelimit-limit: 2, 2;w=1`, soit DEUX requetes par seconde. C'est elle qui
 * dicte toute l'architecture :
 *
 *  - un seau a jetons serialise les appels a 2/s, avec une marge de securite ;
 *  - on ne resout jamais une conversation par des appels a la volee (il en
 *    faudrait 3 a 4, soit ~2 s de latence par message) : un index local est
 *    synchronise en arriere-plan (voir catalog.js) et le SAV lit cet index ;
 *  - le 429 est traite via `ratelimit-reset` plutot qu'avec un backoff aveugle.
 *
 * Le client ne connait rien du metier : il parle HTTP, pagine, limite le debit.
 *
 * LECTURE SEULE. Regle de la boutique : on ne cree, ne modifie, n'annule ni ne
 * supprime rien chez Whatnot. Le client refuse donc toute methode autre que
 * GET, avant meme d'ouvrir une connexion : ce n'est pas une convention que le
 * reste du code doit respecter, c'est une impossibilite. La cle elle-meme doit
 * etre creee avec les seuls droits de lecture.
 */

const DEFAULT_BASE_URL = 'https://api.whatnot.com/seller-api/rest/v2';

/**
 * Chemins des ressources, relatifs a `baseUrl`.
 *
 * La FORME des reponses a ete observee sur l'API reelle ; les chemins, eux,
 * sont deduits du nom des operations et n'ont pas pu etre confrontes a la
 * documentation. Ils sont donc surchargeables un par un (variable
 * WHATNOT_API_PATHS, voir config.js), et `npm run whatnot:check` teste chaque
 * ressource separement pour montrer laquelle repond.
 */
export const DEFAULT_PATHS = {
  me: '/me',
  orders: '/orders',
  order: '/orders/{id}',
  orderItems: '/orders/{id}/items',
  shipments: '/shipments',
  shipment: '/shipments/{id}',
  shipmentItems: '/shipments/{id}/items',
};

/** Seau a jetons : serialise les appels pour ne jamais depasser le quota. */
class RateLimiter {
  /**
   * @param {number} perSecond requetes par seconde autorisees
   */
  constructor(perSecond = 2) {
    this.intervalMs = Math.ceil(1000 / Math.max(0.1, perSecond));
    this.queue = Promise.resolve();
    this.nextSlotMs = 0;
  }

  /** Enchaine `fn` apres le prochain creneau disponible. */
  schedule(fn) {
    const run = async () => {
      const now = Date.now();
      const wait = Math.max(0, this.nextSlotMs - now);
      if (wait > 0) await sleep(wait);
      this.nextSlotMs = Math.max(now, this.nextSlotMs) + this.intervalMs;
      return fn();
    };
    // On chaine sur la queue pour garantir l'ordre et la serialisation, sans
    // propager l'echec d'un appel aux suivants.
    const result = this.queue.then(run, run);
    this.queue = result.then(noop, noop);
    return result;
  }

  /** Repousse tous les creneaux (appele sur 429). */
  backoff(ms) {
    this.nextSlotMs = Math.max(this.nextSlotMs, Date.now() + ms);
  }
}

export class WhatnotError extends Error {
  constructor(message, { status, body, path } = {}) {
    super(message);
    this.name = 'WhatnotError';
    this.status = status;
    this.body = body;
    this.path = path;
  }
}

export class WhatnotClient {
  /**
   * @param {object} options
   * @param {string} options.token      jeton d'API Whatnot
   * @param {string} [options.baseUrl]
   * @param {string} [options.authHeader] 'authorization' (defaut) ou 'x-api-key'
   * @param {string} [options.authScheme] prefixe, 'Bearer' par defaut
   * @param {number} [options.perSecond] quota, 2 par defaut
   * @param {number} [options.maxRetries]
   * @param {typeof fetch} [options.fetchImpl] injectable pour les tests
   * @param {Partial<typeof DEFAULT_PATHS>} [options.paths] surcharges de chemins
   */
  constructor({
    token,
    baseUrl = DEFAULT_BASE_URL,
    authHeader = 'authorization',
    authScheme = 'Bearer',
    perSecond = 2,
    maxRetries = 3,
    fetchImpl,
    paths = {},
  } = {}) {
    this.token = token;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.authHeader = authHeader.toLowerCase();
    this.authScheme = authScheme;
    this.maxRetries = maxRetries;
    this.paths = { ...DEFAULT_PATHS, ...paths };
    this.limiter = new RateLimiter(perSecond);
    this.fetchImpl = fetchImpl || globalThis.fetch;
    this.stats = { requests: 0, retries: 0, rateLimited: 0, errors: 0 };
  }

  get configured() {
    return Boolean(this.token);
  }

  /**
   * Requete brute, limitee en debit et retentee sur 429 / 5xx.
   * @param {string} path chemin commencant par /
   * @param {{method?: string, query?: object}} options
   */
  async request(path, { method = 'GET', query } = {}) {
    if (String(method).toUpperCase() !== 'GET') {
      throw new WhatnotError(
        `Lecture seule : la methode ${method} est refusee (aucune ecriture chez Whatnot)`,
        { path },
      );
    }
    if (!this.configured) {
      throw new WhatnotError('Jeton API Whatnot absent', { path });
    }
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null || value === '') continue;
      url.searchParams.set(key, String(value));
    }

    let lastError;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const response = await this.limiter.schedule(() => {
        this.stats.requests += 1;
        return this.fetchImpl(url.toString(), {
          method: 'GET',
          headers: {
            [this.authHeader]: this.authScheme
              ? `${this.authScheme} ${this.token}`
              : this.token,
            accept: 'application/json',
          },
        });
      });

      // L'API annonce son quota a chaque reponse : on s'y aligne plutot que de
      // garder notre hypothese de depart.
      this.adoptRateLimit(response.headers);

      if (response.status === 429) {
        this.stats.rateLimited += 1;
        const reset = Number(response.headers.get('ratelimit-reset'));
        // En-tete absent ou illisible : une seconde, la taille de la fenetre.
        const resetSeconds = Number.isFinite(reset) && reset >= 0 ? reset : 1;
        this.limiter.backoff(resetSeconds * 1000 + 100);
        if (attempt < this.maxRetries) {
          this.stats.retries += 1;
          continue;
        }
      }

      if (response.status >= 500 && attempt < this.maxRetries) {
        this.stats.retries += 1;
        this.limiter.backoff(500 * 2 ** attempt);
        continue;
      }

      const text = await response.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { raw: text.slice(0, 500) };
        }
      }

      if (!response.ok) {
        this.stats.errors += 1;
        lastError = new WhatnotError(
          `HTTP ${response.status} sur ${path}${parsed?.message ? ` : ${parsed.message}` : ''}`,
          { status: response.status, body: parsed, path },
        );
        // 4xx hors 429 : inutile de reessayer, la requete est fautive.
        if (response.status !== 429) throw lastError;
        continue;
      }

      return parsed;
    }
    throw lastError || new WhatnotError(`Echec apres ${this.maxRetries} tentatives`, { path });
  }

  /** Aligne le limiteur sur le quota reellement annonce par l'API. */
  adoptRateLimit(headers) {
    const raw = headers?.get?.('ratelimit-limit');
    if (!raw) return;
    // Format observe : "2, 2;w=1" -> 2 requetes par fenetre de 1 s.
    const match = String(raw).match(/(\d+)\s*;\s*w\s*=\s*(\d+)/);
    if (!match) return;
    const perSecond = Number(match[1]) / Number(match[2]);
    if (!Number.isFinite(perSecond) || perSecond <= 0) return;
    const intervalMs = Math.ceil(1000 / perSecond);
    // On ne desserre jamais en dessous de notre marge : on ne fait que resserrer.
    if (intervalMs > this.limiter.intervalMs) this.limiter.intervalMs = intervalMs;
  }

  /**
   * Parcourt une collection paginee par curseur.
   * @param {string} path
   * @param {{limit?: number, reverse?: boolean, maxPages?: number, maxItems?: number, stopWhen?: (item: object) => boolean}} options
   * @returns {Promise<object[]>}
   */
  async paginate(path, { limit = 50, reverse = true, maxPages = 20, maxItems = Infinity, stopWhen } = {}) {
    const out = [];
    let cursor;
    for (let page = 0; page < maxPages; page += 1) {
      const payload = await this.request(path, { query: { limit, reverse, cursor } });
      const items = payload?.data ?? [];
      for (const item of items) {
        // `stopWhen` permet la synchronisation incrementale : on s'arrete des
        // qu'on retombe sur du deja connu, au lieu de rejouer tout l'historique.
        if (stopWhen?.(item)) return out;
        out.push(item);
        if (out.length >= maxItems) return out;
      }
      cursor = payload?.next_cursor;
      if (!cursor || items.length === 0) break;
    }
    return out;
  }

  // ----------------------------------------------------------- ressources

  /** Resout un chemin de ressource, avec son identifiant eventuel. */
  path(name, id) {
    const template = this.paths[name];
    if (!template) throw new WhatnotError(`Chemin inconnu : ${name}`);
    return id === undefined ? template : template.replace('{id}', encodeURIComponent(id));
  }

  me() {
    return this.request(this.path('me'));
  }

  listOrders(options) {
    return this.paginate(this.path('orders'), options);
  }

  getOrder(orderId) {
    return this.request(this.path('order', orderId));
  }

  listOrderItems(orderId, options) {
    return this.paginate(this.path('orderItems', orderId), options);
  }

  listShipments(options) {
    return this.paginate(this.path('shipments'), options);
  }

  getShipment(shipmentId) {
    return this.request(this.path('shipment', shipmentId));
  }

  listShipmentItems(shipmentId, options) {
    return this.paginate(this.path('shipmentItems', shipmentId), options);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function noop() {}

export { RateLimiter, DEFAULT_BASE_URL };
