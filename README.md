# Prosto Zvonki

Минималистичное P2P-приложение для звонков, чата и передачи файлов на Electron.

## Состав репозитория

- `main.js`, `preload.js`, `index.html` — основное приложение Electron
- `css/`, `js/`, `vendor/` — ресурсы интерфейса и библиотеки (PeerJS)
- `downloader/` — отдельный загрузчик (скачивает и запускает приложение)
- `downloader-builder.json` — конфиг сборки загрузчика
- `package.json` — зависимости и скрипты сборки

> `node_modules/`, `dist/` и `dist-downloader/` намеренно исключены из репозитория
> (см. `.gitignore`). Собранные `.exe` выкладываются в **GitHub Releases**.

## Сборка

```bash
npm install
npm run build              # основное приложение -> dist/ProstoZvonki.exe
npm run build:downloader   # загрузчик -> dist-downloader/ProstoZvonkiDownloader.exe
```

## Загрузчик

`ProstoZvonkiDownloader.exe` скачивает `ProstoZvonki.exe` по прямой ссылке.
Адрес берётся из `downloader-config.json` рядом с exe, например:

```json
{ "url": "https://github.com/gerainnn/svo/releases/latest/download/ProstoZvonki.exe" }
```

Задать адрес можно помощником `set-url.bat` рядом с загрузчиком.
