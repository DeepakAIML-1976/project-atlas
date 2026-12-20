@echo off
cd /d "%~dp0"
set PATH=C:\Program Files\nodejs;%APPDATA%\npm;%PATH%
echo Launching Project Atlas — Local Workstation Desktop App (Private Local DB + System Tray)...
call pnpm.cmd --filter @workspace/atlas-desktop run start
