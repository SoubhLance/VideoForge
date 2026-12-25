const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('videoforge', {
    /** The splash played to the end or was skipped. */
    splashDone: () => ipcRenderer.send('splash-done'),

    /** Opens the system folder dialog. Resolves to a path, or null if closed. */
    chooseFolder: (startPath) => ipcRenderer.invoke('choose-folder', startPath),

    /** Use a file where it is, without a copy. Null if the file is not on disk. */
    importFile: (file) => {
        const filePath = webUtils.getPathForFile(file);
        return filePath ? ipcRenderer.invoke('import-file', filePath) : null;
    },

    /** A finished export, by its id. */
    openExport: (id) => ipcRenderer.invoke('open-export', id),
    showExport: (id) => ipcRenderer.invoke('show-export', id),

    /** An export finished or failed. Shows a notification if the window is not in focus. */
    exportEnded: (id) => ipcRenderer.invoke('export-ended', id),

    /** Recent files, by a key. The page never gets to name a path. */
    listRecent: () => ipcRenderer.invoke('list-recent'),
    openRecent: (key) => ipcRenderer.invoke('open-recent', key),
    clearRecent: () => ipcRenderer.invoke('clear-recent'),

    /** ask(count) shows the question about running exports and resolves to true to quit. */
    onQuitQuestion: (ask) => ipcRenderer.on('quit-question', async (event, count) => {
        ipcRenderer.send('quit-shown');
        ipcRenderer.send('quit-answer', await ask(count));
    }),

    /** The history. Kept in a file, because localStorage depends on the port. */
    loadLibrary: () => ipcRenderer.invoke('load-library'),
    saveLibrary: (library) => ipcRenderer.invoke('save-library', library),
});
