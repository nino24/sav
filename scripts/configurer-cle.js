#!/usr/bin/env node
/**
 * Enregistre la cle API Anthropic dans le fichier .env, sans avoir a ouvrir ce
 * fichier. Appele par les lanceurs Configurer-cle-Anthropic (.bat / .command),
 * ou par `npm run cle`.
 *
 * La cle est saisie au clavier (collee), jamais affichee, et n'est ecrite que
 * dans .env — un fichier local, ignore par git. Elle n'est envoyee qu'a
 * Anthropic, pour verifier qu'elle est acceptee.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, '.env');
const example = path.join(root, '.env.example');

/** Pose une question sans afficher ce qui est tape ou colle. */
export function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    let muted = false;
    const write = rl._writeToOutput?.bind(rl);
    rl._writeToOutput = (text) => {
      if (!muted) write?.(text);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}

/**
 * Demande a Anthropic si la cle est acceptee (liste des modeles : gratuit).
 * @returns {Promise<'ok'|'refused'|'unknown'>}
 */
async function check(key) {
  const base = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/v1/models?limit=1`, {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) return 'ok';
    // 401 : cle inconnue d'Anthropic. Un 403 peut venir d'un pare-feu : on ne conclut pas.
    if (res.status === 401) return 'refused';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Ecrit la cle dans .env (cree depuis .env.example au besoin), sans toucher au reste. */
export function writeKey(key, file = target, template = example) {
  let content;
  if (existsSync(file)) content = readFileSync(file, 'utf8');
  else {
    content = readFileSync(template, 'utf8')
      // Premiere installation : brouillons seulement, comme le lanceur.
      .replace(/^SAV_AUTO_SEND_ENABLED=.*$/m, 'SAV_AUTO_SEND_ENABLED=false');
  }
  const line = `ANTHROPIC_API_KEY=${key}`;
  content = /^ANTHROPIC_API_KEY=.*$/m.test(content)
    ? content.replace(/^ANTHROPIC_API_KEY=.*$/m, () => line)
    : `${content.replace(/\n*$/, '\n')}${line}\n`;
  writeFileSync(file, content, 'utf8');
}

async function main() {
  console.log('Configuration de la clé API Anthropic');
  console.log('--------------------------------------');
  console.log('1. Créez une clé sur https://console.anthropic.com (menu « API keys », bouton « Create key »).');
  console.log('   Le compte doit avoir des crédits (menu « Billing »).');
  console.log('2. Copiez la clé : elle commence par sk-ant-');
  console.log('3. Collez-la ci-dessous puis appuyez sur Entrée. Elle ne s\'affiche pas : c\'est normal.');
  console.log('   (Windows : clic droit dans cette fenêtre pour coller.)');
  console.log('');

  const key = (await askHidden('Clé : ')).trim().replace(/^["']|["']$/g, '');
  if (!key) {
    console.log('Aucune clé saisie : rien n\'a été modifié.');
    return 1;
  }
  if (!/^sk-ant-[\w-]{20,}$/.test(key)) {
    console.log('Ce texte ne ressemble pas à une clé Anthropic (elle commence par sk-ant- et ne contient pas d\'espace).');
    console.log('Rien n\'a été modifié. Recopiez la clé en entier et relancez.');
    return 1;
  }

  console.log(`Clé reçue (${key.length} caractères, se termine par …${key.slice(-4)}). Vérification auprès d'Anthropic…`);
  const verdict = await check(key);
  if (verdict === 'refused') {
    console.log('Anthropic REFUSE cette clé (mal copiée, supprimée ou désactivée). Rien n\'a été modifié.');
    return 1;
  }
  writeKey(key);
  console.log(
    verdict === 'ok'
      ? 'Clé acceptée par Anthropic et enregistrée dans le fichier .env.'
      : 'Clé enregistrée dans le fichier .env. (Vérification impossible : pas de connexion à Anthropic pour l\'instant.)',
  );
  console.log('');
  console.log('IMPORTANT : fermez la fenêtre du relais si elle est ouverte, puis relancez « Demarrer-SAV ».');
  console.log('La clé n\'est lue qu\'au démarrage du relais.');
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code));
}
