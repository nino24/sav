#!/usr/bin/env node
/**
 * Faux serveur Whatnot, pour essayer le relais sans jeton reel.
 *
 *   node test/fixtures/mock-server.js            # ecoute sur 127.0.0.1:8799
 *   WHATNOT_API_BASE_URL=http://127.0.0.1:8799/seller-api/rest/v2 WHATNOT_API_KEY=test npm start
 *
 * Il sert les memes charges utiles que les tests (voir whatnot-api.js), y
 * compris `buyer: null` et l'en-tete de quota a 2 requetes par seconde.
 */

import { createServer } from 'node:http';
import { makeFetch, REAL_RATE_LIMIT } from './whatnot-api.js';

const port = Number(process.env.MOCK_PORT) || 8799;
const fake = makeFetch({ rateLimit: REAL_RATE_LIMIT, reset: '1' });

createServer(async (req, res) => {
  if (!req.headers.authorization) {
    res.writeHead(401, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ message: 'missing token' }));
  }
  const response = await fake(`http://mock${req.url}`, { method: req.method });
  res.writeHead(response.status, {
    'content-type': 'application/json',
    'ratelimit-limit': response.headers.get('ratelimit-limit'),
    'ratelimit-remaining': response.headers.get('ratelimit-remaining'),
    'ratelimit-reset': response.headers.get('ratelimit-reset'),
  });
  res.end(await response.text());
}).listen(port, '127.0.0.1', () => {
  console.log(`[mock] faux API Whatnot sur http://127.0.0.1:${port}/seller-api/rest/v2`);
});
