const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  saveFile: (filename, arrayBuffer) =>
    ipcRenderer.invoke('save-file', { filename, arrayBuffer }),
  fileTmpStart: (id, name, mime, size, folder, relPath) =>
    ipcRenderer.invoke('file-tmp-start', { id, name, mime, size, folder, relPath }),
  fileTmpAppend: (id, buffer) =>
    ipcRenderer.invoke('file-tmp-append', { id, buffer }),
  fileTmpFinish: (id) =>
    ipcRenderer.invoke('file-tmp-finish', { id }),
  fileTmpCancel: (id) =>
    ipcRenderer.invoke('file-tmp-cancel', { id }),
  fileSaveFinished: (srcPath, name, folder, relPath) =>
    ipcRenderer.invoke('file-save-finished', { srcPath, name, folder, relPath }),
  onShowScreenPicker: (callback) => {
    ipcRenderer.on('show-screen-picker', (event, sources) => callback(sources));
  },
  selectScreenSource: (sourceId) => ipcRenderer.invoke('select-screen-source', sourceId),
  cancelScreenSource: () => ipcRenderer.invoke('cancel-screen-source'),
  showNotification: (title, body) => ipcRenderer.invoke('show-notification', { title, body }),
  flashFrame: (flag) => ipcRenderer.invoke('flash-frame', flag),
});
