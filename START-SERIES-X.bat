@echo off
title SERIES X ULTRA launcher
echo Starting the SERIES X ULTRA server...
start "SERIES X - SERVER (leave open)" cmd /k "cd /d %~dp0backend && npm start"
timeout /t 6 /nobreak >nul
echo Starting the public address...
start "SERIES X - ADDRESS (leave open)" cmd /k "cd /d %~dp0 && cloudflared tunnel --url http://localhost:8080"
echo.
echo Two black windows opened. Leave both open. You can close this one.
pause
