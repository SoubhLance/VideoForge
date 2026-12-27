const processes = require('./processes'); // first, see there
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { Worker } = require('worker_threads');
const { randomUUID } = require('crypto');
const ffmpeg = require('fluent-ffmpeg');
const aiUpscaler = require('./ai-upscaler');
const paths = require('./paths');
const storage = require('./storage');
const settings = require('./settings');
const control = require('./job-control');
const { createGuard, isFileList } = require('./security');
const { LABELS, findWorkingEncoders, chooseEncoders, encoderOptions } = require('./encoders');
const { TIMELINE_FRAMES, directPlayType, sendPreview, timelineFrame, editPicture, soundWave, previewSize } = require('./preview');
const previewCopy = require('./preview-copy');
const images = require('./image-copy');
const cutExport = require('./cut-export');
const cutJoin = require('./cut-join');
const cropping = require('./crop');
const effectStudy = require('./effect-study');
const layerExport = require('./layer-export');
const layerSound = require('./layer-sound');
const { prepareSound } = require('./sound-copy');
const projects = require('./public/project');
const effects = require('./public/effects');
const about = require('./about');
const textExport = require('./text-export');
const unfinished = require('./unfinished');

// Prevent server crashes from unhandled errors
process.on('uncaughtException', (err) => {
    console.error('[FATAL] Uncaught Exception:', err.message);
    console.error(err.stack);
});
process.on('unhandledRejection', (reason) => {
    console.error('[FATAL] Unhandled Rejection:', reason);
});

const app = express();
const PORT = process.env.PORT || 3000;

// Exports belong to the user. Only uploads and temp are ever cleaned.
const UPLOAD_DIR = paths.uploadDir;
const OUTPUT_DIR = paths.exportDir;
const WORK_DIRS = [UPLOAD_DIR, aiUpscaler.TEMP_DIR];
const PREVIEW_DIR = paths.previewDir; // has its own cleaning, see preview-copy.js
const APP_DIRS = [...WORK_DIRS, PREVIEW_DIR];

// Automatically detect and set bundled FFmpeg/FFprobe binaries if available
let ffmpegBinary = process.env.FFMPEG_PATH || 'ffmpeg';
let ffprobeBinary = null; // the bundled one

function configureBundledFFmpeg() {
    const ffmpegExe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const ffprobeExe = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';

    for (const dir of paths.toolDirs()) {
        if (!fs.existsSync(dir)) continue;
        const ffmpegPath = path.join(dir, ffmpegExe);
        const ffprobePath = path.join(dir, ffprobeExe);
        if (fs.existsSync(ffmpegPath)) {
            ffmpegBinary = ffmpegPath;
            ffmpeg.setFfmpegPath(ffmpegPath);
            console.log(`[FFmpeg Setup] Using bundled FFmpeg binary: "${ffmpegPath}"`);
        }
        if (fs.existsSync(ffprobePath)) {
            ffprobeBinary = ffprobePath;
            ffmpeg.setFfprobePath(ffprobePath);
            console.log(`[FFmpeg Setup] Using bundled FFprobe binary: "${ffprobePath}"`);
        }
        if (fs.existsSync(ffmpegPath)) break;
    }
}
configureBundledFFmpeg();

// Results of the startup checks, which run while the app is already open
let ffmpegFound = null; // null: not known yet
let aiStatus = { checking: true, available: false };
let encoders = null;
let encoderCheck = Promise.resolve([]); // NVENC encoders that work on this PC

// Middleware
const access = { port: null, token: null }; // set in start()
app.use(createGuard(access));
app.use(express.json({ limit: '20mb' })); // a project can have thousands of clips, and movements of the camera

// The version is only written in package.json
app.get(['/', '/index.html'], (req, res) => {
    const page = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    res.set('Cache-Control', 'no-store');
    res.type('html').send(page.replaceAll('%VERSION%', about.version).replaceAll('%RELEASE%', about.releaseName));
});
app.use(express.static(path.join(__dirname, 'public')));

// Multer config
const uploadStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
        const id = randomUUID();
        const ext = path.extname(file.originalname);
        cb(null, id + ext);
    }
});

const ALLOWED_EXTS = ['.dat', '.mp4', '.avi', '.mkv', '.mov', '.flv', '.webm', '.mpeg', '.mpg', '.3gp', '.vob', '.mp3', '.wav', '.aac', '.flac', ...images.EXTS];
const unsupported = (ext) => images.whyNot(ext) || `Unsupported format: ${ext || 'none'}. Supported: ${ALLOWED_EXTS.join(', ')}`;

const upload = multer({
    storage: uploadStorage,
    limits: { fileSize: 4 * 1024 * 1024 * 1024 }, // 4 GB
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (!ALLOWED_EXTS.includes(ext)) {
            return cb(new Error(unsupported(ext)));
        }

        // Validate basic MIME type prefix if present
        if (file.mimetype) {
            const isVideo = file.mimetype.startsWith('video/');
            const isAudio = file.mimetype.startsWith('audio/');
            const isOctet = file.mimetype === 'application/octet-stream'; // Common for .dat / raw formats
            const isPicture = file.mimetype.startsWith('image/') && images.isImage(ext);
            if (!isVideo && !isAudio && !isOctet && !isPicture) {
                return cb(new Error(`Invalid MIME type '${file.mimetype}' for file '${file.originalname}'`));
            }
        }

        cb(null, true);
    }
});

// In-memory job tracking
const jobs = new Map();

// Everything in the work folders that belongs to the given jobs
function workFilesOf(jobEntries) {
    return jobEntries.flatMap(([id, job]) => [
        job.inputPath,
        path.join(aiUpscaler.TEMP_DIR, id), // AI frames
        ...(job.cutDir ? [job.cutDir] : []), // sound of a cut
        ...(job.joined || []).map(file => file.inputPath),
    ]);
}

// Helper to recover job state from disk if server restarted
function getOrCreateJob(id) {
    if (!id) return null;
    let job = jobs.get(id);
    if (job) return job;

    try {
        if (fs.existsSync(UPLOAD_DIR)) {
            const files = fs.readdirSync(UPLOAD_DIR);
            const match = files.find(f => path.basename(f, path.extname(f)) === id);
            if (match) {
                const inputPath = path.join(UPLOAD_DIR, match);
                const ext = path.extname(match).toLowerCase();
                job = {
                    id,
                    originalName: match,
                    inputPath: inputPath,
                    inputExt: ext,
                    status: 'uploaded',
                    progress: 0,
                    stage: '',
                };
                jobs.set(id, job);
                console.log(`[JobRecovery] Restored job state from disk for ID: ${id}`);
                return job;
            }
        }
    } catch (e) {
        console.error('[JobRecovery] Failed to recover job from disk:', e.message);
    }
    return null;
}

// ─── Simple FIFO Job Queue with Concurrency Limiter ──────────────────
class JobQueue {
    constructor(concurrencyLimit = 1) {
        this.concurrencyLimit = concurrencyLimit;
        this.activeCount = 0;
        this.queue = [];
    }

    /** Resolves when the task has ended, or when the job is removed before it starts. */
    add(job, task) {
        return new Promise((resolve) => {
            this.queue.push({ job, task, resolve });
            this.next();
        });
    }

    /** Take a waiting job out of the queue. Returns false if it is not waiting. */
    remove(job) {
        const index = this.queue.findIndex(entry => entry.job === job);
        if (index === -1) return false;
        this.queue.splice(index, 1)[0].resolve();
        return true;
    }

    next() {
        if (this.activeCount >= this.concurrencyLimit || this.queue.length === 0) return;
        const { task, resolve } = this.queue.shift();
        this.activeCount++;
        task().finally(() => {
            this.activeCount--;
            resolve();
            this.next();
        });
    }
}

// Concurrency limits: AI upscaling is extremely GPU/VRAM heavy, limit to 1.
// Standard conversions are CPU-bound, limit to 2.
const aiQueue = new JobQueue(1);
const standardQueue = new JobQueue(2);
const editQueue = new JobQueue(1); // reads files for editing, next to the exports
const soundQueue = new JobQueue(1); // copies the sound for the player


// ─── Check FFmpeg availability ──────────────────────────────────────
function checkFFmpeg() {
    return new Promise((resolve) => {
        ffmpeg.getAvailableFormats((err) => {
            if (err) {
                console.error('⚠️  FFmpeg not found! Please install FFmpeg and ensure it is in your PATH.');
                console.error('   Download: https://ffmpeg.org/download.html');
                resolve(false);
            } else {
                console.log('✅ FFmpeg detected');
                resolve(true);
            }
        });
    });
}

// ─── Import ─────────────────────────────────────────────────────────
function addJob(id, originalName, inputPath) {
    const inputExt = path.extname(originalName).toLowerCase();
    jobs.set(id, { id, originalName, inputPath, inputExt, status: 'uploaded', progress: 0, stage: '' });
}

const NOT_A_VIDEO = 'This is not a video. It is a list that points to other files, so VideoForge does not open it.';

/**
 * Desktop import: read the user's file where it is. Nothing in the app writes to
 * or deletes job.inputPath, and cleanup only looks inside the work folders.
 * Called by main.js, never over HTTP, so a web request cannot name a file.
 */
function importFile(filePath) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('Invalid file path');
    const ext = path.extname(filePath).toLowerCase();
    if (!ALLOWED_EXTS.includes(ext)) throw new Error(images.whyNot(ext) || `Unsupported format: ${ext || 'none'}`);
    const stat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile()) throw new Error('File not found');
    if (!images.isImage(ext) && isFileList(filePath)) throw new Error(NOT_A_VIDEO); // for pictures see image-copy.js
    if (APP_DIRS.some(dir => storage.isInside(filePath, dir))) {
        throw new Error('This file is in a temporary folder that VideoForge cleans. Move it to another folder first.');
    }

    const id = randomUUID();
    const originalName = path.basename(filePath);
    addJob(id, originalName, filePath);
    return { id, originalName, size: stat.size, ext };
}

// Browser mode cannot see file paths, so it still sends a copy
// ─── POST /api/upload ───────────────────────────────────────────────
app.post('/api/upload', upload.single('video'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }
    if (!images.isImage(path.extname(req.file.originalname).toLowerCase()) && isFileList(req.file.path)) {
        fs.rmSync(req.file.path, { force: true }); // our own copy
        return res.status(400).json({ error: NOT_A_VIDEO });
    }
    const fileId = path.basename(req.file.filename, path.extname(req.file.filename));
    const ext = path.extname(req.file.originalname).toLowerCase();

    addJob(fileId, req.file.originalname, req.file.path);

    res.json({
        id: fileId,
        originalName: req.file.originalname,
        size: req.file.size,
        ext
    });
});

// ─── GET /api/stream/:id (The original file, for direct preview) ────
app.get('/api/stream/:id', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });
    sendMedia(res, job.inputPath, job.playType);
});

// sendFile handles seeking, invalid ranges and closed connections
function sendMedia(res, file, type) {
    const headers = type ? { 'Content-Type': type } : {};
    res.sendFile(path.resolve(file), { headers, dotfiles: 'allow' }, (err) => {
        if (err && !res.headersSent) res.status(404).json({ error: 'File not found' });
    });
}

