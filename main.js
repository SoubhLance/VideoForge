const { app, BrowserWindow, dialog, ipcMain, nativeTheme, Notification, session, shell, screen } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const paths = require('./paths');
const { TOKEN_HEADER } = require('./security');
const { createRecent } = require('./recent');
const processes = require('./processes');
const { createProjects } = require('./project-session');
const { releaseName } = require('./package.json');

// Who we are, before anything uses it. The ID must be the appId in package.json, because
// Windows matches the window, the shortcuts and the notifications by it.
const APP_ID = 'com.videoforge.app';
app.setName('VideoForge');
app.setAppUserModelId(APP_ID);

// On the first notification Electron writes a Start menu shortcut to the running program.
// That is right for the installed app. A development run would add "Electron", and the
// portable app a shortcut to a temporary folder, so those two show no notifications.
const canNotify = process.platform !== 'win32' || (app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR);
// Without a fixed value, Electron writes the shortcut again on every start
if (process.platform === 'win32') app.setToastActivatorCLSID('{B8C9B0B1-6B7E-4F0C-9C57-2D1E5A7F4E26}');

const ICON = path.join(__dirname, 'build', 'icon.ico');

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

// Another program may own the same port on ::1, so always reach our own server
app.commandLine.appendSwitch('host-resolver-rules', 'MAP localhost 127.0.0.1');

const token = crypto.randomBytes(32).toString('hex');
const libraryFile = path.join(app.getPath('userData'), 'library.json');
const recent = createRecent(path.join(app.getPath('userData'), 'recent.json'));

let serverModule = null;
const PROJECT_TYPE = [{ name: 'VideoForge project', extensions: ['vforge'] }];
const VIDEO_TYPES = () => [{ name: 'Videos, images and sound', extensions: serverModule.ALLOWED_EXTS.map(ext => ext.slice(1)) }];
const chooseFile = async (title, filters, defaultPath) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { title, filters, defaultPath, properties: ['openFile'] });
    return canceled ? null : filePaths[0];
};
const projects = createProjects({
    // Not in work, because that folder is cleaned
    dir: path.join(app.getPath('userData'), 'autosave'),
    server: () => serverModule,
    recent,
    dialogs: {
        open: () => chooseFile('Open project', PROJECT_TYPE),
        locate: name => chooseFile(`Locate ${name}`, VIDEO_TYPES()),
        save: async (defaultPath) => {
            const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, { title: 'Save project', defaultPath, filters: PROJECT_TYPE });
            return canceled ? null : filePath;
        },
    },
    askNetwork: async (place) => {
        const { response } = await dialog.showMessageBox(mainWindow, {
            type: 'question', buttons: ['Connect', 'Do not connect'], defaultId: 1, cancelId: 1, title: 'VideoForge',
            message: `This project uses a video on another computer: ${place}`,
            detail: 'Windows may send your user name to that computer. Connect only if you know it.',
        });
        return response === 0;
    },
    onProblem: text => mainWindow?.webContents.send('autosave-problem', text),
});
let appUrl = null;       // set when the server is ready
let splashDone = false;  // the splash played to the end or was skipped
let splashWindow = null;
let mainWindow = null;
let appPainted = false;  // the app can be shown without a flash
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
    nativeTheme.themeSource = 'dark'; // title bar and system dialogs
    await showSplash(); // everything else starts behind it

    try {
        const server = await startServer();
        const url = `http://localhost:${server.address().port}`;
        // The server refuses requests without this token
        session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [`${url}/*`] }, (details, callback) => {
            callback({ requestHeaders: { ...details.requestHeaders, [TOKEN_HEADER]: token } });
        });
        appUrl = url;
        createWindow(); // stays hidden until the splash is done
        for (const change of ['display-removed', 'display-metrics-changed']) screen.on(change, () => setTimeout(keepOnScreen, 500)); // Windows moves it first
    } catch (err) {
        console.error(err);
        dialog.showErrorBox('VideoForge could not start', err.message);
        readyToQuit = true;
        app.quit();
    }
}

/** Resolves when the splash is on screen. */
function showSplash() {
    splashWindow = new BrowserWindow({
        width: 960,
        height: 600,
        useContentSize: true,
        center: true,
        frame: false,
        transparent: true, // for the round corners
        resizable: false,
        maximizable: false,
        fullscreenable: false,
        show: false,
        title: 'VideoForge',
        icon: ICON,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true
        }
    });
    nameWindow(splashWindow);
    splashWindow.on('close', (event) => {
        if (readyToQuit) return;
        event.preventDefault();
        quitApp();
    });
    splashWindow.on('closed', () => { splashWindow = null; });
    setTimeout(endSplash, 10000); // in case the splash page does not work

    return new Promise((resolve) => {
        splashWindow.once('ready-to-show', () => {
            splashWindow.show();
            resolve();
        });
        splashWindow.loadFile(path.join(__dirname, 'public', 'splash', 'splash.html'), { query: { version: `${app.getVersion()} ${releaseName}` } })
            .catch((err) => {
                console.error(err);
                resolve();
            });
    });
}

