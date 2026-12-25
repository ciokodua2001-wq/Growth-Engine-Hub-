@echo off
cd /d "%~dp0"
echo Relay isolated local live test mode. No Lightsail, domain or tunnel required for supported tests.
echo Stop any previous Relay instance before continuing. Actual posts require your explicit authorization.
choice /C YN /M "Configure real local test connections and enable explicit real test posts"
if errorlevel 2 exit /b 0
node configure-domain.mjs --local-test
if errorlevel 1 (pause & exit /b 1)
node launch.mjs
if errorlevel 1 pause
