#!/usr/bin/env node
/**
 * Installe la cle de l'API Whatnot sur ce poste, sans rien ecrire dans le
 * dossier de l'outil. Appele par le lanceur Configurer-cle-Whatnot (.bat), ou
 * par `npm run cle:whatnot`.
 *
 * La cle est saisie au clavier (collee), jamais affichee. Elle est verifiee en
 * LECTURE aupres de Whatnot, puis rangee dans les variables d'environnement de
 * l'utilisateur (Windows : `setx` ; macOS : ~/.zprofile), la ou le relais la
 * lit au demarrage. Elle n'entre ni dans .env ni dans aucun fichier du projet.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { askHidden } from './configurer-cle.js';
import { WhatnotClient } from '../server/whatnot.js';
import { whatnotEnv } from '../server/config.js';

const VARIABLE = 'WHATNOT_API_KEY';

/**
 * Ce texte peut-il etre une cle ? (Pas d'espace, une longueur plausible, et pas
 * de « / » ni de « - » en tete, que `setx` prendrait pour une option.)
 */
export function looksLikeKey(key) {
  const text = String(key ?? '');
  return text.length >= 16 && text.length <= 1000 && !/\s/.test(text) && !/^[/-]/.test(text);
}

/**
 * Range la cle dans l'environnement de l'utilisateur.
 * @returns {{where: string}|{manual: string}} ou elle est rangee, ou quoi faire a la main
 */
export function storeKey(key, { platform = process.platform, run = execFileSync, home = homedir() } = {}) {
  if (platform === 'win32') {
    // Sans passer par un interpreteur : la cle n'est jamais dans une ligne de commande reecrite.
    try {
      run('setx', [VARIABLE, key], { stdio: 'ignore' });
    } catch (err) {
      // Le message d'erreur de Node reprend la commande, donc la cle : on ne
      // le laisse jamais remonter jusqu'a l'ecran.
      throw new Error(`la commande « setx » a échoué${err?.status ? ` (code ${err.status})` : ''}`);
    }
    return { where: 'les variables d\'environnement de votre session Windows' };
  }
  if (platform === 'darwin') {
    const file = path.join(home, '.zprofile');
    const line = `export ${VARIABLE}='${key.replace(/'/g, '')}'`;
    const current = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const pattern = new RegExp(`^export ${VARIABLE}=.*$`, 'm');
    const next = pattern.test(current) ? current.replace(pattern, () => line) : `${current.replace(/\n*$/, current ? '\n' : '')}${line}\n`;
    writeFileSync(file, next, { encoding: 'utf8', mode: 0o600 });
    return { where: `le fichier ${file} (hors du dossier de l'outil)` };
  }
  return { manual: `Ajoutez « export ${VARIABLE}=... » au fichier de démarrage de votre terminal, puis relancez le relais.` };
}

/**
 * Essaie la cle, en lecture seule.
 * @returns {Promise<{verdict: 'ok'|'refused'|'unknown', account?: string, orders?: number, buyers?: number, error?: string}>}
 */
export async function checkKey(key, { env = process.env, fetchImpl } = {}) {
  const client = new WhatnotClient({ ...whatnotEnv(env), token: key, ...(fetchImpl ? { fetchImpl } : {}) });
  try {
    const me = await client.me();
    const result = { verdict: 'ok', account: me?.username || '' };
    try {
      const orders = await client.listOrders({ limit: 10, maxItems: 10 });
      result.orders = orders.length;
      result.buyers = orders.filter((order) => order.buyer).length;
    } catch (err) {
      // Cle acceptee, mais sans droit de lecture sur les commandes.
      result.orders = -1;
      result.error = err.message;
    }
    return result;
  } catch (err) {
    if (err.status === 401 || err.status === 403) return { verdict: 'refused' };
    return { verdict: 'unknown', error: err.message };
  }
}

async function main() {
  console.log('Installation de la clé Whatnot (lecture seule)');
  console.log('----------------------------------------------');
  console.log('1. Ouvrez le tableau de bord développeur de Whatnot (developers.whatnot.com),');
  console.log('   onglet « Personal access tokens », bouton « Generate new token ».');
  console.log('   ATTENTION : créez une NOUVELLE clé. Ne cliquez pas « Regenerate » sur une clé');
  console.log('   existante : cela la remplacerait et couperait le logiciel qui s\'en sert déjà.');
  console.log('2. Nom : par exemple « SAV extension ». Droits : cochez UNIQUEMENT des cases de');
  console.log('   lecture (read) : commandes et expéditions. Aucune case d\'écriture (write).');
  console.log('   (La lecture « customers », si elle est proposée, peut permettre à Whatnot d\'indiquer');
  console.log('   l\'acheteur de chaque commande ; l\'outil n\'en garde qu\'une empreinte, jamais le pseudo.)');
  console.log('3. Copiez la clé : elle n\'est affichée qu\'une fois.');
  console.log('4. Collez-la ci-dessous puis appuyez sur Entrée. Elle ne s\'affiche pas : c\'est normal.');
  console.log('   (Windows : clic droit dans cette fenêtre pour coller.)');
  console.log('');

  const key = (await askHidden('Clé : ')).trim().replace(/^["']|["']$/g, '');
  if (!key) {
    console.log('Aucune clé saisie : rien n\'a été modifié.');
    return 1;
  }
  if (!looksLikeKey(key)) {
    console.log('Ce texte ne ressemble pas à une clé (trop court, trop long, ou avec un espace). Rien n\'a été modifié.');
    return 1;
  }

  console.log(`Clé reçue (${key.length} caractères, se termine par …${key.slice(-4)}). Essai en lecture auprès de Whatnot…`);
  const check = await checkKey(key);
  if (check.verdict === 'refused') {
    console.log('Whatnot REFUSE cette clé (mal copiée, expirée ou supprimée). Rien n\'a été modifié.');
    return 1;
  }
  if (check.verdict === 'ok') {
    console.log(`Clé acceptée${check.account ? ` : compte « ${check.account} »` : ''}.`);
    if (check.orders === -1) {
      console.log('MAIS elle ne peut pas lire les commandes : il lui manque le droit de lecture des commandes.');
      console.log('Rien n\'a été modifié. Recréez la clé en cochant la lecture des commandes et des expéditions.');
      return 1;
    }
    console.log(`Lecture des commandes : oui (${check.orders} lues pour l'essai).`);
    console.log(
      check.buyers
        ? 'Whatnot indique l\'acheteur de chaque commande : le rapprochement client ↔ commande sera automatique.'
        : 'Whatnot n\'indique pas l\'acheteur des commandes : vous rattacherez la commande au client d\'un clic dans le panneau (une fois par client).',
    );
  } else {
    console.log(`Vérification impossible pour l'instant (${check.error || 'pas de connexion'}). La clé est enregistrée quand même.`);
  }

  let stored;
  try {
    stored = storeKey(key);
  } catch (err) {
    // Jamais le detail brut d'une erreur ici : il pourrait contenir la cle.
    console.log(`Enregistrement impossible : ${String(err?.message || 'erreur inconnue').split(key).join('…')}. Rien n'a été enregistré.`);
    return 1;
  }
  if (stored.manual) {
    console.log(stored.manual);
    return 1;
  }
  console.log(`Clé enregistrée dans ${stored.where}. Elle n'est écrite dans aucun fichier de l'outil.`);
  console.log('');
  console.log('IMPORTANT : fermez la fenêtre du relais si elle est ouverte, puis relancez « Demarrer-SAV ».');
  console.log('Dans les options de l\'extension, la ligne « Commandes Whatnot » doit passer au vert.');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code));
}
