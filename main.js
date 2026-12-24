const { app, BrowserWindow, dialog, ipcMain, session, shell } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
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

// Set Windows App User Model ID so Task Manager / Taskbar shows "VideoForge"
app.setAppUserModelId('com.videoforge.app');

// Another program may own the same port on ::1, so always reach our own server
app.commandLine.appendSwitch('host-resolver-rules', 'MAP localhost 127.0.0.1');

const token = crypto.randomBytes(32).toString('hex');
const libraryFile = path.join(app.getPath('userData'), 'library.json');

let serverModule = null;
let appUrl = null;       // set when the server is ready
let splashDone = false;  // the startup video ended or was skipped
let mainWindow = null;
let quitting = false;    // asking the user, or stopping jobs
let readyToQuit = false; // everything is stopped

/** Start on the usual port, or on any free one if it is taken. */
async function startServer() {
    serverModule = require('./server');
    try {
        return await serverModule.start(process.env.PORT || 3000, { token });
    } catch (err) {
        if (err.code !== 'EADDRINUSE') throw err;
        return serverModule.start(0, { token });
    }
}

async function startApp() {
    registerIpc();
    createWindow(); // shows the splash while everything else starts
    await new Promise(resolve => setImmediate(resolve));

    try {
        const server = await startServer();
        const url = `http://localhost:${server.address().port}`;
        // The server refuses requests without this token
        session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [`${url}/*`] }, (details, callback) => {
            callback({ requestHeaders: { ...details.requestHeaders, [TOKEN_HEADER]: token } });
        });
        appUrl = url;
        openApp();
    } catch (err) {
        console.error(err);
        dialog.showErrorBox('VideoForge could not start', err.message);
        readyToQuit = true;
        app.quit();
    }
}

/** Leave the splash once it is done and the server is ready. */
function openApp() {
    if (appUrl && splashDone && mainWindow) mainWindow.loadURL(appUrl);
}

function registerIpc() {
    ipcMain.on('splash-done', () => {
        if (splashDone) return;
        splashDone = true;
        openApp();
    });

    // The rest is only for the app page
    const handle = (name, action) => ipcMain.handle(name, (event, value) => {
        if (!appUrl || new URL(event.senderFrame.url).origin !== appUrl) throw new Error('Access denied');
        return action(value);
    });

    handle('choose-folder', async (startPath) => {
        const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
            title: 'Select export folder',
            defaultPath: typeof startPath === 'string' ? startPath : undefined,
            properties: ['openDirectory', 'createDirectory']
        });
        return canceled ? null : filePaths[0];
    });

    handle('import-file', (filePath) => {
        try {
            return serverModule.importFile(filePath);
        } catch (err) {
            return { error: err.message };
        }
    });

    handle('load-library', () => {
        try {
            return JSON.parse(fs.readFileSync(libraryFile, 'utf8'));
        } catch (err) {
            return null; // first start, or a damaged file
        }
    });
    handle('save-library', (library) => fs.writeFileSync(libraryFile, JSON.stringify(library)));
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
        backgroundColor: '#0b0b0b',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            backgroundThrottling: false // progress and "done" stay on time while the window is hidden
        }
    });

    // Remove the extra native Electron top navbar (VideoForge has its own HTML UI navbar)
    mainWindow.setMenu(null);

    // The splash is a local file, so it does not need the server
    if (splashDone && appUrl) openApp();
    else mainWindow.loadFile(path.join(__dirname, 'public', 'splash.html'));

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

    const count = serverModule ? serverModule.activeJobs().length : 0;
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
    if (serverModule) await Promise.race([serverModule.shutdown(), new Promise(resolve => setTimeout(resolve, 10000))]);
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
