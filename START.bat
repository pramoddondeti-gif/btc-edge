@echo off
cd /d "%~dp0"
start "BTC Edge server" cmd /k node tools\dev-server.mjs 8001
timeout /t 5 /nobreak >nul
start "" http://localhost:8001