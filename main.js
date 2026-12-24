const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron');
const crypto = require('crypto');
const path = require('path');
const paths = require('./paths');
const { TOKEN_HEADER } = require('./security');

// Exports go to the user's Videos folder. Uploads and temp files stay in app data.
// This must run before the server is loaded.
function getVideosDir() {
    try {
        return app.getPath('videos');
    } catch (err) {
        return path.join(app.getPath('home'), 'Videos');
    }
}
paths.configure({
    exportDir: path.join(getVideosDir(), 'VideoForge'),
    workDir: path.join(app.getPath('userData'), 'work')
});

const serverModule = require('./server');

// Set Windows App User Model ID so Task Manager / Taskbar shows "VideoForge"
app.setAppUserModelId('com.videoforge.app');

const port = process.env.PORT || 3000;
const appUrl = `http://localhost:${port}`;
const token = crypto.randomBytes(32).toString('hex');

let mainWindow = null;
let quitting = false;    // asking the user, or stopping jobs
let readyToQuit = false; // everything is stopped

async function startApp() {
    try {
        await serverModule.start(port, { token });
    } catch (err) {
        const reason = err.code === 'EADDRINUSE' ? `Port ${port} is used by another program.` : err.message;
        dialog.showErrorBox('VideoForge could not start', reason);
        readyToQuit = true;
        return app.quit();
    }

    // The server refuses requests without this token
    session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [`${appUrl}/*`] }, (details, callback) => {
        callback({ requestHeaders: { ...details.requestHeaders, [TOKEN_HEADER]: token } });
    });

    ipcMain.handle('choose-folder', async (event, startPath) => {
        const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            title: 'Select export folder',
            defaultPath: typeof startPath === 'string' ? startPath : undefined,
            properties: ['openDirectory', 'createDirectory']
        });
        return canceled ? null : filePaths[0];
    });

    createWindow();
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1280,
        height: 850,
        minWidth: 900,
        minHeight: 650,
        title: 'VideoForge — Video Converter & Upscaler',
        icon: path.join(__dirname, 'build', 'icon.ico'),
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    });

    // Remove the extra native Electron top navbar (VideoForge has its own HTML UI navbar)
    mainWindow.setMenu(null);

    // Load web interface from embedded Express server
    mainWindow.loadURL(appUrl);

    // Open external links in system browser, and never leave the app page
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (url.startsWith('http://') || url.startsWith('https://')) shell.openExternal(url);
        return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (new URL(url).origin !== appUrl) event.preventDefault();
    });

    // Closing the window quits the app, except on macOS
    mainWindow.on('close', (event) => {
        if (readyToQuit || process.platform === 'darwin') return;
        event.preventDefault();
        quitApp();
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

/** Ask first if jobs are running, then stop them and remove their partial files. */
async function quitApp() {
    if (quitting) return;
    quitting = true;

    const count = serverModule.activeJobs().length;
    if (count > 0) {
        const options = {
            type: 'warning',
            buttons: ['Quit and cancel', 'Keep working'],
            defaultId: 1,
            cancelId: 1,
            title: 'VideoForge',
            message: count === 1 ? 'An export is still running.' : `${count} exports are still running or queued.`,
            detail: 'If you quit now, they are cancelled and their unfinished files are deleted.'
        };
        const { response } = await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options));
        if (response !== 0) {
            quitting = false;
            return;
        }
    }

    // Do not hang forever if a process refuses to stop
    await Promise.race([serverModule.shutdown(), new Promise(resolve => setTimeout(resolve, 10000))]);
    readyToQuit = true;
    app.quit();
}

if (!app.requestSingleInstanceLock()) {
    readyToQuit = true;
    app.quit();
} else {
    app.on('second-instance', () => {
        if (!mainWindow) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    });

    app.on('ready', startApp);

    app.on('before-quit', (event) => {
        if (readyToQuit) return;
        event.preventDefault();
        quitApp();
    });

    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') app.quit();
    });

    app.on('activate', () => {
        if (mainWindow === null && app.isReady()) createWindow();
    });
}
