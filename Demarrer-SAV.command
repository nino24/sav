#!/bin/bash
# Lanceur Mac : double-cliquez pour installer (la premiere fois) et demarrer le relais.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js n'est pas installé. Installez la version LTS depuis https://nodejs.org puis relancez ce fichier."
  command -v open >/dev/null 2>&1 && open https://nodejs.org
  read -r -p "Appuyez sur Entrée pour fermer."
  exit 1
fi
if [ ! -d node_modules ]; then
  echo "Installation des composants, une seule fois…"
  if ! npm install; then
    echo "L'installation a échoué. Copiez le message ci-dessus."
    read -r -p "Appuyez sur Entrée pour fermer."
    exit 1
  fi
fi
if ! node scripts/premier-demarrage.js; then
  read -r -p "Appuyez sur Entrée pour fermer."
  exit 1
fi
echo
echo "Le relais démarre. Copiez le jeton d'accès affiché ci-dessous dans les options de l'extension."
echo "Laissez cette fenêtre ouverte tant que vous utilisez l'extension."
echo
npm start
read -r -p "Appuyez sur Entrée pour fermer."
