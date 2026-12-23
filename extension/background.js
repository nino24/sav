/**
 * Service worker : unique point de sortie reseau de l'extension.
 *
 * Le content script ne parle jamais directement au relais. Deux raisons :
 *  - le jeton d'acces reste hors de la page whatnot.com (un script tiers injecte
 *    dans la page ne peut pas le lire) ;
 *  - les requetes partent de l'origine chrome-extension://, la seule que le
 *    relais accepte en CORS.
 */

const DEFAULT_SETTINGS = {
  relayUrl: 'http://127.0.0.1:8787',
  token: '',
  autoTriage: true,
  // Adresse du responsable (N+1), pour pre-remplir l'e-mail du rapport.
  managerEmail: '',
  selectors: {},
  outgoingSignature: null,
};

async function getSettings() {
  const stored = await chrome.storage.sync.get(DEFAULT_SETTINGS);
  return { ...DEFAULT_SETTINGS, ...stored };
}

async function setSettings(patch) {
  await chrome.storage.sync.set(patch);
  return getSettings();
}

/**
 * Appel HTTP au relais local.
 * @param {string} path
 * @param {{method?: string, body?: object}} options
 */
async function relay(path, { method = 'GET', body } = {}) {
  const settings = await getSettings();
  if (!settings.token) {
    return { ok: false, error: 'Jeton absent : renseignez-le dans les options de l\'extension' };
  }
  const url = `${settings.relayUrl.replace(/\/+$/, '')}${path}`;
  try {
    const response = await fetch(url, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-sav-token': settings.token,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Le relais est local : pas de cache, pas de cookies.
      cache: 'no-store',
      credentials: 'omit',
    });
    const text = await response.text();
    const data = text ? JSON.parse(text) : {};
    if (!response.ok) {
      return {
        ok: false,
        error: data.message || `HTTP ${response.status}`,
        status: response.status,
        problems: data.problems,
      };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// Onglet des options demande depuis le panneau, le temps que la page s'ouvre.
let wantedOptionsTab = '';

const HANDLERS = {
  getSettings: () => getSettings().then((data) => ({ ok: true, data })),
  setSettings: (payload) => setSettings(payload).then((data) => ({ ok: true, data })),
  // Depuis le panneau : la page des options n'est pas atteignable autrement.
  // `tab` : l'onglet des options a montrer (« consignes », « suivi »…).
  openOptions: async (payload) => {
    wantedOptionsTab = typeof payload?.tab === 'string' ? payload.tab.slice(0, 20) : '';
    await chrome.runtime.openOptionsPage();
    // Page deja ouverte : elle ne se recharge pas, on lui indique l'onglet.
    if (wantedOptionsTab) {
      try {
        chrome.runtime.sendMessage?.({ action: 'showOptionsTab', tab: wantedOptionsTab })?.catch?.(() => {});
      } catch {
        // Aucune page pour recevoir le message : elle le demandera en s'ouvrant.
      }
    }
    return { ok: true };
  },
  // La page des options, en s'ouvrant, demande l'onglet attendu (une fois).
  optionsTab: async () => {
    const tab = wantedOptionsTab;
    wantedOptionsTab = '';
    return { ok: true, data: { tab } };
  },
  health: () => relay('/health'),
  getConfig: () => relay('/v1/config'),
  setConfig: (payload) => relay('/v1/config', { method: 'POST', body: payload }),
  triage: (payload) => relay('/v1/triage', { method: 'POST', body: payload }),
  outcome: (payload) => relay('/v1/outcome', { method: 'POST', body: payload }),
  link: (payload) => relay('/v1/link', { method: 'POST', body: payload }),
  whatnot: () => relay('/v1/whatnot'),
  replies: () => relay('/v1/replies'),
  saveReply: (payload) => relay('/v1/replies', { method: 'POST', body: payload }),
  deleteReply: (payload) => relay('/v1/replies/delete', { method: 'POST', body: payload }),
  previewReply: (payload) => relay('/v1/replies/preview', { method: 'POST', body: payload }),
  // Historique : collecte (lecture seule) et analyse.
  historyStatus: () => relay('/v1/history'),
  historyKnown: (payload) => relay('/v1/history/known', { method: 'POST', body: payload }),
  historySave: (payload) => relay('/v1/history', { method: 'POST', body: payload }),
  historyPreview: (payload) => relay('/v1/history/preview', { method: 'POST', body: payload }),
  historyReset: () => relay('/v1/history/reset', { method: 'POST', body: {} }),
  historyAnalyze: (payload) => relay('/v1/history/analyze', { method: 'POST', body: payload }),
  historyAnalysis: () => relay('/v1/history/analysis'),
  historyUnread: (payload) => relay('/v1/history/unread', { method: 'POST', body: payload }),
  followUp: () => relay('/v1/followup'),
  followLookup: (payload) => relay('/v1/followup/lookup', { method: 'POST', body: payload }),
  followMark: (payload) => relay('/v1/followup/mark', { method: 'POST', body: payload }),
  consignes: () => relay('/v1/consignes'),
  consignesImport: (payload) => relay('/v1/consignes', { method: 'POST', body: payload }),
  consignesReset: () => relay('/v1/consignes/reset', { method: 'POST', body: {} }),
  consignesCase: (payload) => relay('/v1/consignes/case', { method: 'POST', body: payload }),
  customerOrders: (payload) => relay('/v1/customer/orders', { method: 'POST', body: payload }),
  day: () => relay('/v1/day'),
  report: (payload) => relay('/v1/report', { method: 'POST', body: payload }),
  reportDone: (payload) => relay('/v1/report/done', { method: 'POST', body: payload || {} }),
  historyDone: (payload) => relay('/v1/history/done', { method: 'POST', body: payload || {} }),
  exportCsv: (payload) => relay(`/v1/export?what=${payload?.what === 'replies' ? 'replies' : 'conversations'}`),
  proposals: () => relay('/v1/replies/proposals'),
  dismissProposal: (payload) => relay('/v1/replies/proposals/dismiss', { method: 'POST', body: payload }),
  stats: () => relay('/v1/stats'),
  audit: () => relay('/v1/audit?limit=50'),
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = HANDLERS[message?.action];
  if (!handler) {
    sendResponse({ ok: false, error: `Action inconnue : ${message?.action}` });
    return false;
  }
  Promise.resolve(handler(message.payload))
    .then(sendResponse)
    .catch((err) => sendResponse({ ok: false, error: err.message }));
  return true; // reponse asynchrone
});

chrome.action?.onClicked?.addListener(() => chrome.runtime.openOptionsPage());
