import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { storeKey, checkKey } from '../scripts/configurer-cle-whatnot.js';
import { makeFetch } from './fixtures/whatnot-api.js';

test('cle Whatnot sous Windows : rangee par setx, sans interpreteur', () => {
  const calls = [];
  const stored = storeKey('wn_pat_tk_abc', { platform: 'win32', run: (...args) => calls.push(args) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'setx');
  assert.deepEqual(calls[0][1], ['WHATNOT_API_KEY', 'wn_pat_tk_abc']);
  assert.match(stored.where, /Windows/);
});

test('cle Whatnot sous macOS : une seule ligne dans ~/.zprofile, le reste intact', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'sav-home-'));
  try {
    writeFileSync(path.join(home, '.zprofile'), 'export PATH="$PATH:/opt/bin"\n');
    storeKey('premiere', { platform: 'darwin', home });
    storeKey('seconde', { platform: 'darwin', home });
    const content = readFileSync(path.join(home, '.zprofile'), 'utf8');
    assert.equal(content, 'export PATH="$PATH:/opt/bin"\nexport WHATNOT_API_KEY=\'seconde\'\n');
    assert.deepEqual(readdirSync(home), ['.zprofile']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('cle Whatnot ailleurs : rien n\'est ecrit, on dit quoi faire', () => {
  const stored = storeKey('abc', { platform: 'linux', run: () => assert.fail('aucune commande') });
  assert.match(stored.manual, /WHATNOT_API_KEY/);
});

test('essai de la cle : lecture seule, et dit si l\'acheteur est renvoye', async () => {
  const methods = [];
  const fake = makeFetch();
  const fetchImpl = (url, init = {}) => {
    methods.push(init.method || 'GET');
    return fake(url, init);
  };
  const check = await checkKey('cle-d-essai', { env: {}, fetchImpl });
  assert.equal(check.verdict, 'ok');
  assert.ok(check.orders > 0);
  // Le faux API reproduit l'API reelle : `buyer` y est vide.
  assert.equal(check.buyers, 0);
  assert.ok(methods.every((method) => method === 'GET'), methods.join(','));
});

test('essai de la cle : refusee', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ message: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
  assert.deepEqual(await checkKey('mauvaise', { env: {}, fetchImpl }), { verdict: 'refused' });
});
