@echo off
rem ============================================================
rem  Double-click to push local commits to GitHub.
rem
rem  Why this is only a wrapper
rem  --------------------------
rem  cmd.exe reads .cmd files in the console code page, so this
rem  file MUST stay pure ASCII (UTF-8 Chinese here would be
rem  mangled into stray commands -- that is why the messages
rem  used to be English only).
rem
rem  The real work is in scripts\push-github.mjs:
rem    * prints proper Chinese messages;
rem    * first probes a set of GitHub IPs (TLS + HTTP), because
rem      the DNS on some networks hands out a github.com IP that
rem      cannot be reached, which makes plain "git push" sit
rem      silently for ~21s per attempt and look frozen;
rem    * pushes through a probed IP via git's http.curloptResolve;
rem    * falls back to the next reachable IP, and says clearly
rem      (within a few seconds) when GitHub is unreachable;
rem    * writes the same tmp-push-log.txt as before.
rem
rem  Node.js (22.5+) is already required by this project, and
rem  "node" is on PATH on the machine that runs this file.
rem  chcp 65001 switches the console to UTF-8 so the Chinese
rem  output from Node renders correctly.
rem ============================================================

cd /d "%~dp0"
chcp 65001 >nul

where node >nul 2>nul
if errorlevel 1 goto NONODE

node scripts\push-github.mjs
set PUSHCODE=%ERRORLEVEL%
echo.
pause
exit /b %PUSHCODE%

:NONODE
echo.
echo   [X] Node.js not found on PATH.
echo   This project needs Node.js 22.5 or newer: https://nodejs.org
echo.
pause
exit /b 1
