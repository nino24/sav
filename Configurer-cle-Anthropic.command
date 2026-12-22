#!/bin/bash
# Enregistre la clé API Anthropic dans le fichier .env (double-clic).
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js n'est pas installé. Lancez d'abord Demarrer-SAV.command."
  read -r -p "Appuyez sur Entrée pour fermer."
  exit 1
fi
node scripts/configurer-cle.js
echo
read -r -p "Appuyez sur Entrée pour fermer."
