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

    /** ask(count) gets the number of running exports. It returns null if nothing is lost, or a promise of true to quit. */
    onQuitQuestion: (ask) => ipcRenderer.on('quit-question', async (event, count) => {
        const answer = ask(count);
        ipcRenderer.send('quit-shown', answer !== null);
        ipcRenderer.send('quit-answer', answer === null || await answer);
    }),

    /** Project files. A file is first read, and opened later with its ticket: { ticket, name } or { error }. */
    chooseProject: () => ipcRenderer.invoke('choose-project'),
    readProject: (file) => ipcRenderer.invoke('read-project', webUtils.getPathForFile(file)),
    readRecentProject: (key) => ipcRenderer.invoke('open-recent-project', key),
    loadProject: (ticket) => ipcRenderer.invoke('load-project', ticket),
    /** { data, as, confirmed }. See save() in project-session.js for the answers. */
    saveProject: (request) => ipcRenderer.invoke('save-project', request),
    closeProject: () => ipcRenderer.invoke('close-project'),
    locateVideo: (mediaId) => ipcRenderer.invoke('locate-video', mediaId),

    /** Unsaved work, for the autosave: { name, data }, or null if there is none. */
    projectChanged: (state) => ipcRenderer.invoke('project-changed', state),
    autosaveNow: () => ipcRenderer.invoke('autosave-now'),
    onAutosaveProblem: (show) => ipcRenderer.on('autosave-problem', (event, text) => show(text)),

    /** What a crash left: { copies, damaged, parts }. */
    whatIsLeft: () => ipcRenderer.invoke('what-is-left'),
    recover: (session) => ipcRenderer.invoke('recover', session),
    discardRecovery: (session) => ipcRenderer.invoke('discard-recovery', session),
    removeParts: (ids) => ipcRenderer.invoke('remove-parts', ids),
    keepParts: (ids) => ipcRenderer.invoke('keep-parts', ids),

    /** The history. Kept in a file, because localStorage depends on the port. */
    loadLibrary: () => ipcRenderer.invoke('load-library'),
    saveLibrary: (library) => ipcRenderer.invoke('save-library', library),
});
