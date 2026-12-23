@echo off
rem Installe la cle de l API Whatnot (lecture seule) dans les variables de votre session Windows (double-clic).
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js n est pas installe. Lancez d abord Demarrer-SAV.bat.
  pause
  exit /b 1
)
node scripts\configurer-cle-whatnot.js
echo.
pause