/** Facts about the picture, or null for a file without video. Read once. */
async function sourceOf(job) {
    if (images.isImage(job.inputExt)) return job.edit?.map?.source || null;
    if (job.source === undefined) {
        const metadata = await probeFile(job.inputPath);
        const hasVideo = metadata.streams.some(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
        job.source ??= hasVideo ? aiUpscaler.describeSource(metadata) : null;
    }
    return job.source;
}

const probeFile = (file) => new Promise((resolve, reject) => {
    ffmpeg.ffprobe(file, (err, metadata) => (err ? reject(err) : resolve(metadata)));
});

// ─── GET /api/preview/:id?from=seconds (For files the player cannot open) ───
app.get('/api/preview/:id', async (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job || !fs.existsSync(job.inputPath)) return res.status(404).json({ error: 'File not found' });
    const from = Number(req.query.from || 0);
    if (!Number.isFinite(from) || from < 0) return res.status(400).json({ error: 'Invalid time' });
    try {
        const source = await sourceOf(job);
        if (!res.closed) await sendPreview(job, source, from, ffmpegBinary, res);
    } catch (err) {
        console.error('[Preview] Could not read the file:', err.message);
        res.status(500).json(err.blocked ? { error: err.message, blocked: true } : { error: 'No preview for this file' });
    }
});

// ─── GET /api/frame/:id/:index (Small pictures for the timeline) ────
app.get('/api/frame/:id/:index', async (req, res) => {
    const job = getOrCreateJob(req.params.id);
    const index = Number(req.params.index);
    if (images.isImage(job?.inputExt) && job.edit?.map) return res.redirect(`/api/edit/${job.id}/picture/0`);
    if (!job || !Number.isInteger(index) || index < 0 || index >= TIMELINE_FRAMES) return res.status(404).json({ error: 'Not found' });
    try {
        const source = await sourceOf(job);
        if (!source || res.closed) return res.status(404).json({ error: 'Not found' });
        job.frames ??= [];
        job.frames[index] ??= await timelineFrame(job, source, index, ffmpegBinary, kill => res.on('close', kill));
        if (!job.frames[index]) return res.status(404).json({ error: 'No picture here' });
        res.set('Cache-Control', 'no-store');
        res.type('jpeg').send(job.frames[index]);
    } catch (err) {
        res.status(500).json({ error: 'Could not read the file' });
    }
});

// ─── Editing ────────────────────────────────────────────────────────
// Before a file can be edited, its pictures are counted and some files get a small copy for the
// player. Playing and plain converting do not wait for that.

/** What a project saves about a file, besides its frames. See public/project.js. */
function factsOf({ map: { source }, hdr }) {
    const { width, height } = aiUpscaler.outputSize(source, 1, 'source').picture; // as people see it
    return {
        fps: source.fps, width: source.width, height: source.height, displayWidth: width, displayHeight: height, hdr,
        hasSound: source.hasAudio, ...(source.hasAudio ? { sampleRate: source.sampleRate, channels: source.channels, layout: source.layout } : { sampleRate: 0, channels: 0, layout: '' }),
    };
}

/** { state: 'none', 'waiting', 'running', 'ready', 'error' or 'cancelled', progress, ... } */
function describeEdit({ edit }) {
    if (!edit) return { state: 'none' };
    const { state, progress, error, map } = edit;
    if (state !== 'ready') return { state, progress, error };
    const { frames, numbering, damaged, source, direct } = map;
    return {
        state, frames, numbering, damaged, direct, ...factsOf(edit),
        duration: projects.toMicroseconds(frames, source.fps),
    };
}

function startEdit(job, forceCopy) {
    const task = { inputPath: job.inputPath, inputExt: job.inputExt }; // cancelled on its own, not with an export
    const edit = { state: 'waiting', progress: 0, error: null, map: null, task };
    job.edit = edit;
    edit.finished = editQueue.add(task, async () => {
        const watch = control.watchStall(task, { what: 'preview copy' });
        try {
            control.throwIfCancelled(task);
            edit.state = 'running';
            edit.map = await control.finish(task, (images.isImage(job.inputExt) ? images : previewCopy).prepare(task, {
                ffmpegPath: ffmpegBinary, dir: PREVIEW_DIR, keepKeys: editKeysInUse(), forceCopy, watch,
                onProgress: (progress) => { edit.progress = progress; },
            }));
            edit.hdr = !edit.map.source.isImage && (await aiUpscaler.probeSource(job.inputPath)).hdr;
            edit.state = 'ready';
        } catch (err) {
            edit.state = task.cancelRequested ? 'cancelled' : 'error';
            edit.error = task.cancelRequested ? null : plainReason((task.stalled || err).message, job, '');
            if (edit.error) console.error('[Edit]', (task.stalled || err).message);
        } finally {
            watch.end();
        }
    });
}

/** All of the sound as plain samples, for the player. Started when a layer needs it. */
function startSound(job) {
    const task = { inputPath: job.inputPath, inputExt: job.inputExt };
    const sound = { state: 'waiting', error: null, map: null, task };
    job.sound = sound;
    sound.finished = soundQueue.add(task, async () => {
        const watch = control.watchStall(task, { what: 'preview copy' });
        try {
            control.throwIfCancelled(task);
            sound.state = 'running';
            Object.assign(sound, await control.finish(task, prepareSound(task, job.edit?.map || null, { ffmpegPath: ffmpegBinary, dir: PREVIEW_DIR, keepKeys: editKeysInUse(), watch })), { state: 'ready' });
        } catch (err) {
            sound.state = 'error';
            sound.error = plainReason((task.stalled || err).message, job, '');
            if (!task.cancelRequested) console.error('[Sound]', (task.stalled || err).message);
        } finally {
            watch.end();
        }
    });
}

/** { state, error, frames, ... }. frames: thousandths of a second. */
app.post('/api/edit/:id/sound', (req, res) => {
    if (shuttingDown) return res.status(503).json({ error: 'VideoForge is closing' });
    const job = getOrCreateJob(req.params.id);
    if (!job || !fs.existsSync(job.inputPath)) return res.status(404).json({ error: 'File not found' });
    const state = job.sound?.state;
    if (!['waiting', 'running'].includes(state) && !(state === 'ready' && fs.existsSync(job.sound.file)) && !(state === 'error' && !req.body?.again)) startSound(job);
    const { sound } = job;
    res.json({ state: sound.state, error: sound.error, frames: sound.frames, ...(sound.map ? soundFacts(sound.map) : {}) });
});

app.get('/api/edit/:id/sound', (req, res) => {
    const file = getOrCreateJob(req.params.id)?.sound?.file;
    if (!file) return res.status(404).json({ error: 'File not found' });
    res.set('Cache-Control', 'no-store');
    sendMedia(res, file, 'application/octet-stream');
});

const editKeysInUse = (jobList = jobs.values()) => [...jobList].flatMap(job => [job.edit?.map?.key, job.sound?.key, ...(job.joined || []).map(({ key }) => key)]).filter(Boolean);

function cancelEdit(job) {
    const { edit } = job;
    if (!edit || !['waiting', 'running'].includes(edit.state)) return edit?.finished;
    if (editQueue.remove(edit.task)) edit.state = 'cancelled';
    else control.cancel(edit.task);
    return edit.finished;
}

app.post('/api/edit/:id', (req, res) => {
    if (shuttingDown) return res.status(503).json({ error: 'VideoForge is closing' });
    const job = getOrCreateJob(req.params.id);
    if (!job || !fs.existsSync(job.inputPath)) return res.status(404).json({ error: 'File not found' });
    const forceCopy = Boolean(req.body?.forceCopy); // the player could not show the original
    const state = job.edit?.state;
    const hasFile = state === 'ready' && (job.edit.map.direct || fs.existsSync(editFile(job)));
    if (!['waiting', 'running'].includes(state) && (!hasFile || (forceCopy && job.edit.map.direct))) startEdit(job, forceCopy);
    res.json(describeEdit(job));
});

app.get('/api/edit/:id', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });
    res.json(describeEdit(job));
});

app.post('/api/edit/:id/cancel', async (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });
    await cancelEdit(job);
    res.json(describeEdit(job));
});

/** What the player shows while editing: every picture in it has the number that the export uses. */
app.get('/api/edit/:id/video', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    const map = job?.edit?.map;
    if (!map) return res.status(404).json({ error: 'File not found' });
    if (map.direct) return sendMedia(res, job.inputPath, job.playType);
    sendMedia(res, editFile(job), map.source.isImage ? 'image/png' : 'video/mp4');
});

// Pictures and the sound wave are only decoration, so they are made behind everything else and
// stop when the page does not want them any more.
const editFile = (job) => {
    const { map } = job.edit;
    if (map.source.isImage) return images.copyPath(PREVIEW_DIR, map, true);
    return map.direct ? job.inputPath : previewCopy.copyPath(PREVIEW_DIR, map);
};
/** The file that an export reads. original: the one of the user, if that is another one. */
const exportFile = ({ inputPath, inputExt, originalName }, map) => (map.source.isImage
    ? { inputPath: images.copyPath(PREVIEW_DIR, map), inputExt: '.png', originalName, original: inputPath } : { inputPath, inputExt, originalName });
/** Every frame of a picture is the same one, so only the first is looked at. */
const partOf = ({ source }, from, out) => (source.isImage ? { num: 25, den: 1, in: 0, out: 1 } : { num: source.num, den: source.den, in: from, out });

/** { crop, turn } from a request, or null if it is not valid for this file. */
function readView(map, crop, turn) {
    const { width, height } = map.source;
    const view = projects.viewOf({ crop: crop && projects.fitCrop({ width, height }, crop), turn });
    const isRight = (!crop || ['x', 'y', 'width', 'height'].every(key => Number.isInteger(crop[key]) && crop[key] >= 0)) && [0, 90, 180, 270].includes(turn);
    return isRight ? view : null;
}

/** A small picture of a frame. ?nearest=1: the key frame before it is good enough. ?crop=x,y,width,height&turn=90: as a clip shows it. */
app.get('/api/edit/:id/picture/:frame', async (req, res) => {
    const job = getOrCreateJob(req.params.id);
    const map = job?.edit?.map;
    const frame = Number(req.params.frame);
    if (!map || !Number.isInteger(frame) || frame < 0 || frame >= map.frames) return res.status(404).json({ error: 'Not found' });
    try {
        const source = await sourceOf(job);
        if (res.closed) return;
        const seconds = map.source.isImage ? 0 : (frame - 0.4) * map.source.den / map.source.num; // FFmpeg shows the first picture after a time
        const [x, y, width, height] = String(req.query.crop || '').split(',').map(Number);
        const view = readView(map, req.query.crop ? { x, y, width, height } : null, Number(req.query.turn || 0));
        if (!view) return res.status(400).json({ error: 'Invalid crop' });
        const seen = projects.seen(factsOf(job.edit), view);
        const look = projects.isCut(view) ? { shape: seen.displayWidth / seen.displayHeight, filters: cropping.shareFilters(map.source, view) } : source;
        const picture = await editPicture(editFile(job), look, seconds, req.query.nearest === '1', ffmpegBinary, kill => res.on('close', kill));
        if (!picture) return res.status(404).json({ error: 'No picture here' });
        res.set('Cache-Control', 'private, max-age=3600');
        res.type('jpeg').send(picture);
    } catch (err) {
        res.status(500).json({ error: 'Could not read the file' });
    }
});

