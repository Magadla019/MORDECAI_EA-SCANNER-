@echo off
title SERIES X ULTRA - first time setup
cd /d "%~dp0backend"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed yet. Install it first, then double-click this file again.
  pause
  exit /b
)
if exist .env (
  echo A settings file already exists. Delete the file backend\.env if you want to start again.
  pause
  exit /b
)
echo.
echo Answer 4 questions. After each answer press Enter.
echo Use letters and numbers only for the password.
echo.
set /p ADMINPW=1 of 4 - Type your ADMIN PASSWORD, 10 or more letters and numbers: 
set /p ANTH=2 of 4 - Right-click to paste your ANTHROPIC key then press Enter, or just press Enter to skip: 
set /p META=3 of 4 - Right-click to paste your METAAPI token then press Enter, or just press Enter to skip: 
set /p ORIGIN=4 of 4 - Type your GitHub app address like https://yourname.github.io then press Enter, or just press Enter to skip: 
if defined ORIGIN if "%ORIGIN:~-1%"=="/" set ORIGIN=%ORIGIN:~0,-1%
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "$b=New-Object byte[] 32;(New-Object Security.Cryptography.RNGCryptoServiceProvider).GetBytes($b);($b|ForEach-Object{$_.ToString('x2')}) -join ''"`) do set JWTKEY=%%i
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "$b=New-Object byte[] 32;(New-Object Security.Cryptography.RNGCryptoServiceProvider).GetBytes($b);($b|ForEach-Object{$_.ToString('x2')}) -join ''"`) do set ENCKEY=%%i
(
echo PORT=8080
echo JWT_SECRET=%JWTKEY%
echo CREDENTIAL_ENCRYPTION_KEY=%ENCKEY%
echo ADMIN_PASSWORD=%ADMINPW%
echo ANTHROPIC_API_KEY=%ANTH%
echo METAAPI_TOKEN=%META%
echo ALLOWED_ORIGINS=%ORIGIN%
echo DB_PATH=./seriesx.db
echo REGISTRATION_ENABLED=false
echo SIGNAL_TTL_SEC=180
) > .env
echo.
echo Settings saved. Now installing the server parts. This takes 2 to 5 minutes. Yellow lines are fine.
echo.
call npm install
echo.
echo SETUP FINISHED. Press any key to close this window.
pause >nul
