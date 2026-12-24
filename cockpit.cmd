@echo off
rem cockpit.cmd - cockpit launcher (Windows)
rem Behavior: resolve main repo root, attach to a healthy instance or start a
rem detached service, then open the page. Close via the page button or
rem "node scripts\cockpit.mjs --stop".
setlocal
set "ROOT_DIR=%~dp0"
set "SCRIPT=%ROOT_DIR%scripts\cockpit.mjs"
if not exist "%SCRIPT%" set "SCRIPT=%ROOT_DIR%scripts\agentTeamWork\scripts\cockpit.mjs"
if not exist "%SCRIPT%" (
  echo cockpit.mjs not found under "%ROOT_DIR%" 1>&2
  exit /b 1
)
node "%SCRIPT%" --launch %*
endlocal
