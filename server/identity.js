/**
 * Pseudonymisation des identites client.
 *
 * Regle de la boutique : aucune donnee acheteur (nom, adresse, e-mail) dans les
 * fichiers. Le relais a pourtant besoin de reconnaitre un client d'une
 * conversation a l'autre — pour savoir qu'une commande lui a deja ete
 * rattachee, ou qu'une conversation a deja ete collectee.
 *
 * Il n'a pas besoin de savoir QUI c'est : seulement que c'est LE MEME. On
 * ecrit donc une empreinte du pseudo, jamais le pseudo. L'empreinte est salee
 * par une valeur propre a l'installation (data/.salt) : deux boutiques ne
 * produisent pas la meme empreinte pour un meme client, et un fichier copie
 * ailleurs ne se rapproche de rien.
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const salts = new Map();

function saltFor(dataDir) {
  if (salts.has(dataDir)) return salts.get(dataDir);
  const file = path.join(dataDir, '.salt');
  let salt;
  try {
    salt = readFileSync(file, 'utf8').trim();
  } catch {
    salt = '';
  }
  if (!salt) {
    salt = randomBytes(16).toString('hex');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(file, salt, { mode: 0o600 });
  }
  salts.set(dataDir, salt);
  return salt;
}

/** Forme canonique d'un pseudo : « @Marie_Lecoq » et « marie_lecoq » sont le meme client. */
export function normalizeUsername(name) {
  return String(name ?? '').trim().replace(/^@/, '').toLowerCase();
}

/**
 * Empreinte stable d'un identifiant client. Chaine vide si l'identifiant l'est.
 * @param {string} value pseudo, ou tout identifiant de conversation
 * @param {string} dataDir dossier de donnees de l'installation
 */
export function identityKey(value, dataDir) {
  const normalized = normalizeUsername(value);
  if (!normalized) return '';
  return createHash('sha256').update(`${saltFor(dataDir)}:${normalized}`).digest('hex').slice(0, 24);
}