/** Look for black borders in a part of a file: { crop }, null if there are none. It stops if the page does not want it any more. */
app.post('/api/edit/:id/borders', async (req, res) => {
    const job = getOrCreateJob(req.params.id);
    const map = job?.edit?.map;
    const { in: from, out } = req.body || {};
    if (!map) return res.status(404).json({ error: 'File not found' });
    if (![from, out].every(Number.isInteger) || from < 0 || out <= from || out > map.frames) return res.status(400).json({ error: 'Invalid part' });
    const running = new Set();
    res.on('close', () => { for (const proc of running) proc.kill(); });
    try {
        const { width, height, isImage } = map.source;
        const [across, down] = isImage ? [(map.small || map.source).width, (map.small || map.source).height] : previewSize(map.source).split(':').map(Number);
        const crop = await cropping.findBorders({
            ffmpegPath: ffmpegBinary, file: editFile(job), size: map.direct ? null : { width: across, height: down }, source: { width, height }, ...partOf(map, from, out),
        }, proc => (res.closed ? proc.kill() : running.add(proc)));
        if (!res.closed) res.json({ crop });
    } catch (err) {
        if (!res.closed) res.status(500).json({ error: err.message });
    }
});

const studyDirs = new Set();
/**
 * Study a clip for an effect: { kind, in, out }. The answer is text, a line at a time: { progress }, and at last { study } or
 * { error }. It stops if the page does not want it any more, and the player and the exports do not wait for it.
 */
app.post('/api/edit/:id/study', async (req, res) => {
    const job = getOrCreateJob(req.params.id);
    const map = job?.edit?.map;
    const { kind, in: from, out } = req.body || {};
    if (!map) return res.status(404).json({ error: 'File not found' });
    if (kind === 'steady' && map.source.isImage) return res.status(400).json({ error: 'A photo does not move, so there is nothing to hold still.' });
    if (!effectStudy.KINDS.includes(kind) || ![from, out].every(Number.isInteger) || from < 0 || out <= from || out > map.frames) return res.status(400).json({ error: 'Invalid part' });
    const running = new Set();
    res.on('close', () => { for (const proc of running) proc.kill(); });
    res.type('application/x-ndjson');
    const say = (line) => { if (!res.closed) res.write(`${JSON.stringify(line)}\n`); };
    const dir = path.join(aiUpscaler.TEMP_DIR, `cut-${storage.ownerTag()}`); // a name that is cleaned after a crash
    studyDirs.add(dir);
    let shown = -1;
    try {
        const { width, height, matrix } = map.source;
        const study = await effectStudy.study(kind, { ffmpegPath: ffmpegBinary, file: editFile(job), source: { width, height, matrix }, ...partOf(map, from, out), damaged: map.damaged, dir }, (proc) => {
            running.add(proc);
            if (!res.closed) return;
            proc.kill();
            throw new Error('It was stopped.'); // so no other program starts
        }, (progress) => {
            if (Math.floor(progress) === shown) return;
            shown = Math.floor(progress);
            say({ progress: shown });
        });
        say({ study: { ...study, in: from, out } });
    } catch (err) {
        if (!res.closed) console.error(`[Study] ${job.originalName}: ${err.message}`);
        say({ error: err.message });
    } finally {
        studyDirs.delete(dir);
        storage.discardPart(dir);
        res.end();
    }
});

/** The loudness of the sound, one byte for each 1/100 second. */
app.get('/api/edit/:id/wave', async (req, res) => {
    const job = getOrCreateJob(req.params.id);
    const map = job?.edit?.map || job?.sound?.map;
    if (!map?.source.hasAudio) return res.status(404).json({ error: 'Not found' });
    const known = job.edit?.map ? job.edit : job.sound;
    known.wave ??= await soundWave(job.edit?.map ? editFile(job) : job.inputPath, ffmpegBinary, kill => res.on('close', kill));
    if (!known.wave) return res.status(404).json({ error: 'No sound could be read' });
    res.set('Cache-Control', 'no-store');
    res.type('application/octet-stream').send(known.wave);
});

const COUNTED_AGAIN = 'The frames of this video were counted in another way when it was edited, so the cuts could move. Please import it again and check them.';

/**
 * The cut of a project from the page: { clips, map }, { clips: null } if nothing was cut, { join } if
 * there are clips from different files, or { status, error }. files: { media id: id of its job }. The
 * result does not change when the user goes on editing.
 */
function readProject(project, job, files, target = null, rate = null) {
    if (project === undefined || project === null) return { clips: null };
    if (project?.output) delete project.output.exportFps; // only set here
    const problem = projects.validate(project) || projects.exportProblem(project, target);
    if (problem) return { status: 400, error: problem };
    if (target && rate) project = projects.atRate(project, rate);
    const isTimed = Boolean(project.output.exportFps); // in another frame rate than the timeline has
    const jobOf = media => (files?.[media.id] ? getOrCreateJob(files[media.id]) : projects.usedMedia(project)[0]?.id === media.id ? job : null);
    let layers = null;
    if (projects.isLayered(project)) {
        const found = readLayers(project, jobOf);
        if (found.error) return found;
        ({ known: project, layers } = found);
        const other = projects.exportProblem(project, target);
        if (other) return { status: 400, error: other };
    }
    if (projects.isJoin(project)) return { ...readJoin(project, media => getOrCreateJob(files?.[media.id]), target), layers };
    if (projects.hasJoins(project) || isTimed || (target && (projects.isFramed(project, target) || projects.mainLayer(project).hidden))) return { ...readJoin(project, jobOf, target), layers };
    const clips = projects.keptParts(project);
    const media = project.media.find(({ id }) => id === clips[0].mediaId);
    const map = job.edit?.map;
    if (!map) return { status: 409, error: 'This video is not ready for editing yet.' };
    if (!isSameCount(media, map)) return { status: 409, error: COUNTED_AGAIN };
    return { map, layers, frames: cutExport.lengthOf(clips), clips: projects.isUnedited(project) ? null : clips.map(clip => ({ in: clip.in, out: clip.out })) };
}

/**
 * What a project with layers needs: { files, sounds, sound: their format, hasPictures } or { status, error }.
 * known: the project with the facts of the files.
 */
function readLayers(project, jobOf) {
    const files = new Map();
    for (const media of projects.allUsed(project)) {
        const job = jobOf(media);
        if (!job || !fs.existsSync(job.inputPath)) return { status: 404, error: `${media.name} was moved or deleted. Please import it again.` };
        if (media.kind === 'sound') {
            if (!job.sound?.map) return { status: 409, error: `${media.name} is not ready yet.` };
            files.set(media.id, { job, map: job.sound.map });
            continue;
        }
        if (!job.edit?.map) return { status: 409, error: `${media.name} is not ready for editing yet.` };
        if (!isSameCount(media, job.edit.map)) return { status: 409, error: `${media.name}: ${COUNTED_AGAIN}` };
        files.set(media.id, { job, map: job.edit.map });
    }
    const known = projects.normalize({
        ...project, media: project.media.map((media) => {
            const found = files.get(media.id);
            if (!found) return media;
            return { ...media, ...(media.kind === 'sound' ? soundFacts(found.map) : factsOf(found.job.edit)) };
        }),
    });
    return {
        known, layers: {
            project: known, sounds: projects.heardSounds(known), sound: projects.soundFor(known), hasPictures: projects.mainLayer(known).hidden || [projects.shownLayers, projects.shownDrawn, projects.shownBlurs].some(shown => shown(known).length > 0),
            files: new Map([...files].map(([id, { job: own, map }]) => [id, { file: exportFile(own, map), map, studies: projects.studiesOf(known, id) }])),
        },
    };
}

/** The same as factsOf(), for a sound file. */
const soundFacts = ({ source: { sampleRate, channels, layout } }) => ({ hasSound: true, sampleRate, channels, layout });

const isSameCount = (media, map) => media.frames === map.frames && media.numbering === map.numbering && media.fps === map.source.fps;

/** jobOf: gives the job of a file in Media. */
function readJoin(project, jobOf, target) {
    const found = new Map();
    for (const media of projects.usedMedia(project)) {
        const job = jobOf(media);
        if (!job || !fs.existsSync(job.inputPath)) return { status: 404, error: `${media.name} was moved or deleted. Please import it again.` };
        if (!job.edit?.map) return { status: 409, error: `${media.name} is not ready for editing yet.` };
        if (!isSameCount(media, job.edit.map)) return { status: 409, error: `${media.name}: ${COUNTED_AGAIN}` };
        found.set(media.id, job);
    }
    // Sizes, rates and sound come from the files, not from the page
    const known = projects.normalize({ ...project, media: project.media.map(media => (found.has(media.id) ? { ...media, ...factsOf(found.get(media.id).edit) } : media)) });
    const problem = projects.exportProblem(known, target);
    if (problem) return { status: 400, error: problem };
    const { fps, picture } = known.output;
    return {
        clips: null, frames: projects.totalFrames(known),
        join: {
            isHidden: Boolean(target) && projects.mainLayer(known).hidden, frames: projects.totalFrames(known),
            size: projects.frameSize(known, target || {}), picture, fps, sound: projects.soundFor(known), parts: projects.placedParts(known),
            sounds: projects.hasJoins(known) ? projects.heardSounds(known) : null, // they are heard at the same time there
            files: new Map([...found].map(([id, own]) => [id, { file: exportFile(own, own.edit.map), map: own.edit.map, studies: projects.studiesOf(known, id) }])),
        },
    };
}

// ─── Texts ──────────────────────────────────────────────────────────
const drawnTexts = textExport.createStore();