function endSplash() {
    if (splashDone) return;
    splashDone = true;
    showApp();
}

/** Swap the splash for the app, once the splash is done and the app is painted. */
function showApp() {
    if (!splashDone || !appPainted) return;
    mainWindow.maximize(); // shows it too, above the taskbar
    mainWindow.focus();
    splashWindow?.destroy();
}

function registerIpc() {
    ipcMain.on('splash-done', endSplash);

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

    const importFile = (filePath) => {
        try {
            const imported = serverModule.importFile(filePath);
            recent.add(filePath, imported.size);
            return imported;
        } catch (err) {
            return { error: err.message };
        }
    };
    handle('import-file', importFile);
    handle('list-recent', () => recent.list());
    handle('open-recent', (key) => importFile(recent.pathOf(key)));
    handle('open-recent-project', (key) => projects.read(recent.pathOf(key)));
    handle('clear-recent', () => recent.clear());

    // Projects. The page gets a ticket for a file that was read, and no paths, see project-session.js
    handle('choose-project', projects.openDialog);
    handle('read-project', projects.read);
    handle('load-project', projects.load);
    handle('save-project', projects.save);
    handle('close-project', projects.close);
    handle('locate-video', projects.locate);
    handle('project-changed', projects.update);
    handle('autosave-now', projects.flush);
    // The page started. If it did before, its unsaved work is now like the work of a crash.
    handle('what-is-left', async () => {
        projects.leave();
        return { ...projects.listRecovery(), parts: await serverModule.unfinished.list() };
    });
    handle('recover', projects.recover);
    handle('discard-recovery', projects.discardRecovery);
    handle('remove-parts', (ids) => serverModule.unfinished.remove(ids));
    handle('keep-parts', (ids) => serverModule.unfinished.keep(ids));

    // The page names an export by its id, never by a path
    const exportPath = (id) => {
        const job = serverModule.jobs.get(id);
        return job?.status === 'done' ? job.outputPath : null;
    };
    handle('open-export', async (id) => {
        const file = exportPath(id);
        return file ? shell.openPath(file) : 'The export was not found.';
    });
    handle('show-export', (id) => {
        const file = exportPath(id);
        if (file) shell.showItemInFolder(file);
        return Boolean(file);
    });

    handle('export-ended', notifyEnd);

    handle('load-library', () => {
        try {
            return JSON.parse(fs.readFileSync(libraryFile, 'utf8'));
        } catch (err) {
            return null; // first start, or a damaged file
        }
    });
    handle('save-library', (library) => fs.writeFileSync(libraryFile, JSON.stringify(library)));
}

const notices = []; // a notification that is not kept here loses its click

/** Tell Windows that an export ended, if the user is in another program. */
function notifyEnd(id) {
    if (!canNotify) return;
    const job = serverModule.jobs.get(id);
    if (!['done', 'error'].includes(job?.status) || mainWindow?.isFocused() || !Notification.isSupported()) return;
    const done = job.status === 'done';
    const notice = new Notification({
        title: done ? 'Export finished' : 'Export failed',
        body: done ? job.outputFileName : `${job.outputFileName}\n${job.error}`,
    });
    notice.on('click', () => focusWindow(mainWindow));
    notices.push(notice);
    notice.show();
}

/** The program of a development run is Electron. Give its taskbar button our name and logo. */
function nameWindow(window) {
    if (process.platform !== 'win32' || app.isPackaged) return;
    window.setAppDetails({
        appId: APP_ID,
        appIconPath: ICON,
        relaunchCommand: `"${process.execPath}" "${__dirname}"`,
        relaunchDisplayName: 'VideoForge'
    });
}

function focusWindow(window) {
    if (!window) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
}

/** A monitor was turned off or got smaller: bring the window back to one that is there. */
function keepOnScreen() {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || mainWindow.isMaximized()) return; // Windows keeps a maximised one there
    const { x, y, width } = mainWindow.getBounds();
    const canBeMoved = screen.getAllDisplays().some(({ workArea: area }) => x + width > area.x + 100 && x < area.x + area.width - 100 && y >= area.y - 20 && y < area.y + area.height - 40);
    if (canBeMoved) return; // its title can be reached
    const { workArea } = screen.getPrimaryDisplay();
    mainWindow.setBounds({ x: workArea.x, y: workArea.y, width: Math.min(width, workArea.width), height: Math.min(mainWindow.getBounds().height, workArea.height) });
}

