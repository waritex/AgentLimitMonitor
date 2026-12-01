@echo off
cd /d "%~dp0"

if exist "%~dp0dist\AgentLimitsMonitor-win32-x64\AgentLimitsMonitor.exe" (
    start "" "%~dp0dist\AgentLimitsMonitor-win32-x64\AgentLimitsMonitor.exe"
    exit
)

if exist "%~dp0node_modules\electron\dist\electron.exe" (
    start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0."
    exit
)

start "" npm start
exit
