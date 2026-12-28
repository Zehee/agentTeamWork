@echo off
rem cockpit.cmd - cockpit launcher (Windows)
rem Behavior: resolve main repo root from the directory containing this script
rem (cd into ROOT_DIR so callers from outside the repo also resolve the repo),
rem attach to a healthy instance or start a detached service, then open the page.
rem Close via the page button or "node scripts\cockpit.mjs --stop" from the repo.
setlocal
set "ROOT_DIR=%~dp0"
set "SCRIPT=%ROOT_DIR%scripts\cockpit.mjs"
if not exist "%SCRIPT%" set "SCRIPT=%ROOT_DIR%scripts\agentTeamWork\scripts\cockpit.mjs"
if not exist "%SCRIPT%" (
  echo cockpit.mjs not found under "%ROOT_DIR%" 1>&2
  exit /b 1
)
cd /d "%ROOT_DIR%"
node "%SCRIPT%" --launch %*
set "RC=%ERRORLEVEL%"
endlocal & exit /b %RC%
