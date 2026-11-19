@echo off
rem Profile node_modules tool: restore what pnpm pruned / snapshot / check.
rem ASCII only; see restore-profile-nm.ps1 for the full explanation.
rem
rem   restore-profile-nm.cmd             restore node_modules\.ignored back
rem   restore-profile-nm.cmd -DryRun     list what would move
rem   restore-profile-nm.cmd -Snapshot   record the current node_modules listing
rem   restore-profile-nm.cmd -Check      compare now against the latest snapshot
rem
rem Uses -ExecutionPolicy Bypass for this one process only, because this host
rem blocks .ps1 scripts by execution policy.
setlocal
powershell.exe -NoProfile -NoLogo -ExecutionPolicy Bypass -File "%~dp0restore-profile-nm.ps1" %*
set RC=%ERRORLEVEL%
if "%RC%"=="0" echo done.
if not "%RC%"=="0" echo exit code %RC%
exit /b %RC%
