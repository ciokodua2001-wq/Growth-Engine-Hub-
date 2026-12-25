@echo off
cd /d "%~dp0"
node configure-facebook-oauth.mjs
if errorlevel 1 (pause & exit /b 1)
node launch.mjs
if errorlevel 1 pause