/** One text as the page has drawn it: packed pixels. Resolves to its id, which /api/convert gets. */
app.post('/api/texts', express.raw({ type: 'application/octet-stream', limit: '256mb' }), (req, res) => {
    try {
        res.json({ id: drawnTexts.add(textExport.readPicture(req.body, req.query)) });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

/** The pixels of the finished pictures: { width, height, shown: as people see it, if its pixels are not square }. cut: of readProject(). */
function pixelsOf({ join, map: { source } = {} }, { resolution, scale, useAI }) {
    if (join) return join.size;
    if (useAI) return aiUpscaler.outputSize(source, scale, resolution).frame;
    if (resolution !== 'source') {
        const [width, height] = resolution.split('x').map(Number);
        return { width, height };
    }
    const { width, height, shape } = source;
    const shown = Math.round(height * shape);
    return { width, height, ...(shape && shown !== width ? { shown: { width: shown, height } } : {}) };
}

/**
 * The pictures of all texts that are seen: { texts: Map of clip id → picture, or null if it lies outside }, or { draw }: what
 * the page has to draw first. drawn: { clip id: id of its picture, or null }.
 */
function readTexts({ layers }, drawn, frame) {
    const shown = layers ? projects.shownDrawn(layers.project).map(({ item }) => item.id) : [];
    if (!shown.length) return {};
    const texts = new Map();
    for (const id of shown) {
        const picture = drawn?.[id] === null ? null : drawnTexts.get(drawn?.[id]);
        if (picture === undefined || (picture && (picture.frameWidth !== frame.width || picture.frameHeight !== frame.height))) return { draw: { frame, ids: shown } };
        texts.set(id, picture);
    }
    drawnTexts.remove(shown.map(id => drawn[id]));
    return { texts };
}

// ─── Cache (uploads and temp files, never exports) ──────────────────
/** Files of running jobs and of the files that are open in the app stay. */
const jobsInUse = (openIds) => [...jobs].filter(([id, job]) => storage.isRunningOrQueued(job) || openIds.includes(id));
const filesInUse = (openIds) => [...workFilesOf(jobsInUse(openIds)), ...studyDirs];
/** Preview copies of these jobs stay. */
const copiesInUse = (openIds) => editKeysInUse(jobsInUse(openIds).map(([, job]) => job));
/** One id, or a list. */
const idsOf = (value) => [value].flat().filter(id => typeof id === 'string').flatMap(id => id.split(','));

app.get('/api/cache', (req, res) => {
    const keep = idsOf(req.query.keep);
    res.json({ bytes: storage.cleanableSize(WORK_DIRS, filesInUse(keep)) + previewCopy.copiesSize(PREVIEW_DIR, copiesInUse(keep)) });
});

app.post('/api/clear-cache', (req, res) => {
    comparison = null;
    const keep = idsOf(req.body?.keep);
    const work = storage.cleanWorkDirs(WORK_DIRS, filesInUse(keep));
    const copies = previewCopy.removeCopies(PREVIEW_DIR, copiesInUse(keep));
    const freedBytes = work.freedBytes + copies.freedBytes;
    const fileCount = work.fileCount + copies.fileCount;

    // Keep active jobs, and finished ones so their export can still be downloaded
    for (const [id, job] of jobs) {
        if (!storage.isRunningOrQueued(job) && job.status !== 'done' && !keep.includes(id)) jobs.delete(id);
    }

    console.log(`[Cache] Cleared ${fileCount} files/folders, freed ${freedBytes} bytes`);
    res.json({ message: 'Cache cleared successfully', freedBytes, fileCount });
});

/**
 * Pictures per second, like "25" or "29.97". r_frame_rate alone is wrong for many discs:
 * it can count half pictures, so a 25 fps VCD says 50. Exports use the same rule.
 */
function fpsLabel(stream) {
    const fps = aiUpscaler.toNumber(aiUpscaler.pickFrameRate(stream));
    return String(Number(fps.toFixed(2)));
}

/** The size of the picture with square pixels, which is what AI upscaling enlarges. */
function squareSize(metadata) {
    try {
        return aiUpscaler.outputSize(aiUpscaler.describeSource(metadata), 1, 'source').picture;
    } catch (e) {
        return null; // only a cover picture
    }
}

// ─── GET /api/probe/:id ─────────────────────────────────────────────
app.get('/api/probe/:id', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });

    if (images.isImage(job.inputExt)) return void probeImage(job, res);
    const inputPath = job.inputPath;

    ffmpeg.ffprobe(inputPath, (err, metadata) => {
        if (err) {
            console.error(`[ProbeError] Failed to probe file ${req.params.id}:`, err.message);
            return res.status(500).json(err.blocked ? { error: err.message, blocked: true } : { error: 'Failed to analyze video file metadata.' });
        }

        job.playType = directPlayType(metadata);
        const videoStream = metadata.streams.find(s => s.codec_type === 'video');
        const audioStream = metadata.streams.find(s => s.codec_type === 'audio');

        const turned = videoStream && aiUpscaler.isOnItsSide(videoStream); // the size as it is shown
        const info = {
            preview: job.playType ? 'direct' : 'stream',
            container: metadata.format.format_long_name || metadata.format.format_name || 'Unknown',
            duration: metadata.format.duration ? parseFloat(metadata.format.duration).toFixed(2) : 'N/A',
            bitrate: metadata.format.bit_rate ? Math.round(parseInt(metadata.format.bit_rate) / 1000) : 'N/A',
            size: metadata.format.size ? parseInt(metadata.format.size) : 0,
            video: videoStream ? {
                codec: videoStream.codec_long_name || videoStream.codec_name || 'Unknown',
                codecShort: videoStream.codec_name || 'Unknown',
                width: (turned ? videoStream.height : videoStream.width) || 0,
                height: (turned ? videoStream.width : videoStream.height) || 0,
                fps: fpsLabel(videoStream),
                pixelFormat: videoStream.pix_fmt || 'Unknown'
            } : null,
            audio: audioStream ? {
                codec: audioStream.codec_long_name || audioStream.codec_name || 'Unknown',
                codecShort: audioStream.codec_name || 'Unknown',
                sampleRate: audioStream.sample_rate || 'N/A',
                channels: audioStream.channels || 0
            } : null,
        };

        if (videoStream) info.video.square = squareSize(metadata);
        job.probeInfo = info;
        res.json(info);
    });
});

/** Facts about a picture. It is opened at once, so one that cannot be used never gets into Media. */
async function probeImage(job, res) {
    if (!job.edit?.map) {
        if (!['waiting', 'running'].includes(job.edit?.state)) startEdit(job, false);
        await job.edit.finished;
    }
    const { error, map } = job.edit;
    if (!map) return res.status(422).json({ error: error || 'The picture was not opened.' });
    const found = images.describe(job.inputPath);
    const turned = found.orientation >= 5;
    const { width, height } = map.source;
    res.json({
        isImage: true, preview: 'image', container: `${found.type.toUpperCase().replace('WEBP', 'WebP')} picture`, duration: 'N/A', bitrate: 'N/A', size: fs.statSync(job.inputPath, { throwIfNoEntry: false })?.size || 0, audio: null,
        video: { codec: 'Picture', codecShort: found.type.toUpperCase(), width: turned ? found.height : found.width, height: turned ? found.width : found.height, fps: null, pixelFormat: found.hasAlpha ? 'transparent parts' : '', square: { width, height } },
    });
}

// ─── GET /api/ai-status ─────────────────────────────────────────────
app.get('/api/ai-status', (req, res) => {
    res.json({ ...aiStatus, blocked: { ffmpeg: processes.problemOf('ffmpeg') || processes.problemOf('ffprobe'), ai: processes.problemOf('realesrgan-ncnn-vulkan') }, ffmpegFound, encoders: encoders && encoders.map(name => LABELS[name]) });
});

// Check again, for example after installing AI or a graphics driver
app.post('/api/ai-check', (req, res) => {
    if (!aiStatus.checking) {
        checkAI();
        checkEncoders();
    }
    res.json({ checking: true });
});

/** Runs in the background. The first use of a GPU can be slow. */
async function checkAI() {
    aiStatus = { checking: true, available: false };
    aiStatus = { checking: false, ...await aiUpscaler.checkAIAvailability() };
    console.log(`[AI] ${aiStatus.available ? `Using ${aiStatus.gpu.name}` : 'Not available'}${aiStatus.warning ? `. ${aiStatus.warning}` : ''}`);
}

