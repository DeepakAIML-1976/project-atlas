@echo off
title Project Atlas - One-Time Teams Web Sign-In Setup
echo ================================================================
echo   PROJECT ATLAS - AUTHENTICATED TEAMS WEB PROFILE SETUP
echo ================================================================
echo This opens Microsoft Teams Web in a dedicated persistent browser
echo profile so Atlas can auto-join scheduled meetings using YOUR
echo corporate Teams account (no guest or cloned account).
echo.
echo Sign in with deepak.paranjape@kentplc.com (+ MFA), wait for Teams
echo to finish loading, then close the browser window.
echo.
cd /d "%~dp0"
"C:\Program Files\nodejs\node.exe" scripts\teams_user_account_joiner.mjs --setup-login
pause
