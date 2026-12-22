@echo off
rem Lanceur Windows : double-cliquez pour installer (la premiere fois) et demarrer le relais.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js n est pas installe. Installez la version LTS depuis https://nodejs.org puis relancez ce fichier.
  start https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installation des composants, une seule fois...
  call npm install
  if errorlevel 1 (
    echo L installation a echoue. Copiez le message ci-dessus.
    pause
    exit /b 1
  )
)
node scripts\premier-demarrage.js
if errorlevel 1 (
  pause
  exit /b 1
)
echo.
echo Le relais demarre. Copiez le jeton d acces affiche ci-dessous dans les options de l extension.
echo Laissez cette fenetre ouverte tant que vous utilisez l extension.
echo.
call npm start
pause