// ─── POST /api/ai-estimate (Time a few frames before a long export) ─
app.post('/api/ai-estimate', async (req, res) => {
    const { id, upscaleMode, aiModel, deinterlace, denoise, project, files } = req.body;
    const job = getOrCreateJob(id);
    if (!job) return res.status(404).json({ error: 'File not found' });
    const problem = aiProblem(upscaleMode, aiModel);
    if (problem) return res.status(problem.status).json({ error: problem.error });
    const cut = readProject(project, job, files);
    if (cut.error) return res.status(cut.status).json({ error: cut.error });

    // Timing next to a running AI export would be wrong and slow both down
    if ([...jobs.values()].some(other => other.useAI && storage.isRunningOrQueued(other))) return res.json({ busy: true });
    const isPicture = job.edit?.map?.source.isImage;
    try {
        res.json(await onGpu(res, task => aiUpscaler.estimateTime(isPicture ? { id, ...exportFile(job, job.edit.map) } : job, {
            ai: aiStatus, ffmpegPath: ffmpegBinary, model: aiModel, scale: AI_SCALES[upscaleMode], deinterlace, denoise, task,
            frames: isPicture ? 1 : (cut.frames || job.edit?.map?.frames || 0) + layerFrames(cut.layers, job, AI_SCALES[upscaleMode]) || undefined, // counted. Without them, FFprobe's length decides
        })));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/** Frames of clips on top that need the AI, counted in frames of the main video, because small ones are faster. */
function layerFrames(layers, job, scale) {
    if (!layers?.hasPictures) return 0;
    const { project } = layers;
    const size = projects.frameSize(project, { scale });
    const pixels = job.edit?.map ? job.edit.map.source.width * job.edit.map.source.height : 0;
    return Math.round(projects.smallLayers(project, size).reduce((sum, { media, frames, share }) => sum + frames * share * (pixels ? media.width * media.height / pixels : 1), 0));
}

/** Run a short AI task when the GPU is free. It stops if the page closes the request. */
async function onGpu(res, work, onWait = () => {}) {
    const task = {};
    let result, problem;
    res.on('close', () => { aiQueue.remove(task) || control.cancel(task); });
    if (aiQueue.activeCount > 0) onWait();
    await aiQueue.add(task, async () => {
        try {
            if (!shuttingDown) result = await work(task);
        } catch (err) {
            problem = err;
        }
    });
    if (problem) throw problem;
    if (!result) throw new control.CancelledError();
    return result;
}

// ─── POST /api/compare (Upscale the frame at the playhead) ──────────
let comparison = null; // the last result: { id, key, before, after, from, to }

// The reply is one JSON object per line: { state: 'waiting' }, { progress }, then { key, from, to } or { error }
app.post('/api/compare', async (req, res) => {
    const { id, at, upscaleMode, aiModel, look = 'sharp', deinterlace, denoise, joinSize = null, picture = 'fit', crop = null, turn = 0, effects: wanted = [], studies = [], frame: number = 0 } = req.body;
    const job = getOrCreateJob(id);
    if (!job) return res.status(404).json({ error: 'File not found' });
    if (!Number.isFinite(at) || at < 0) return res.status(400).json({ error: 'Invalid time' });
    // In a join or another ratio, the picture gets its place in a result of this size
    const isSize = joinSize === null || (/^\d{2,5}x\d{2,5}$/.test(joinSize) && joinSize.split('x').every(side => side <= 16384));
    const resolution = joinSize || req.body.resolution || 'source';
    if (!isSize || !projects.PICTURES.includes(picture) || (!joinSize && !VALID_RESOLUTIONS.includes(resolution))) return res.status(400).json({ error: `Invalid resolution '${resolution}'` });
    const view = !crop && !turn ? {} : job.edit?.map && joinSize && readView(job.edit.map, crop, turn);
    if (!view) return res.status(400).json({ error: 'Invalid crop' });
    const isRight = Array.isArray(wanted) && Array.isArray(studies) && studies.length <= 1000 && Number.isInteger(number) && number >= 0 && (!wanted.length || joinSize);
    if (!isRight || (wanted.length && effects.problemOf(wanted)) || studies.some(study => !study || effects.problemOfStudy(study))) return res.status(400).json({ error: 'Invalid effects' });
    const fx = effects.active(wanted, studies);
    if (fx) view.fx = fx;
    const problem = aiProblem(upscaleMode, aiModel, look);
    if (problem) return res.status(problem.status).json({ error: problem.error });

    const send = (line) => { if (!res.closed) res.write(`${JSON.stringify(line)}\n`); };
    const [width, height] = (joinSize || '').split('x').map(Number);
    const frame = joinSize ? { width, height } : null;
    const isPicture = job.edit?.map?.source.isImage;
    const key = [at.toFixed(3), upscaleMode, aiModel, look, resolution, picture, Boolean(deinterlace), Boolean(denoise), JSON.stringify(view)].join('_');
    res.type('application/x-ndjson');
    try {
        if (comparison?.id !== id || comparison.key !== key) {
            const pictures = await onGpu(res, task => {
                send({ progress: 0 });
                return aiUpscaler.upscaleFrame(task, isPicture ? { id, ...exportFile(job, job.edit.map) } : job, {
                    ai: aiStatus, ffmpegPath: ffmpegBinary, model: aiModel, look, scale: AI_SCALES[upscaleMode], resolution, deinterlace: deinterlace && !isPicture, denoise: denoise && !isPicture, at: isPicture ? 0 : at, frame, picture, view, studies, number
                }, progress => send({ progress }));
            }, () => send({ state: 'waiting' }));
            comparison = { id, key, ...pictures };
        }
        send({ key, from: comparison.from, to: comparison.to });
    } catch (err) {
        if (!(err instanceof control.CancelledError)) console.error('[Compare]', err.message);
        send({ error: err.message });
    }
    res.end();
});

app.get('/api/compare/:id/:side', (req, res) => {
    const { id, side } = req.params;
    if (comparison?.id !== id || comparison.key !== req.query.key || !['before', 'after'].includes(side)) {
        return res.status(404).json({ error: 'Not found' });
    }
    res.set('Cache-Control', 'no-store');
    res.type('jpeg').send(comparison[side]);
});

/** Why an AI request cannot run, or null. */
function aiProblem(upscaleMode, aiModel, look = 'sharp') {
    if (!AI_SCALES[upscaleMode]) return { status: 400, error: `Invalid AI scale '${upscaleMode}'` };
    if (!Object.hasOwn(aiUpscaler.MODELS, aiModel)) return { status: 400, error: `Invalid AI model '${aiModel}'` };
    if (!Object.hasOwn(aiUpscaler.LOOKS, look)) return { status: 400, error: `Invalid look '${look}'` };
    if (aiStatus.checking) return { status: 409, error: 'Still checking the GPU. Try again in a moment.' };
    if (!aiStatus.available) return { status: 409, error: aiStatus.warning };
    if (!aiStatus.models[aiModel]) return { status: 409, error: 'The files of this AI model are missing. Choose another model, or run setup-tools.js.' };
    return null;
}
// ─── Codec/format mappings ──────────────────────────────────────────
function getCodecSettings(format, quality) {
    // The NVENC values give about the same quality (VMAF) and size as the CRF values
    const qualityMap = {
        high: { crf: 18, nvencCq: 19, vp9Crf: 25, mpegQ: 2, audioBitrate: '192k', preset: 'medium' },
        medium: { crf: 23, nvencCq: 25, vp9Crf: 31, mpegQ: 5, audioBitrate: '128k', preset: 'fast' },
        low: { crf: 28, nvencCq: 34, vp9Crf: 38, mpegQ: 8, audioBitrate: '96k', preset: 'veryfast' },
    };

    const q = qualityMap[quality] || qualityMap.medium;

    const formatSettings = {
        mp4: { vcodec: 'libx264', acodec: 'aac', ext: '.mp4', extraArgs: ['-movflags', '+faststart'] },
        avi: { vcodec: 'libx264', acodec: 'aac', ext: '.avi', extraArgs: [] },
        mkv: { vcodec: 'libx264', acodec: 'aac', ext: '.mkv', extraArgs: [] },
        mov: { vcodec: 'libx264', acodec: 'aac', ext: '.mov', extraArgs: ['-movflags', '+faststart'] },
        webm: { vcodec: 'libvpx-vp9', acodec: 'libopus', ext: '.webm', extraArgs: [] },
        flv: { vcodec: 'libx264', acodec: 'aac', ext: '.flv', extraArgs: [] },
        '3gp': { vcodec: 'libx264', acodec: 'aac', ext: '.3gp', extraArgs: [] },
        mpeg: { vcodec: 'mpeg2video', acodec: 'mp2', ext: '.mpeg', extraArgs: [] },
        gif: { vcodec: null, acodec: null, ext: '.gif', extraArgs: [] },
        mp3: { vcodec: null, acodec: 'libmp3lame', ext: '.mp3', extraArgs: ['-b:a', '320k', '-vn'] },
        wav: { vcodec: null, acodec: 'pcm_s16le', ext: '.wav', extraArgs: ['-vn'] },
        aac: { vcodec: null, acodec: 'aac', ext: '.aac', extraArgs: ['-b:a', '256k', '-vn'] },
        flac: { vcodec: null, acodec: 'flac', ext: '.flac', extraArgs: ['-vn'] },
    };

    return { ...(formatSettings[format] || formatSettings.mp4), ...q };
}

// Work folders are cleaned automatically, so exports must not be saved there
const WORK_FOLDER_ERROR = 'This folder is used for temporary files. Please choose another folder.';
const isWorkFolder = (dir) => APP_DIRS.some(workDir => storage.isInside(dir, workDir));

// Check that exports can be saved in a folder. Returns the full path or throws.
function prepareOutputDir(dir) {
    const resolved = path.resolve(String(dir));
    if (isWorkFolder(resolved)) throw new Error(WORK_FOLDER_ERROR);
    try {
        fs.mkdirSync(resolved, { recursive: true });
        const testFile = path.join(resolved, `.videoforge-${randomUUID()}`);
        fs.writeFileSync(testFile, '', { flag: 'wx' });
        fs.unlinkSync(testFile);
    } catch (e) {
        throw new Error(`Cannot write to this folder: ${e.message}`);
    }
    return resolved;
}

// ─── POST /api/set-output-path ────────────────────────────────────────
app.post('/api/set-output-path', (req, res) => {
    const { outputDir } = req.body;
    if (!outputDir) return res.status(400).json({ error: 'No path provided' });

    try {
        customOutputDir = prepareOutputDir(outputDir);
        settings.save({ outputDir: customOutputDir });
        console.log(`[Config] Output directory set to: ${customOutputDir}`);
        res.json({ path: customOutputDir });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

// ─── GET /api/output-path (Where exports are saved now) ─────────────
app.get('/api/output-path', (req, res) => {
    res.json({ path: customOutputDir || OUTPUT_DIR });
});

// ─── Settings ───────────────────────────────────────────────────────
app.get('/api/settings', (req, res) => res.json({ encoder: settings.load().encoder }));

app.post('/api/settings', (req, res) => {
    const { encoder } = req.body;
    if (!settings.ENCODERS.includes(encoder)) return res.status(400).json({ error: 'Invalid encoder' });
    settings.save({ encoder });
    res.json({ encoder });
});

// ─── About ──────────────────────────────────────────────────────────
app.get('/api/licenses', async (req, res) => {
    res.type('text').send(await about.licenses(ffmpegBinary));
});

app.get('/api/system-info', async (req, res) => {
    res.type('text').send(await about.systemInfo(ffmpegBinary, { ...aiStatus, encoders: encoders?.map(name => LABELS[name]) }));
});

// Helper to discover all available Windows system drives (C:\, D:\, E:\, etc.)
function getSystemDrives() {
    if (process.platform !== 'win32') return [];
    const drives = [];
    for (let i = 65; i <= 90; i++) {
        const letter = String.fromCharCode(i);
        const drivePath = `${letter}:\\`;
        try {
            if (fs.existsSync(drivePath)) {
                drives.push({ name: `${letter}:`, path: drivePath });
            }
        } catch (e) {
            // Ignore inaccessible drive letters
        }
    }
    return drives;
}

// Restricted system paths that shouldn't be browsable
const RESTRICTED_SYSTEM_DIRS = [
    'windows', 'system32', 'syswow64', 'program files', 'program files (x86)',
    '$recycle.bin', 'system volume information'
];

// ─── GET /api/browse-dirs ─────────────────────────────────────────────
app.get('/api/browse-dirs', (req, res) => {
    // The desktop app uses the system folder dialog instead
    if (access.token) return res.status(404).json({ error: 'Not available' });

    let dirPath = req.query.path || (process.platform === 'win32' ? 'D:\\' : '/');

    // Handle "ROOT" virtual path for listing drives
    if (dirPath === 'ROOT' || dirPath === 'COMPUTER' || dirPath === 'This PC') {
        const drives = getSystemDrives();
        return res.json({ current: 'This PC', parent: 'ROOT', dirs: [], drives });
    }

    // Normalize Windows drive paths (e.g. 'D:' -> 'D:\')
    if (process.platform === 'win32' && /^[A-Z]:$/i.test(dirPath)) {
        dirPath = dirPath.toUpperCase() + '\\';
    }

    let resolved = path.resolve(dirPath);
    if (process.platform === 'win32' && /^[A-Z]:$/i.test(resolved)) {
        resolved = resolved.toUpperCase() + '\\';
    }

    // Check system directory restrictions
    const baseDirName = path.basename(resolved).toLowerCase();
    if (RESTRICTED_SYSTEM_DIRS.includes(baseDirName)) {
        return res.status(403).json({ error: 'Access to system directories is restricted for safety' });
    }

    try {
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
            return res.status(400).json({ error: 'Invalid directory path' });
        }

        const entries = fs.readdirSync(resolved, { withFileTypes: true });
        const dirs = entries
            .filter(e => {
                try {
                    const lowName = e.name.toLowerCase();
                    return e.isDirectory() &&
                        !e.name.startsWith('$') &&
                        !e.name.startsWith('.') &&
                        !RESTRICTED_SYSTEM_DIRS.includes(lowName);
                } catch (err) {
                    return false;
                }
            })
            .map(e => ({ name: e.name, path: path.join(resolved, e.name) }))
            .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

        const drives = getSystemDrives();

        // Calculate parent. On Windows, if resolved is a root drive like 'D:\', parent is 'ROOT'
        let parent = path.dirname(resolved);
        if (process.platform === 'win32' && (resolved === parent || /^[A-Z]:\\$/i.test(resolved))) {
            parent = 'ROOT';
        }

        res.json({ current: resolved, parent, dirs, drives });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ─── POST /api/convert ──────────────────────────────────────────────
let customOutputDir = null;

const VALID_FORMATS = ['mp4', 'avi', 'mkv', 'mov', 'webm', 'flv', '3gp', 'mpeg', 'gif', 'mp3', 'wav', 'aac', 'flac'];
const AUDIO_FORMATS = ['mp3', 'wav', 'aac', 'flac'];
const VALID_QUALITIES = ['high', 'medium', 'low'];
const VALID_RESOLUTIONS = ['source', '3840x2160', '2560x1440', '1920x1080', '1280x720', '854x480'];
const AI_SCALES = { '2x': 2, '4x': 4 };
const VALID_UPSCALE_MODES = ['2x', '4x', 'denoise', 'sharpen'];
const VALID_ENCODERS = ['gpu', 'cpu'];

function sanitizeFilename(name, fallback) {
    if (!name || typeof name !== 'string') return fallback;
    let clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
    clean = clean.replace(/^[.\s]+|[.\s]+$/g, '');
    return clean || fallback;
}

app.post('/api/convert', (req, res) => {
    if (shuttingDown) return res.status(503).json({ error: 'VideoForge is closing' });

    let { id } = req.body;
    const {
        newJob = false, // export under a new id, so one file can be in the queue several times
        format = 'mp4',
        outputName = null,
        resolution = 'source',
        quality = 'medium',
        upscale = false,
        upscaleMode = '2x',
        aiUpscale = false,
        aiModel = 'recommended',
        look = 'sharp', // how much of the picture comes from the AI, see LOOKS in ai-upscaler.js
        denoise = false, // light denoise before the AI
        encoder = 'gpu',
        deinterlace = false,
        sharpen = false, // together with 'denoise'
        outputDir = null,
        project = null, // what the user cut, see public/project.js
        files = null, // of a project with several videos: { media id: id of the imported file }
        texts = null, // see readTexts()
        frameRate = 'source' // or text like 30000/1001. Frames are repeated or left out, and everything keeps its time
    } = req.body;

    // Validate parameters
    if (!VALID_FORMATS.includes(format)) {
        return res.status(400).json({ error: `Invalid format '${format}'. Valid: ${VALID_FORMATS.join(', ')}` });
    }
    if (!VALID_QUALITIES.includes(quality)) {
        return res.status(400).json({ error: `Invalid quality '${quality}'` });
    }
    if (!VALID_RESOLUTIONS.includes(resolution)) {
        return res.status(400).json({ error: `Invalid resolution '${resolution}'` });
    }
    if (!VALID_UPSCALE_MODES.includes(upscaleMode)) {
        return res.status(400).json({ error: `Invalid upscale mode '${upscaleMode}'` });
    }
    if (!VALID_ENCODERS.includes(encoder)) {
        return res.status(400).json({ error: `Invalid encoder '${encoder}'` });
    }

    let job = getOrCreateJob(id);
    if (!job) return res.status(404).json({ error: 'File not found' });
    if (!newJob && storage.isRunningOrQueued(job)) {
        return res.status(409).json({ error: 'Conversion already in progress or queued' });
    }
    if (!fs.existsSync(job.inputPath)) {
        return res.status(404).json({ error: 'The imported file was moved or deleted. Please import it again.' });
    }

    // Without AI, refuse the request. A plain resize must never pass as AI.
    const settings = getCodecSettings(format, quality);
    const isAudioOnly = !settings.vcodec && format !== 'gif';
    const useAI = Boolean((upscale || aiUpscale) && AI_SCALES[upscaleMode] && !isAudioOnly);
    if (useAI) {
        if (format === 'gif') return res.status(400).json({ error: 'GIFs are always 480 pixels wide, so AI upscaling has no use. Choose a video format.' });
        const problem = aiProblem(upscaleMode, aiModel, look);
        if (problem) return res.status(problem.status).json({ error: problem.error });
    }

    // GIFs have a size of their own, and sound has none
    const target = isAudioOnly ? null : { resolution: format === 'gif' ? 'source' : resolution, scale: useAI ? AI_SCALES[upscaleMode] : 1 };
    if (images.isImage(job.inputExt) && !project) return res.status(400).json({ error: 'A picture is exported from the timeline.' });
    const rate = isAudioOnly || format === 'gif' || frameRate === 'source' ? null : frameRate; // a GIF always has 10 fps
    if (rate && !projects.isExportRate(rate)) return res.status(400).json({ error: 'The frame rate must be from 1 to 120.' });
    if (rate && !project) return res.status(400).json({ error: 'The frame rate can only be changed when the timeline is ready.' });
    if (rate && format === 'mpeg' && !cutExport.isMpegRate(rate)) return res.status(400).json({ error: 'An MPEG file cannot have this frame rate. Choose 23.976, 24, 25, 29.97, 30, 50, 59.94 or 60, or another format.' });
    const cut = readProject(project, job, files, target, rate);
    if (cut.error) return res.status(cut.status).json({ error: cut.error });
    if (target && cut.layers?.hasPictures) {
        const found = readTexts(cut, texts, pixelsOf(cut, { ...target, useAI }));
        if (found.draw) return res.json({ draw: found.draw });
        cut.layers.texts = found.texts;
    }

    const defaultBaseName = path.basename(job.originalName, path.extname(job.originalName));
    const finalBaseName = sanitizeFilename(outputName, defaultBaseName);

    let effectiveOutputDir;
    try {
        effectiveOutputDir = prepareOutputDir(outputDir || customOutputDir || OUTPUT_DIR);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }

    if (newJob) {
        const { originalName, inputPath, edit, sound } = job;
        id = randomUUID();
        addJob(id, originalName, inputPath);
        job = jobs.get(id);
        if (edit?.map) job.edit = edit;
        if (sound?.map) job.sound = sound;
    }

    const usedFiles = [...cut.join?.files.values() || [], ...cut.layers?.files.values() || []];
    job.joined = usedFiles.length ? usedFiles.map(({ file, map }) => ({ ...file, key: map.key })) : null;

    // Never reuse a name that is on disk or reserved by another job
    const outputPath = storage.pickOutputPath(effectiveOutputDir, finalBaseName, settings.ext, jobs.values());
    const outputFileName = path.basename(outputPath);
    const partPath = storage.partPathFor(outputPath, id);

    job.status = 'queued';
    job.progress = 0;
    job.stage = 'Queued';
    job.warning = job.error = job.errorDetail = job.speed = job.eta = null;
    job.startedAt = job.endTime = job.encoder = job.damaged = null;
    job.cancelRequested = false;
    job.stalled = null;
    job.outputPath = outputPath;
    job.outputFileName = outputFileName;
    job.outputBaseName = finalBaseName;
    job.outputFormat = format;
    job.startTime = Date.now();

    console.log(`[Convert] Queued ${useAI ? 'AI' : 'FFmpeg'} job ${id}: ${outputPath}`);
    const queue = useAI ? aiQueue : standardQueue;
    job.useAI = useAI;
    const ai = aiStatus; // a new GPU check must not change a waiting job
    job.finished = queue.add(job, () => runJob(job, partPath, async () => {
        const gpuEncoders = encoder === 'gpu' ? await encoderCheck : [];
        if (cut.join) {
            return runJoin(job, cut.join, { layers: cut.layers, useAI, ai, gpuEncoders, format, settings, resolution, upscale, upscaleMode, aiModel, look, deinterlace, denoise, sharpen, partPath });
        }
        const colours = useAI || !settings.vcodec ? null : await missingColours(job.inputPath, resolution);
        if (cut.clips) {
            return runCut(job, cut, {
                layers: cut.layers, useAI, ai, gpuEncoders, format, settings, resolution, colours, upscale, upscaleMode, aiModel, look, deinterlace, denoise, sharpen, partPath
            });
        }
        if (!useAI) return runFFmpegPipeline(job, { format, resolution, colours, upscale, upscaleMode, deinterlace, sharpen, settings, partPath, gpuEncoders });
        return aiUpscaler.processVideoWithAI(job, {
            ai, ffmpegPath: ffmpegBinary, gpuEncoders, format, settings, resolution,
            scale: AI_SCALES[upscaleMode], model: aiModel, look, deinterlace, denoise, partPath
        });
    }));

    res.json({ message: 'Conversion started', id, outputFileName });
});

// ─── Run one job from start to finish. Never throws. ────────────────
async function runJob(job, partPath, encode) {
    job.status = 'converting';
    job.stage = 'Starting';
    job.startedAt = Date.now();
    unfinished.begin(partPath);
    try {
        await control.finish(job, encode());
        control.throwIfCancelled(job);
    } catch (error) {
        const err = job.stalled || error;
        if (job.cutDir) storage.discardPart(job.cutDir); // only if the export was given up
        job.cutDir = null;
        storage.discardPart(partPath);
        unfinished.end(partPath);
        if (job.cancelRequested) return markCancelled(job);
        console.error('[Convert] Job failed:', err.message);
        const lastLines = (err.output || '').trim().split(/\r?\n/).slice(-6);
        job.errorDetail = [err.message, ...lastLines].join('\n');
        return endJob(job, 'error', 'Error', plainReason(err.message, job, lastLines.join('\n')));
    }

    try {
        const others = [...jobs.values()].filter(other => other !== job);
        job.outputPath = storage.commitOutput(partPath, job.outputPath, job.outputBaseName, others);
        job.outputFileName = path.basename(job.outputPath);
        unfinished.end(partPath);
    } catch (err) {
        // The encode itself worked, so keep the file and say where it is
        unfinished.end(partPath, true);
        console.error('[Output] Could not rename export:', err.message);
        return endJob(job, 'error', 'Error', `The export finished but could not be renamed. It is saved as ${partPath}`);
    }

    try { job.outputSize = fs.statSync(job.outputPath).size; } catch (e) { job.outputSize = 0; }
    job.outputInfo = await probeOutput(job.outputPath, job.outputFormat);
    job.progress = 100;
    endJob(job, 'done', 'Complete!');
}

/** What went wrong, in words for the user. FFmpeg's own message stays in errorDetail. */
function plainReason(message = '', { inputPath, outputFormat, joined }, lastLines) {
    const text = `${message}\n${lastLines}`;
    const blocked = processes.findProblem(text);
    if (blocked) return blocked;
    if (/no space left|not enough space|ENOSPC/i.test(text)) return 'The disk is full. Free some space or choose another export folder.';
    if (/permission denied|access is denied|EACCES|EPERM/i.test(text)) return 'Windows does not let VideoForge read the source file or write to the export folder.';
    const gone = joined?.find(file => !fs.existsSync(file.inputPath));
    if (gone) return `${gone.originalName} was moved or deleted.`;
    if (!fs.existsSync(inputPath)) return 'The source file was moved or deleted.';
    if (/does not contain any stream|matches no streams/i.test(text)) {
        return AUDIO_FORMATS.includes(outputFormat) ? 'This file has no sound to export.' : 'This file has no video to export.';
    }
    if (/invalid data found|moov atom not found|could not read the video|unknown format/i.test(text)) return 'The source file is damaged and cannot be read.';
    if (/^(ffmpeg|encoding|error)\b/i.test(message)) return 'FFmpeg could not finish this export. Try another format or the other encoder.';
    return message || 'The export failed.'; // already written for the user
}

function endJob(job, status, stage, error = null) {
    job.endTime = Date.now();
    job.conversionTime = job.startedAt ? ((job.endTime - job.startedAt) / 1000).toFixed(1) : '0';
    job.speed = job.eta = null;
    job.stage = stage;
    job.error = error;
    job.status = status; // last, because this makes the job available again
}

const markCancelled = (job) => endJob(job, 'cancelled', 'Cancelled');

function probeOutput(file, format) {
    return new Promise((resolve) => {
        ffmpeg.ffprobe(file, (err, metadata) => {
            if (err) return resolve(null);
            const vs = metadata.streams.find(s => s.codec_type === 'video');
            resolve({
                container: metadata.format.format_long_name || format,
                duration: metadata.format.duration ? parseFloat(metadata.format.duration).toFixed(2) : 'N/A',
                bitrate: metadata.format.bit_rate ? Math.round(parseInt(metadata.format.bit_rate) / 1000) : 'N/A',
                video: vs ? {
                    codec: vs.codec_long_name || vs.codec_name,
                    width: vs.width,
                    height: vs.height,
                } : null
            });
        });
    });
}

// ─── Cancel ─────────────────────────────────────────────────────────
const activeJobs = () => [...jobs.values()].filter(storage.isRunningOrQueued);

function cancelJob(job) {
    const wasWaiting = standardQueue.remove(job) || aiQueue.remove(job);
    if (wasWaiting) markCancelled(job);
    else control.cancel(job);
    return job.finished;
}

// Replies when the process has ended and its partial files are gone
app.post('/api/cancel/:id', async (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (!storage.isRunningOrQueued(job)) return res.status(409).json({ error: 'This job is not running' });
    await cancelJob(job);
    res.json({ status: job.status });
});

// ─── Export of an edited video ──────────────────────────────────────
/** A folder for the sound and the filters, and a watch, while a cut or a join is exported. */
async function withCutDir(job, { useAI, partPath }, work) {
    job.cutDir = path.join(aiUpscaler.TEMP_DIR, `cut-${storage.ownerTag()}`);
    const watch = control.watchStall(job, {
        what: 'export', limitMs: useAI ? control.limits.aiStallMs : control.limits.stallMs,
        size: () => fs.statSync(partPath, { throwIfNoEntry: false })?.size || 0,
    });
    try {
        fs.mkdirSync(job.cutDir, { recursive: true });
        job.stage = 'Reading the sound';
        await work({
            ffmpegPath: ffmpegBinary, dir: job.cutDir, watch,
            onEncoder(encoder) {
                job.stage = 'Encoding';
                job.encoder = LABELS[encoder] || null;
                job.progress = 0;
                job.speed = job.eta = null;
            },
            onProgress({ seconds, share, skipping }) {
                job.stage = skipping ? 'Reading to the next clip' : 'Encoding';
                showProgress(job, seconds, 100 * share);
                if (skipping) job.speed = null; // the page shows the text then, not a speed
            },
        });
    } finally {
        watch.end();
        storage.discardPart(job.cutDir);
        job.cutDir = null;
    }
}

/** Did any of these files change since they were counted? Throws. */
async function checkFiles(files) {
    for (const { file, map } of files.values()) {
        const own = file.original || file.inputPath;
        if (![own, file.inputPath].every(one => fs.existsSync(one))) throw new Error(`${file.originalName} was moved or deleted.`);
        if (await previewCopy.keyOf(own, ffmpegBinary) !== map.key) throw new Error(`${file.originalName} was changed after it was edited. Please import it again.`);
    }
}

/** What the export has to know about layers: { mixed, layersFor } for exportCut(), exportJoin() and the AI. Empty without any. */
function layerOptions(job, layers, common, options) {
    if (!layers) return {};
    const { project, files, texts, sounds, sound, hasPictures } = layers;
    const { fps } = project.output;
    const total = projects.totalFrames(project);
    const isOwnSound = sounds.every(({ main }) => main) && !projects.mainLayer(project).muted;
    // The clean up is the same for all clips. The size of a clip on top has nothing to do with the resolution.
    const clean = splitFilters(videoFilters({ ...options, format: 'mp4', resolution: 'source', colours: null }));
    const filters = options.useAI ? { perClip: [options.deinterlace && 'yadif=0:-1:0'].filter(Boolean), after: [] } : clean;
    return {
        ...(isOwnSound ? {} : { mixed: { format: sound, make: () => layerSound.mixSound(job, { sounds, files, fps, total, sound }, common) } }),
        ...(hasPictures ? { layersFor: (frame, boxes, more = {}) => layerExport.createLayers(job, { project, files, texts }, frame, boxes, { ...common, filters, ...more }) } : {}),
    };
}

/** An AI export of what aiCut() or aiJoin() prepared. */
const enhanceCut = (job, cut, { ai, gpuEncoders, format, settings, resolution, partPath, upscaleMode, aiModel, look }) => aiUpscaler.processVideoWithAI(job, {
    ai, ffmpegPath: ffmpegBinary, gpuEncoders, format, settings, resolution, scale: AI_SCALES[upscaleMode], model: aiModel, look, partPath, cut
});

async function runCut(job, { clips, map }, options) {
    const { useAI, gpuEncoders, format, settings, resolution, partPath, deinterlace, denoise, layers } = options;
    if (layers) await checkFiles(layers.files);
    if (await previewCopy.keyOf(job.inputPath, ffmpegBinary) !== map.key) throw new Error('The video was changed after it was edited. Please import it again.');
    await withCutDir(job, options, async (basic) => {
        const common = { ...basic, ...layerOptions(job, layers, basic, options) };
        if (useAI) {
            const cut = await cutExport.aiCut(job, map, clips, { ...common, deinterlace, denoise });
            common.watch.end(); // the AI export has its own
            return enhanceCut(job, cut, options);
        }
        const encoders = settings.vcodec === 'libx264'
            ? chooseEncoders(format, await longestSide(job.inputPath, resolution), gpuEncoders) : [settings.vcodec];
        return cutExport.exportCut(job, map, clips, { ...common, format, settings, encoders, filters: splitFilters(videoFilters(options)), partPath });
    });
}

/** Clips from different files, or one file in another ratio. */
async function runJoin(job, join, options) {
    const { useAI, gpuEncoders, format, settings, partPath, deinterlace, denoise, layers } = options;
    await checkFiles((layers || join).files);
    const { size } = join;
    await withCutDir(job, options, async (basic) => {
        const common = { ...basic, ...layerOptions(job, layers, basic, options) };
        const { sounds, sound, files, fps, frames: total } = join;
        if (sounds) common.mixed ??= { format: sound, make: () => layerSound.mixSound(job, { sounds, files, fps, total, sound }, basic) };
        if (useAI && join.isHidden) { // only clips on top can need the AI
            const { layersFor } = common;
            const enlarge = aiUpscaler.createEnlarger(job, {
                ai: options.ai, ffmpegPath: ffmpegBinary, scale: AI_SCALES[options.upscaleMode], model: options.aiModel, look: options.look,
                readers: cutExport.layerReaders(job, { ...common, deinterlace, denoise }),
            });
            common.layersFor = (frame, boxes) => layersFor(frame, boxes, { enlarge });
        } else if (useAI) {
            const cut = await cutJoin.aiJoin(job, join, { ...common, deinterlace, denoise });
            common.watch.end();
            return enhanceCut(job, cut, options);
        }
        const encoders = settings.vcodec === 'libx264' ? chooseEncoders(format, Math.max(size.width, size.height), gpuEncoders) : [settings.vcodec];
        // The size and the colours are set by the join itself
        const filters = format === 'gif' ? { last: ['fps=10', 'scale=480:-2:flags=lanczos', 'setsar=1'] } : splitFilters(videoFilters({ ...options, resolution: 'source', colours: null }));
        return cutJoin.exportJoin(job, join, { ...common, format, settings, encoders, filters, partPath });
    });
}

const NEIGHBOUR_FILTERS = /^(yadif|hqdn3d)/;
/** Filters that look at neighbouring frames run in every part on its own, with all in front of them. */
function splitFilters(filters) {
    const count = filters.findLastIndex(filter => NEIGHBOUR_FILTERS.test(filter)) + 1;
    return { perClip: filters.slice(0, count), after: filters.slice(count) };
}

// ─── Standard FFmpeg Pipeline ───────────────────────────────────────
async function runFFmpegPipeline(job, options) {
    const { format, resolution, settings, partPath } = options;
    let encoders = [settings.vcodec];
    if (settings.vcodec === 'libx264') {
        const maxSide = await longestSide(job.inputPath, resolution);
        encoders = chooseEncoders(format, maxSide, options.gpuEncoders);
    }

    job.stage = 'Reading the file';
    const watch = control.watchStall(job, { what: 'export', size: () => fs.statSync(partPath, { throwIfNoEntry: false })?.size || 0 });
    try {
        watch.allow(fs.statSync(job.inputPath, { throwIfNoEntry: false })?.size || 0); // a disc is read once from start to end
        const clock = await aiUpscaler.clockFix(job, ffmpegBinary);
        watch.allow(0);
        await encodeWithFallback(job, { ...options, clock, watch }, encoders);
    } finally {
        watch.end();
    }
}

async function encodeWithFallback(job, options, encoders) {
    const { partPath } = options;

    for (const [i, encoder] of encoders.entries()) {
        control.throwIfCancelled(job);
        job.encoder = LABELS[encoder] || null;
        try {
            return await runFFmpeg(job, options, encoder);
        } catch (err) {
            if (job.cancelRequested || job.stalled || i === encoders.length - 1) throw err;
            console.warn(`[Convert] ${encoder} failed, trying ${encoders[i + 1]}: ${err.message}`);
            storage.discardPart(partPath);
            job.progress = 0;
            job.speed = job.eta = null;
        }
    }
}

/** Longest side of the exported video. Infinity (so: CPU) if the source cannot be read. */
function longestSide(inputPath, resolution) {
    if (resolution !== 'source') return Math.max(...resolution.split('x').map(Number));
    return new Promise((resolve) => {
        ffmpeg.ffprobe(inputPath, (err, metadata) => {
            const video = err ? null : metadata.streams.find(s => s.codec_type === 'video');
            resolve(video ? Math.max(video.width, video.height) : Infinity);
        });
    });
}

/**
 * Old discs do not say which colours they use, and a player that guesses wrong shows them a bit off.
 * Returns the tags for the export of an SD video without any: { space, primaries, transfer, convert }.
 * convert: it becomes HD, where players expect BT.709. Null: the export keeps what the source says.
 */
async function missingColours(inputPath, resolution) {
    try {
        const [source, { format, space, primaries, transfer }] = await Promise.all([aiUpscaler.probeSource(inputPath), aiUpscaler.probeColours(inputPath)]);
        const isYuv = /^(yuv|nv)/.test(format);
        if (space || primaries || transfer || !isYuv || source.matrix !== 'bt601') return null;
        if (resolution !== 'source' && Number(resolution.split('x')[1]) >= 720) {
            return { space: 'bt709', primaries: 'bt709', transfer: 'bt709', convert: true };
        }
        const { height, fps } = source;
        const isPal = [288, 576].includes(height) || (![240, 480].includes(height) && [25, 50].includes(aiUpscaler.toNumber(fps)));
        const type = isPal ? 'bt470bg' : 'smpte170m';
        return { space: type, primaries: type, transfer: 'smpte170m', convert: false }; // BT.601 has one transfer for both
    } catch (e) {
        return null; // FFmpeg says what is wrong with the file
    }
}

/** Pictures of a GIF, or the filters of a video. Cut and uncut exports use the same ones. */
function videoFilters(options) {
    const { format, resolution, colours, upscale, upscaleMode } = options;
    if (format === 'gif') return ["fps=10,scale=480:'trunc(480/dar)':flags=lanczos,setsar=1"];
    const filters = [];

    // Deinterlacing filter for old VCD/DVD/VHS rips
    if (options.deinterlace) {
        filters.push('yadif=0:-1:0');
    }

    // Resolution scaling
    if (resolution !== 'source') {
        // 'dar' is the shape the video is shown in. DVD and VCD pixels are not
        // square, so using the stored width and height would distort them.
        const [w, h] = resolution.split('x');
        const convert = colours?.convert ? ':in_color_matrix=bt601:out_color_matrix=bt709' : '';
        filters.push(`scale='trunc(min(${w},${h}*dar)/2)*2':'trunc(min(${h},${w}/dar)/2)*2'${convert},setsar=1,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`);
    }

    // FFmpeg filters. 2x and 4x always use the AI pipeline.
    if (upscale) {
        if (upscaleMode === 'denoise') {
            filters.push('hqdn3d=4:3:6:4.5');
        }
        if (upscaleMode === 'sharpen' || options.sharpen) {
            filters.push('unsharp=5:5:1.5:5:5:0.5');
        }
    }
    if (colours) filters.push(`setparams=color_primaries=${colours.primaries}:color_trc=${colours.transfer}:colorspace=${colours.space}`);
    return filters;
}

/** encoded: seconds of the result that are done. percent can be missing. */
function showProgress(job, encoded, percent) {
    const elapsed = (Date.now() - job.startedAt) / 1000;
    if (encoded > 0) {
        const speed = encoded / elapsed;
        job.speed = `${speed.toFixed(speed < 10 ? 2 : 0)}x`;
    }
    if (percent > 0) {
        const pct = Math.min(percent, 99);
        job.progress = Math.round(pct);
        job.eta = Math.round(elapsed * (100 - pct) / pct);
    }
}

function runFFmpeg(job, options, encoder) {
    return new Promise((resolve, reject) => {
        const { format, settings, partPath, clock, watch } = options;

        // Build FFmpeg command
        let cmd = ffmpeg(job.inputPath).outputOptions('-y');

        // For .dat files, force MPEG input format
        if (job.inputExt === '.dat') {
            cmd = cmd.inputFormat('mpeg');
        }

        // Only for discs with a damaged clock
        if (clock) cmd = cmd.inputOptions(clock.input);
        if (clock?.audio && format !== 'gif') cmd = cmd.outputOptions(['-af', clock.audio]);
        const clockFilters = clock ? clock.video : [];

        // Handle Audio Extraction or GIF separately
        if (format === 'gif') {
            cmd = cmd
                .outputOptions(['-vf', [...clockFilters, ...videoFilters(options)].join(','), '-loop', '0'])
                .toFormat('gif');
        } else if (settings.vcodec === null) {
            // Audio extraction mode
            if (settings.acodec) cmd = cmd.audioCodec(settings.acodec);
            if (settings.extraArgs.length > 0) cmd = cmd.outputOptions(settings.extraArgs);
        } else {
            // Video codec
            cmd = cmd.videoCodec(encoder);

            // Audio codec
            cmd = cmd.audioCodec(settings.acodec);
            if (settings.audioBitrate && format !== '3gp') {
                cmd = cmd.audioBitrate(settings.audioBitrate);
            }

            // Quality options
            cmd = cmd.outputOptions(encoderOptions(encoder, format, settings));

            // Build video filter chain
            const vfFilters = [...clockFilters, ...videoFilters(options)];
            if (vfFilters.length > 0) {
                cmd = cmd.outputOptions(['-vf', vfFilters.join(',')]);
            }

            // Extra format-specific args
            if (settings.extraArgs.length > 0) {
                cmd = cmd.outputOptions(settings.extraArgs);
            }
        }

        job.stage = 'Encoding';
        control.trackCommand(job, cmd);

        cmd.on('progress', ({ percent, timemark, frames, targetSize }) => {
            watch.progress('encoded', `${frames} ${timemark} ${targetSize}`);
            const encoded = String(timemark).split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
            showProgress(job, encoded, percent);
        });
        cmd.on('end', () => resolve());
        cmd.on('error', (err, stdout, stderr) => reject(Object.assign(err, { output: stderr })));
        cmd.save(partPath);
    });
}


// ─── GET /api/jobs (State of every export, polled by the page) ──────
function describeJob(job) {
    const info = {
        status: job.status,
        fileName: job.originalName,
        progress: job.progress,
        stage: job.stage,
        elapsed: job.startedAt ? Math.round(((job.endTime || Date.now()) - job.startedAt) / 1000) : 0,
        speed: job.speed || null,
        eta: job.eta ?? null,
        encoder: job.encoder || null,
        warning: job.warning || null,
        error: job.error || null,
        errorDetail: job.errorDetail || null,
    };
    if (job.status === 'done') {
        info.conversionTime = job.conversionTime;
        info.outputPath = job.outputPath;
        info.outputFileName = job.outputFileName;
        info.outputSize = job.outputSize;
        info.outputInfo = job.outputInfo;
        info.damaged = job.damaged || []; // [{ from, to }] in seconds
    }
    return info;
}

app.get('/api/jobs', (req, res) => {
    const exported = [...jobs].filter(([, job]) => job.status !== 'uploaded');
    res.json(Object.fromEntries(exported.map(([id, job]) => [id, describeJob(job)])));
});

// ─── GET /api/download/:id ──────────────────────────────────────────
app.get('/api/download/:id', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });

    // Ensure output file exists, or locate on disk
    if (!job.outputPath || !fs.existsSync(job.outputPath)) {
        const searchDirs = [customOutputDir, OUTPUT_DIR].filter(Boolean);
        for (const dir of searchDirs) {
            try {
                if (fs.existsSync(dir)) {
                    const files = fs.readdirSync(dir);
                    const match = files.find(f => path.basename(f, path.extname(f)) === req.params.id);
                    if (match) {
                        job.outputPath = path.join(dir, match);
                        job.outputFileName = job.outputFileName || match;
                        job.status = 'done';
                        break;
                    }
                }
            } catch (e) { /* ignore */ }
        }
    }

    if (!job.outputPath || !fs.existsSync(job.outputPath)) {
        return res.status(404).json({ error: 'Output file not found' });
    }

    res.download(job.outputPath, job.outputFileName);
});

// ─── Error handling middleware ───────────────────────────────────────
app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ error: 'File too large. Maximum size: 4 GB' });
        }
        return res.status(400).json({ error: err.message });
    }
    if (err) {
        return res.status(400).json({ error: err.message });
    }
    next();
});

