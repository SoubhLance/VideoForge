/**
 * paths.js - Where VideoForge keeps its files.
 *
 *   exports/  finished videos. Belong to the user, never cleaned.
 *   uploads/  copies of imported files. App-owned, may be cleaned.
 *   temp/     AI frames and previews. App-owned, may be cleaned.
 *
 * main.js calls configure() before loading the server. In browser mode
 * (npm start) the defaults below keep everything in the project folder.
 */
const path = require('path');

const BASE_DIR = process.env.PORTABLE_EXECUTABLE_DIR || process.cwd();

const paths = {
    exportDir: path.join(BASE_DIR, 'outputs'),
    uploadDir: path.join(BASE_DIR, 'uploads'),
    tempDir: path.join(BASE_DIR, 'temp'),
    /** Folders that may hold FFmpeg and Real-ESRGAN, best first. */
    toolDirs() {
        return [
            process.resourcesPath && path.join(process.resourcesPath, 'tools'), // packaged app
            process.env.PORTABLE_EXECUTABLE_DIR && path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'tools'),
            path.join(__dirname, 'tools'), // project folder
        ].filter(Boolean);
    },
    /** Folders that may hold the bundled AI model. */
    modelDirs() {
        return [
            process.resourcesPath && path.join(process.resourcesPath, 'models'), // packaged app
            path.join(__dirname, 'models'), // project folder
        ].filter(Boolean);
    },
    configure({ exportDir, workDir }) {
        paths.exportDir = exportDir;
        paths.uploadDir = path.join(workDir, 'uploads');
        paths.tempDir = path.join(workDir, 'temp');
    },
};

module.exports = paths;
