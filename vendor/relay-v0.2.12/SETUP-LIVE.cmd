@echo off
cd /d "%~dp0"
node setup.mjs
if errorlevel 1 goto :end
echo Edit the private .env file in this folder. Do not share the file.
notepad .env
:end
pause
