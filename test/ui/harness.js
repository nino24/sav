/**
 * Banc d'essai de l'interface : un vrai navigateur, le vrai relais, les vrais
 * scripts de l'extension, sur une maquette de la messagerie (donnees inventees).
 *
 * Rien ne sort de la machine : le relais tourne sur un port libre avec un
 * dossier de donnees temporaire, et la maquette est servie en local.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../..');
const EXT = path.join(ROOT, 'extension');

/**
 * Playwright est une dependance facultative : installe dans le depot, ou
 * disponible globalement sur le poste.
 * @returns {Promise<object|null>} le module, ou null s'il est introuvable
 */
export async function loadPlaywright() {
  try {
    return await import('playwright');
  } catch {
    try {
      return createRequire(import.meta.url)('playwright');
    } catch {
      return null;
    }
  }
}

/**
 * Lance Chromium. Si la version de Playwright du depot ne trouve pas son
 * navigateur, on se rabat sur un Chromium deja present (SAV_CHROMIUM).
 */
export async function launchBrowser(playwright) {
  // Aucun trafic de fond : le navigateur ne doit parler qu'a la machine.
  const quiet = ['--disable-background-networking', '--disable-component-update', '--no-first-run'];
  try {
    return await playwright.chromium.launch({ args: quiet });
  } catch (err) {
    const fallback = process.env.SAV_CHROMIUM || '/opt/pw-browsers/chromium';
    if (!existsSync(fallback)) throw err;
    return playwright.chromium.launch({ executablePath: fallback, args: ['--headless', '--no-sandbox', ...quiet] });
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** Lance le relais sur un dossier de donnees vide. */
export async function startRelay({ env = {} } = {}) {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'sav-ui-'));
  const port = await freePort();
  // Pas de cle de modele : les essais ne doivent appeler aucun service exterieur.
  const clean = { ...process.env };
  for (const key of Object.keys(clean)) if (/^(ANTHROPIC_|WHATNOT_)/.test(key)) delete clean[key];
  // Lance depuis le dossier temporaire : le .env du poste n'est pas lu.
  const child = spawn(process.execPath, [path.join(ROOT, 'server/index.js')], {
    cwd: dataDir,
    env: { ...clean, SAV_DATA_DIR: dataDir, SAV_PORT: String(port), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  const token = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`relais muet :\n${log}`)), 15000);
    const onData = (chunk) => {
      log += chunk;
      const found = /jeton d'acces\s+: (\w+)/.exec(log);
      if (found) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => reject(new Error(`relais arrete (${code}) :\n${log}`)));
  });
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    token,
    dataDir,
    /** Appel direct au relais, pour preparer ou verifier un etat. */
    async api(route, body) {
      const res = await fetch(url + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', 'x-sav-token': token },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return res.json();
    },
    journal() {
      try {
        return readFileSync(path.join(dataDir, 'audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    /** Tout ce que le relais a ecrit sur le disque, pour y chercher une fuite. */
    dump() {
      let all = '';
      for (const name of ['audit.jsonl', 'history.jsonl', 'suivi.json', 'consignes.json', 'unread.json', 'links.json']) {
        try {
          all += readFileSync(path.join(dataDir, name), 'utf8');
        } catch {
          // fichier pas encore cree
        }
      }
      return all;
    },
    async stop() {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/**
 * Faux API Whatnot (commandes, colis, suivis inventes), pour les essais ou le
 * relais doit verifier un colis. Renvoie de quoi le brancher sur un relais.
 */
export async function startWhatnotApi() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'test/fixtures/mock-server.js')], {
    env: { ...process.env, MOCK_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('faux API Whatnot muet')), 10000);
    child.stdout.on('data', () => {
      clearTimeout(timer);
      resolve();
    });
    child.once('exit', (code) => reject(new Error(`faux API Whatnot arrete (${code})`)));
  });
  return {
    /** Variables a passer a `startRelay({ env })`. */
    env: { WHATNOT_API_KEY: 'cle-d-essai', WHATNOT_API_BASE_URL: `http://127.0.0.1:${port}/seller-api/rest/v2` },
    async stop() {
      child.kill();
      await new Promise((resolve) => child.once('exit', resolve));
    },
  };
}

/** Sert la maquette de messagerie. */
export async function startMock() {
  const html = readFileSync(path.join(HERE, 'mock-inbox.html'));
  const blank = '<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Autre page</title></head><body><h1>Accueil</h1></body></html>';
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url.startsWith('/autre') ? blank : html);
  });
  const port = await freePort();
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${port}`, stop: () => new Promise((resolve) => server.close(resolve)) };
}

/**
 * Charge le vrai service worker de l'extension dans un bac a sable : les
 * appels de la page passent par son routage et ses messages d'erreur.
 */
export function loadBackground(settings = {}) {
  const stored = { ...settings };
  const listeners = [];
  const opened = [];
  const chrome = {
    storage: {
      sync: {
        get: async (defaults) => ({ ...defaults, ...stored }),
        set: async (patch) => Object.assign(stored, patch),
      },
    },
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      openOptionsPage: () => opened.push('options'),
      lastError: null,
    },
    action: { onClicked: { addListener: () => {} } },
  };
  vm.runInNewContext(readFileSync(path.join(EXT, 'background.js'), 'utf8'), {
    chrome, fetch, console, JSON, Promise, setTimeout, URL,
  });
  const calls = [];
  const delays = {};
  return {
    stored,
    opened,
    calls,
    /** Retard, en ms, applique a une action : `delays.triage = 1500`. */
    delays,
    async call(message) {
      calls.push(message.action);
      if (delays[message.action]) await new Promise((resolve) => setTimeout(resolve, delays[message.action]));
      return new Promise((resolve) => listeners[0](message, {}, resolve));
    },
  };
}

const SHIM = () => {
  window.chrome = {
    runtime: {
      lastError: null,
      sendMessage: (message, callback) => window.__savBackground(message).then(callback),
    },
  };
};

/** Ouvre la maquette avec l'extension injectee comme le ferait Chrome. */
export async function openInbox(browser, { mock, background, convs = [], only = false, noPrefix = false, pathname = '/fr-fr/dashboard/inbox', viewport = { width: 1440, height: 900 }, colorScheme = 'light', scale = Number(process.env.SAV_UI_SCALE) || 1, timezoneId = undefined }) {
  const context = await browser.newContext({ viewport, colorScheme, deviceScaleFactor: scale, timezoneId, permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.exposeFunction('__savBackground', (message) => background.call(message));
  await page.addInitScript(SHIM);
  await page.addInitScript(([list, flag, bare]) => { window.__SAV_TEST_CONVS = list; window.__SAV_TEST_ONLY = flag; window.__SAV_TEST_NO_PREFIX = bare; }, [convs, only, noPrefix]);
  await page.goto(mock.url + pathname);
  await page.addStyleTag({ content: readFileSync(path.join(EXT, 'content/panel.css'), 'utf8') });
  for (const file of ['adapter.js', 'panel.js', 'harvest.js', 'main.js']) {
    await page.addScriptTag({ content: readFileSync(path.join(EXT, 'content', file), 'utf8') });
  }
  await page.waitForSelector('.sav-panel');
  return { page, context, errors };
}

/** Ouvre la page d'options de l'extension. */
export async function openOptions(browser, { background, viewport = { width: 1200, height: 900 }, colorScheme = 'light', scale = Number(process.env.SAV_UI_SCALE) || 1 }) {
  const context = await browser.newContext({ viewport, colorScheme, deviceScaleFactor: scale, acceptDownloads: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.exposeFunction('__savBackground', (message) => background.call(message));
  await page.addInitScript(SHIM);
  await page.goto(`file://${path.join(EXT, 'options.html')}`);
  return { page, context, errors };
}
