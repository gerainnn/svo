@echo off
REM Minimal npm shim for electron-builder's node-module collector.
REM Node is installed without npm on this machine. electron-builder calls
REM `npm config list` and `npm list ... --json`. Returning empty JSON makes the
REM npm collector yield zero modules, after which electron-builder falls back to
REM its built-in TRAVERSAL collector (reads package.json + node_modules directly).
echo {}
exit /b 0
