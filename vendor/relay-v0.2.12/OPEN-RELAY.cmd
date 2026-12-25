@echo off
cd /d "%~dp0"
echo Starting Relay in your local Windows session...
node launch.mjs --restart-if-old
if errorlevel 1 pause
