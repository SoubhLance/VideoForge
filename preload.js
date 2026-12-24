const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('videoforge', {
    /** Opens the system folder dialog. Resolves to a path, or null if closed. */
    chooseFolder: (startPath) => ipcRenderer.invoke('choose-folder', startPath),
});
