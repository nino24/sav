#!/usr/bin/env node
/**
 * Preparation du premier demarrage, appelee par les lanceurs
 * (Demarrer-SAV.bat, Demarrer-SAV.command).
 *
 * Cree le fichier .env s'il n'existe pas, avec l'envoi automatique DESACTIVE :
 * a la premiere installation, l'outil prepare des brouillons et n'envoie rien
 * seul. Un .env existant n'est jamais modifie.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, '.env');
const example = path.join(root, '.env.example');

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 12)) {
  console.error(`Node.js ${process.versions.node} est trop ancien : installez la version LTS depuis https://nodejs.org`);
  process.exit(1);
}

if (existsSync(target)) {
  console.log('[sav] Fichier .env deja present : inchange.');
} else {
  const content = readFileSync(example, 'utf8')
    .replace(/^SAV_AUTO_SEND_ENABLED=.*$/m, 'SAV_AUTO_SEND_ENABLED=false')
    // Pas de fausse cle : sans cle, la collecte de l'historique fonctionne
    // quand meme ; l'analyse et le triage la demanderont.
    .replace(/^ANTHROPIC_API_KEY=.*$/m, 'ANTHROPIC_API_KEY=');
  writeFileSync(target, content, 'utf8');
  console.log('[sav] Fichier .env cree. Envoi automatique DESACTIVE (brouillons seulement).');
  console.log('[sav] Cle Anthropic a renseigner plus tard dans .env (ligne ANTHROPIC_API_KEY=).');
}
