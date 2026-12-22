@echo off
rem Enregistre la cle API Anthropic dans le fichier .env (double-clic).
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js n est pas installe. Lancez d abord Demarrer-SAV.bat.
  pause
  exit /b 1
)
node scripts\configurer-cle.js
echo.
pause
