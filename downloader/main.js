const { app, BrowserWindow, ipcMain, shell } = require('electron');
const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

let win;

function createWindow() {
  win = new BrowserWindow({
    width: 520, height: 600, frame: false, resizable: false,
    backgroundColor: '#0b0b0e',
    webPreferences: { nodeIntegration: true, contextIsolation: false },
    icon: null,
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'index.html'));
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());

ipcMain.on('start-download', () => startDownload());

async function startDownload() {
  try {
    sendStatus('Подготовка…');

    // URL откуда качаем — можно менять без пересборки.
    // Приоритет: 1) downloader-config.json рядом с exe, 2) в %AppData%\ProstoZvonki
    let url = 'https://github.com/prosto-zvonki/prosto-zvonki/releases/latest/download/ProstoZvonki.exe';
    // Каталог, где реально лежит portable-exe (задаётся electron-builder), иначе — папка приложения
    const exeDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(app.getPath('exe'));
    const configCandidates = [
      path.join(exeDir, 'downloader-config.json'),
      path.join(os.homedir(), 'AppData', 'Roaming', 'ProstoZvonki', 'downloader-config.json'),
    ];
    for (const configPath of configCandidates) {
      try {
        if (fs.existsSync(configPath)) {
          const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
          if (cfg.url) { url = cfg.url; break; }
        }
      } catch {}
    }

    sendStatus('Скачивание приложения…');
    const dlDir = path.join(os.homedir(), 'AppData', 'Roaming', 'ProstoZvonki');
    if (!fs.existsSync(dlDir)) fs.mkdirSync(dlDir, { recursive: true });
    const dest = path.join(dlDir, 'ProstoZvonki.exe');

    // Если уже скачан и файл не битый (размер > 0) — пропускаем
    if (fs.existsSync(dest)) {
      try {
        if (fs.statSync(dest).size > 0) {
          sendProgress(100, 'Файл уже на месте');
          sendDone(dest);
          return;
        }
      } catch {}
      // Битый/пустой остаток от прошлой попытки — удаляем
      try { fs.unlinkSync(dest); } catch {}
    }

    // Качаем во временный файл, чтобы при ошибке не оставлять битый .exe
    const tmp = dest + '.part';
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}

    await downloadFile(url, tmp, (pct, detail) => {
      sendProgress(pct, detail);
      if (pct < 100) sendStatus('Скачивание… ' + Math.round(pct) + '%');
    });

    // Переименовываем .part -> .exe только после успешной загрузки
    try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch {}
    fs.renameSync(tmp, dest);

    sendStatus('Загрузка завершена!');
    sendProgress(100, 'Готово');
    sendDone(dest);
  } catch (e) {
    console.error('Download error:', e);
    sendError('Не удалось скачать', e.message || String(e));
  }
}

function downloadFile(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0, receivedBytes = 0;
    let redirects = 0;
    let settled = false;

    const cleanup = () => { try { fs.unlinkSync(dest); } catch {} };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    function doRequest(u) {
      const client = u.startsWith('https') ? https : http;
      const req = client.get(u, {
        headers: { 'User-Agent': 'ProstoZvonki-Downloader' },
      }, (res) => {
        // Редиректы (GitHub releases отдаёт 302 на хранилище)
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.destroy();
          if (redirects >= 5) { fail(new Error('Слишком много редиректов')); return; }
          redirects++;
          const newUrl = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, u).href;
          doRequest(newUrl);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume(); // освобождаем сокет
          const hint = res.statusCode === 404
            ? 'файл не найден по адресу (404). Проверьте URL загрузки.'
            : 'сервер ответил HTTP ' + res.statusCode;
          fail(new Error(hint));
          return;
        }

        totalBytes = parseInt(res.headers['content-length'] || 0, 10);

        // Поток в файл создаём только после успешного ответа 200
        const file = fs.createWriteStream(dest);
        file.on('error', (e) => fail(e));

        res.on('data', (chunk) => {
          receivedBytes += chunk.length;
          if (totalBytes > 0) {
            const pct = (receivedBytes / totalBytes * 100);
            onProgress(pct, formatBytes(receivedBytes) + ' / ' + formatBytes(totalBytes));
          } else {
            onProgress(0, formatBytes(receivedBytes));
          }
        });
        res.on('error', (e) => fail(e));
        res.pipe(file);

        file.on('finish', () => {
          file.close(() => {
            if (settled) return;
            // Проверяем, что докачали полностью
            if (totalBytes > 0 && receivedBytes < totalBytes) {
              fail(new Error('загрузка прервана (' + formatBytes(receivedBytes) + ' из ' + formatBytes(totalBytes) + ')'));
              return;
            }
            if (receivedBytes === 0) {
              fail(new Error('получен пустой файл (0 байт)'));
              return;
            }
            settled = true;
            resolve();
          });
        });
      });
      req.on('error', (e) => fail(e));
      req.setTimeout(30000, () => { req.destroy(new Error('таймаут соединения')); });
    }
    doRequest(url);
  });
}

function formatBytes(b) {
  if (b < 1024) return b + ' Б';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' КБ';
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' МБ';
  return (b / 1024 / 1024 / 1024).toFixed(2) + ' ГБ';
}

function sendProgress(pct, detail) { if (win) win.webContents.send('download-progress', { pct, detail }); }
function sendStatus(msg) { if (win) win.webContents.send('download-status', msg); }
function sendDone(p) { if (win) win.webContents.send('download-done', { path: p }); }
function sendError(msg, detail) { if (win) win.webContents.send('download-error', { msg, detail }); }

ipcMain.on('launch-app', (e, p) => {
  if (fs.existsSync(p)) { shell.openPath(p); app.quit(); }
});

ipcMain.on('open-folder', (e, p) => {
  if (fs.existsSync(p)) shell.showItemInFolder(p);
});
