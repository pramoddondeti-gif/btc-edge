@echo off
rem Double-click this file to start BTC Edge on your computer.
rem It starts the local server and opens http://localhost:8001. Close this window to stop everything.
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js is not installed. Get the LTS version from https://nodejs.org and try again. & pause & exit /b)
start "" http://localhost:8001
node tools\dev-server.mjs 8001
pause
