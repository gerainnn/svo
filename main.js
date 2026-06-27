const { app, BrowserWindow, ipcMain, dialog, desktopCapturer, session, Notification } = require('electron');
const path = require('path');
const fs = require('fs');

let mainWindow;
let pendingDisplayCallback = null;
let cachedSources = [];

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    backgroundColor: '#f3f4f8',
    title: 'Prosto Zvonki',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  mainWindow.loadFile('index.html');

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools();
  }
}

app.whenReady().then(() => {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
    const allowed = ['media', 'audioCapture', 'videoCapture', 'notifications', 'display-capture'];
    callback(allowed.includes(permission));
  });

  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    desktopCapturer
      .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } })
      .then((sources) => {
        cachedSources = sources;
        pendingDisplayCallback = callback;
        mainWindow.webContents.send(
          'show-screen-picker',
          sources.map((s) => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() }))
        );
      });
  });

  createWindow();
});

ipcMain.handle('select-screen-source', (event, sourceId) => {
  if (pendingDisplayCallback) {
    const source = cachedSources.find((s) => s.id === sourceId);
    if (source) {
      pendingDisplayCallback({ video: source, audio: 'loopback' });
    } else {
      pendingDisplayCallback({});
    }
    pendingDisplayCallback = null;
  }
  return true;
});

ipcMain.handle('cancel-screen-source', () => {
  if (pendingDisplayCallback) {
    pendingDisplayCallback({});
    pendingDisplayCallback = null;
  }
  return true;
});

ipcMain.handle('save-file', async (event, { filename, arrayBuffer }) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: filename,
    title: 'Сохранить файл',
  });
  if (!result.canceled && result.filePath) {
    fs.writeFileSync(result.filePath, Buffer.from(arrayBuffer));
    return { success: true, path: result.filePath };
  }
  return { success: false };
});

// ===== Стриминг больших файлов через временные файлы =====
const os = require('os');
const tmpDir = path.join(os.tmpdir(), 'prosto-zvonki-files');
try { fs.mkdirSync(tmpDir, { recursive: true }); } catch {}
const tmpStreams = {}; // id -> { ws, path, name, mime, size, folder, relPath }

ipcMain.handle('file-tmp-start', (event, { id, name, mime, size, folder, relPath }) => {
  try {
    if (tmpStreams[id]) { try { tmpStreams[id].ws.close(); } catch {} }
    const safe = String(name).replace(/[\\/:*?"<>|]/g, '_');
    const tmpPath = path.join(tmpDir, id + '_' + safe);
    const ws = fs.createWriteStream(tmpPath);
    tmpStreams[id] = { ws, path: tmpPath, name, mime: mime || 'application/octet-stream', size, folder: !!folder, relPath: relPath || name };
    return { success: true };
  } catch (e) { console.error('file-tmp-start error', e); return { success: false, error: String(e) }; }
});

ipcMain.handle('file-tmp-append', (event, { id, buffer }) => {
  const s = tmpStreams[id];
  if (!s) return { success: false, error: 'no session' };
  return new Promise(resolve => {
    try {
      if (buffer && buffer.length) s.ws.write(Buffer.from(buffer), () => resolve({ success: true }));
      else resolve({ success: true });
    } catch (e) { console.error('file-tmp-append error', e); resolve({ success: false, error: String(e) }); }
  });
});

ipcMain.handle('file-tmp-finish', (event, { id }) => {
  return new Promise(resolve => {
    const s = tmpStreams[id];
    if (!s) return resolve({ success: false, error: 'no session' });
    s.ws.end(() => {
      const data = { success: true, path: s.path, name: s.name, mime: s.mime, size: s.size, folder: s.folder, relPath: s.relPath };
      delete tmpStreams[id];
      resolve(data);
    });
  });
});

ipcMain.handle('file-tmp-cancel', (event, { id }) => {
  const s = tmpStreams[id];
  if (s) { try { s.ws.destroy(); } catch {} try { fs.unlinkSync(s.path); } catch {} delete tmpStreams[id]; }
  return { success: true };
});

ipcMain.handle('file-save-finished', async (event, { srcPath, name, folder, relPath }) => {
  try {
    const dirName = folder ? 'Выберите папку для сохранения' : 'Сохранить файл';
    if (folder) {
      const r = await dialog.showOpenDialog(mainWindow, { title: dirName, properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths[0]) return { success: false, canceled: true };
      const destBase = r.filePaths[0];
      const rel = String(relPath || name).replace(/[\\/:*?"<>|]/g, '_');
      const dest = path.join(destBase, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(srcPath, dest);
      try { fs.unlinkSync(srcPath); } catch {}
      return { success: true, path: dest };
    } else {
      const r = await dialog.showSaveDialog(mainWindow, { defaultPath: name, title: dirName });
      if (r.canceled || !r.filePath) return { success: false, canceled: true };
      fs.copyFileSync(srcPath, r.filePath);
      try { fs.unlinkSync(srcPath); } catch {}
      return { success: true, path: r.filePath };
    }
  } catch (e) { console.error('file-save-finished error', e); return { success: false, error: String(e) }; }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

ipcMain.handle('show-notification', (event, { title, body }) => {
  if (Notification.isSupported()) {
    const notification = new Notification({ title, body, silent: false });
    notification.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      }
    });
    notification.show();
  }
  return true;
});

ipcMain.handle('flash-frame', (event, flag) => {
  if (mainWindow) {
    if (flag && !mainWindow.isFocused()) {
      mainWindow.flashFrame(true);
    } else {
      mainWindow.flashFrame(false);
    }
  }
  return true;
});