// ─── Cleanup old work files (every 30 minutes, never exports) ────────
const CLEANUP_MAX_AGE = 60 * 60 * 1000; // 1 hour

function cleanupOldFiles() {
    // Imported files waiting in the workspace are kept as well
    const inUse = [...jobs].filter(([, job]) => storage.isRunningOrQueued(job) || ['uploaded', 'cancelled'].includes(job.status));
    storage.cleanWorkDirs(WORK_DIRS, workFilesOf(inUse), CLEANUP_MAX_AGE);

    // Forget old failed jobs. Finished ones stay so their export can still be downloaded.
    for (const [id, job] of jobs) {
        if (job.status === 'error' && Date.now() - job.startTime > CLEANUP_MAX_AGE) jobs.delete(id);
    }
}


// ─── Start server ───────────────────────────────────────────────────
async function start(port = PORT, { token = null } = {}) {
    WORK_DIRS.forEach(d => fs.mkdirSync(d, { recursive: true }));
    processes.allow();
    await processes.stopLeftovers(); // before their files are looked at
    unfinished.load();
    const saved = settings.load().outputDir;
    if (saved && fs.existsSync(saved)) customOutputDir = saved; // not if the drive is gone
    const server = await listen(port, token);
    runStartupChecks(); // not awaited, so the app opens at once
    return server;
}

