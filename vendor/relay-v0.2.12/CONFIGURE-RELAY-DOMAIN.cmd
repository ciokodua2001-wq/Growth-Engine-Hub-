@echo off
cd /d "%~dp0"
node configure-domain.mjs
if errorlevel 1 echo Relay domain configuration failed. Your private configuration was not changed.
pause
