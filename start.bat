@echo off
chcp 65001 >nul 2>&1
cd /d "%~dp0"
set ELECTRON_RUN_AS_NODE=
if not exist "node_modules\electron\dist\electron.exe" (
    echo Установка зависимостей...
    call npm install
    echo Загрузка Electron...
    node node_modules\electron\install.js
)
echo Запуск Prosto Zvonki...
set ELECTRON_RUN_AS_NODE=
call npx electron .
pause
