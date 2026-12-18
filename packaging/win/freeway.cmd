@echo off
rem `freeway` for the Windows install: `freeway gui` opens the window, anything
rem else runs the CLI (up, status, providers, add-key, remove-key, stop) with
rem the bundled Electron acting as Node.
setlocal
if /i "%~1"=="gui" (
  start "" "%~dp0..\..\Freeway.exe"
  exit /b 0
)
set ELECTRON_RUN_AS_NODE=1
"%~dp0..\..\Freeway.exe" "%~dp0..\app.asar\src\cli.js" %*
exit /b %ERRORLEVEL%
