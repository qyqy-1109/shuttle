@echo off
setlocal
cd /d "%~dp0"
title Shuttle Console - http://127.0.0.1:7317

set "NODE_EXE="
for %%I in (node.exe) do set "NODE_EXE=%%~$PATH:I"
if not defined NODE_EXE if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if not defined NODE_EXE if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "NODE_EXE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not defined NODE_EXE if exist "%USERPROFILE%\.nvm\current\node.exe" set "NODE_EXE=%USERPROFILE%\.nvm\current\node.exe"
if not defined NODE_EXE for /d %%D in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do if exist "%%~fD\node.exe" set "NODE_EXE=%%~fD\node.exe"

if not defined NODE_EXE (
  echo.
  echo [ERROR] Node.js 20+ is required to run Shuttle.
  echo Please download and install Node.js LTS from: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

"%NODE_EXE%" "%~dp0bin\shuttle.mjs" console %*
if errorlevel 1 (
  echo.
  echo [ERROR] Shuttle Console exited with an error.
  pause
)
