/**
 * setup-tools.js - Downloads Real-ESRGAN and its models into ./tools
 *
 * Usage: node setup-tools.js
 *
 * Safe to run again: it does nothing when everything is there, and repairs
 * an older install that has the program but no models.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { EXE_NAME, DOWNLOADS, isFilled, missingModels } = require('./ai-tools');

const TOOLS_DIR = path.join(__dirname, 'tools');

function missingFiles(toolsDir) {
    const exe = isFilled(path.join(toolsDir, EXE_NAME)) ? [] : [EXE_NAME];
    return [...exe, ...missingModels(toolsDir)];
}

async function download({ url, size }, file) {
    const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
    const actual = fs.statSync(file).size;
    if (actual !== size) throw new Error(`Download is damaged: ${actual} bytes instead of ${size}`);
}

function extract(zip, dir) {
    if (process.platform === 'linux') return execFileSync('unzip', ['-q', zip, '-d', dir]);
    // Windows and macOS include a tar that reads zip files
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    execFileSync(tar, ['-xf', zip, '-C', dir]);
}

/** Returns true if files were installed, false if nothing was missing. */
async function install(toolsDir, source) {
    if (missingFiles(toolsDir).length === 0) return false;

    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'videoforge-setup-'));
    try {
        const zip = path.join(work, 'realesrgan.zip');
        const files = path.join(work, 'files');
        fs.mkdirSync(files);
        await download(source, zip);
        extract(zip, files);

        const missing = missingFiles(files);
        if (missing.length > 0) throw new Error(`The download is incomplete. Missing: ${missing.join(', ')}`);

        // Only what the app needs, not the sample images and video
        fs.mkdirSync(toolsDir, { recursive: true });
        for (const name of fs.readdirSync(files)) {
            if (name === EXE_NAME || name === 'models' || name.endsWith('.dll')) {
                fs.cpSync(path.join(files, name), path.join(toolsDir, name), { recursive: true });
            }
        }
        fs.chmodSync(path.join(toolsDir, EXE_NAME), 0o755);
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }

    const missing = missingFiles(toolsDir);
    if (missing.length > 0) throw new Error(`Install failed. Missing: ${missing.join(', ')}`);
    return true;
}

async function main() {
    const source = DOWNLOADS[process.platform];
    if (!source) throw new Error(`Real-ESRGAN is not available for ${process.platform}`);

    console.log(`Checking Real-ESRGAN in ${TOOLS_DIR}`);
    const missing = missingFiles(TOOLS_DIR);
    if (missing.length > 0) {
        console.log(`Missing: ${missing.join(', ')}`);
        console.log(`Downloading ${Math.round(source.size / 1e6)} MB from ${source.url}`);
    }
    const installed = await install(TOOLS_DIR, source);
    console.log(installed ? 'Installed the program and its models.' : 'Already installed, nothing to do.');
}

if (require.main === module) {
    main().catch(err => {
        console.error(`Setup failed: ${err.message}`);
        process.exit(1);
    });
}

module.exports = { install, missingFiles };
