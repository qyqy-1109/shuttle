@echo off
setlocal
cd /d "%~dp0"
title Shuttle Console - http://127.0.0.1:7317

set "NODE_EXE=%USERPROFILE%\.workbuddy\binaries\node\versions\22.22.2-6\node.exe"
if not exist "%NODE_EXE%" (
  if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
)
if not exist "%NODE_EXE%" set "NODE_EXE=node"

chcp 65001 >nul
"%NODE_EXE%" "%~dp0bin\shuttle.mjs" console %*
if errorlevel 1 (
  echo.
  echo [ERROR] Shuttle Console exited with an error.
  pause
)