/**
 * Windows scans a new program before it runs for the first time. That takes seconds, and
 * spawn() stands still meanwhile, so do the first start in threads and not in the app.
 */
function startOnce(programs) {
    if (process.platform !== 'win32') return null;
    const code = "const { workerData } = require('worker_threads'); require('child_process').spawnSync(workerData, ['-h'], { stdio: 'ignore', windowsHide: true, timeout: 60000 });";
    return Promise.all(programs.filter(Boolean).map(workerData => new Promise((resolve) => {
        new Worker(code, { eval: true, workerData }).on('error', resolve).on('exit', resolve);
    })));
}

async function runStartupChecks() {
    const started = startOnce([ffmpegBinary, ffprobeBinary, aiUpscaler.findUpscaler()]);
    checkEncoders(started); // before the wait, so an export that starts now waits for the result
    await started;
    if (shuttingDown) return;
    checkAI();
    ffmpegFound = await checkFFmpeg();
}

async function checkEncoders(started) {
    encoders = null;
    encoderCheck = Promise.resolve(started).then(() => (shuttingDown ? [] : findWorkingEncoders(ffmpegBinary)));
    encoders = await encoderCheck;
    console.log(`[Startup] GPU encoders: ${encoders.join(', ') || 'none, using the CPU'}`);
}