/** The window that the restore button gives: in the middle of the screen, with some room around it. */
function restoredBounds() {
    const { workArea: area } = screen.getPrimaryDisplay();
    const [width, height] = [Math.min(1440, Math.max(960, Math.round(area.width * 0.85))), Math.min(940, Math.max(620, Math.round(area.height * 0.88)))];
    return { width, height, x: Math.max(area.x, area.x + Math.round((area.width - width) / 2)), y: Math.max(area.y, area.y + Math.round((area.height - height) / 2)) };
}

function createWindow() {
    appPainted = false;
    mainWindow = new BrowserWindow({
        ...restoredBounds(),
        minWidth: 960,
        minHeight: 620,
        title: 'VideoForge',
        icon: ICON,
        autoHideMenuBar: true,
        backgroundColor: '#0b0c0e',
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            nodeIntegration: false,
            contextIsolation: true,
            backgroundThrottling: false // progress and "done" stay on time while the window is hidden
        }
    });

    nameWindow(mainWindow);
    mainWindow.on('unmaximize', () => setTimeout(keepOnScreen, 100)); // its monitor may be gone by now

    // Remove the extra native Electron top navbar (VideoForge has its own HTML UI navbar)
    mainWindow.setMenu(null);

    mainWindow.once('ready-to-show', () => {
        appPainted = true;
        showApp();
    });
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

    // Windows shuts down or logs off, and gives us only a moment. The work is offered at the next start.
    mainWindow.on('query-session-end', () => projects.flush());
    mainWindow.on('session-end', () => {
        projects.flush();
        readyToQuit = true;
        processes.killAll();
    });

    // The page crashed. The new one offers the unsaved work.
    mainWindow.webContents.on('render-process-gone', (event, { reason }) => {
        if (reason === 'clean-exit' || quitting) return;
        console.error(`The page stopped: ${reason}`);
        projects.flush();
        mainWindow.reload();
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

/**
 * Ask in the app itself, about unsaved work and running exports. The page does not ask if there
 * is nothing to lose. Resolves to true or false, or to null if the page does not react.
 */
function askInPage(count) {
    if (!mainWindow?.isVisible()) return null;
    projects.flush();
    const page = mainWindow.webContents;
    return new Promise((resolve) => {
        const end = (answer) => {
            clearTimeout(timer);
            page.ipc.removeAllListeners('quit-shown');
            page.ipc.removeAllListeners('quit-answer');
            page.off('render-process-gone', gone);
            resolve(answer);
        };
        const gone = () => end(null);
        const timer = setTimeout(gone, 2000);
        page.ipc.once('quit-shown', (event, asks) => {
            clearTimeout(timer);
            if (asks) focusWindow(mainWindow);
        });
        page.ipc.once('quit-answer', (event, answer) => end(answer === true));
        page.on('render-process-gone', gone);
        page.send('quit-question', count);
    });
}

function askInSystemDialog(count) {
    const options = {
        type: 'warning',
        buttons: ['Quit and cancel', 'Keep working'],
        defaultId: 1,
        cancelId: 1,
        title: 'VideoForge',
        message: count === 1 ? 'An export is still running.' : `${count} exports are still running or waiting.`,
        detail: 'If you quit now, they are cancelled and their unfinished files are deleted.'
    };
    const choice = mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options);
    return choice.then(({ response }) => response === 0);
}

/** Ask first if jobs are running, then stop them and remove their partial files. */
async function quitApp() {
    if (quitting) return;
    quitting = true;

    const count = serverModule ? serverModule.activeJobs().length : 0;
    // If the page does not react, its unsaved work is in the autosave and is offered at the next start
    const quit = await askInPage(count) ?? (count === 0 || await askInSystemDialog(count));
    if (!quit) {
        quitting = false;
        return;
    }

    // Do not hang forever if a process refuses to stop
    if (serverModule) await Promise.race([serverModule.shutdown(), new Promise(resolve => setTimeout(resolve, 10000))]);
    processes.killAll();
    readyToQuit = true;
    app.quit();
}

if (!app.requestSingleInstanceLock()) {
    readyToQuit = true;
    app.quit();
} else {
    app.on('second-instance', () => {
        focusWindow(splashWindow || mainWindow);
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
        if (mainWindow === null && appUrl) createWindow();
    });
}
