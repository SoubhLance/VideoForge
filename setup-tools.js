/**
 * setup-tools.js - Downloads Real-ESRGAN with its models, and FFmpeg on Windows, into ./tools
 *
 * Usage: node setup-tools.js
 *
 * Safe to run again: it only gets what is missing. FFmpeg is replaced if it is
 * another version, so every build has the version that was tested.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { EXE_NAME, DOWNLOADS, FFMPEG, isFilled, missingModels } = require('./ai-tools');

const TOOLS_DIR = path.join(__dirname, 'tools');

function missingFiles(toolsDir) {
    const exe = isFilled(path.join(toolsDir, EXE_NAME)) ? [] : [EXE_NAME];
    return [...exe, ...missingModels(toolsDir)];
}

const missingFFmpeg = (toolsDir) => Object.keys(FFMPEG.files).filter(name => !isFilled(path.join(toolsDir, name)));

/** Like "9.0.2-essentials_build-www.gyan.dev", or an empty text. */
function ffmpegVersion(toolsDir) {
    try {
        return execFileSync(path.join(toolsDir, 'ffmpeg.exe'), ['-version'], { encoding: 'utf8' }).match(/^ffmpeg version (\S+)/)[1];
    } catch (e) {
        return '';
    }
}

async function download({ url, size, sha256 }, file) {
    console.log(`Downloading ${Math.round(size / 1e6)} MB from ${url}`);
    const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60 * 1000) });
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(file));
    const actual = fs.statSync(file).size;
    if (actual !== size) throw new Error(`Download is damaged: ${actual} bytes instead of ${size}`);
    if (!sha256) return;
    const hash = crypto.createHash('sha256');
    await pipeline(fs.createReadStream(file), hash);
    if (hash.digest('hex') !== sha256) throw new Error('Download is damaged or was changed: wrong SHA-256');
}

function extract(zip, dir) {
    if (process.platform === 'linux') return execFileSync('unzip', ['-q', zip, '-d', dir]);
    // Windows and macOS include a tar that reads zip files
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    execFileSync(tar, ['-xf', zip, '-C', dir]);
}

/** Download and unpack a zip, call use(folder), and remove both again. */
async function withDownload(source, use) {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'videoforge-setup-'));
    try {
        const zip = path.join(work, 'download.zip');
        const files = path.join(work, 'files');
        fs.mkdirSync(files);
        await download(source, zip);
        extract(zip, files);
        use(files);
    } finally {
        fs.rmSync(work, { recursive: true, force: true });
    }
}

/** Real-ESRGAN. Returns true if files were installed, false if nothing was missing. */
async function install(toolsDir, source) {
    if (missingFiles(toolsDir).length === 0) return false;

    await withDownload(source, (files) => {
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
    });

    const missing = missingFiles(toolsDir);
    if (missing.length > 0) throw new Error(`Install failed. Missing: ${missing.join(', ')}`);
    return true;
}

/** FFmpeg and FFprobe with their license. Returns true if files were installed. */
async function installFFmpeg(toolsDir, source = FFMPEG) {
    if (missingFFmpeg(toolsDir).length === 0 && ffmpegVersion(toolsDir).startsWith(FFMPEG.version)) return false;

    await withDownload(source, (files) => {
        fs.mkdirSync(toolsDir, { recursive: true });
        const [folder] = fs.readdirSync(files);
        const from = ([, file]) => path.join(files, folder, file);
        const wanted = Object.entries(FFMPEG.files);
        const missing = wanted.filter(file => !isFilled(from(file)));
        if (missing.length > 0) throw new Error(`The download is incomplete. Missing: ${missing.map(([name]) => name).join(', ')}`);
        for (const file of wanted) fs.copyFileSync(from(file), path.join(toolsDir, file[0]));
    });
    return true;
}

async function main() {
    const source = DOWNLOADS[process.platform];
    if (!source) throw new Error(`Real-ESRGAN is not available for ${process.platform}`);
    const say = (name, installed) => console.log(`${name}: ${installed ? 'installed' : 'already there'}`);

    console.log(`Checking the tools in ${TOOLS_DIR}`);
    say('Real-ESRGAN', await install(TOOLS_DIR, source));
    if (process.platform === 'win32') say(`FFmpeg ${FFMPEG.version}`, await installFFmpeg(TOOLS_DIR));
    else console.log('FFmpeg: install version 8 or newer yourself, for example with your package manager');
}

if (require.main === module) {
    main().catch(err => {
        console.error(`Setup failed: ${err.message}`);
        process.exit(1);
    });
}

module.exports = { install, installFFmpeg, missingFiles, missingFFmpeg };