function listen(port, token) {
    return new Promise((resolve, reject) => {
        // This computer only, never the network
        const server = app.listen(port, '127.0.0.1', () => {
            access.port = server.address().port;
            access.token = token;
            httpServer = server;
            storage.removeLeftovers([aiUpscaler.TEMP_DIR, PREVIEW_DIR]); // of a crash
            // Only the instance that owns the port may clean the shared work folders
            setInterval(cleanupOldFiles, 30 * 60 * 1000).unref();
            const actualPort = server.address().port;
            console.log(`\n🎬 VideoForge server running at http://localhost:${actualPort}\n`);
            resolve(server);
        });

        server.on('error', (err) => {
            console.error(err.code === 'EADDRINUSE' ? `Port ${port} is already in use.` : `Server error: ${err.message}`);
            reject(err);
        });
    });
}

// ─── Stop everything (app quit) ─────────────────────────────────────
let httpServer = null;
let shuttingDown = false;

async function shutdown() {
    shuttingDown = true;
    const stopped = [...activeJobs().map(cancelJob), ...[...jobs.values()].map(cancelEdit)];
    control.cancelAll(); // previews
    // Also what no job knows about, such as an FFprobe. A job that waits for it can end then.
    const [left] = await Promise.all([processes.stopAll(), ...stopped]);
    if (left.length) console.error(`[Quit] Still running: ${left.join(', ')}`);
    if (httpServer) {
        httpServer.close();
        httpServer.closeAllConnections();
    }
}

if (require.main === module) {
    start().catch(() => process.exit(1));
}

module.exports = { app, start, shutdown, importFile, activeJobs, jobs, cleanupOldFiles, unfinished, ALLOWED_EXTS };

