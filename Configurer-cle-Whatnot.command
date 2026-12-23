#!/bin/bash
# Installe la clé de l'API Whatnot (lecture seule), hors du dossier de l'outil (double-clic).
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js n'est pas installé. Lancez d'abord Demarrer-SAV.command."
  read -r -p "Appuyez sur Entrée pour fermer."
  exit 1
fi
node scripts/configurer-cle-whatnot.js
echo
read -r -p "Appuyez sur Entrée pour fermer."
