const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const ffmpeg = require('fluent-ffmpeg');
const aiUpscaler = require('./ai-upscaler');
const paths = require('./paths');
const storage = require('./storage');
const control = require('./job-control');
const { createGuard } = require('./security');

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
WORK_DIRS.forEach(d => fs.mkdirSync(d, { recursive: true }));

// Automatically detect and set bundled FFmpeg/FFprobe binaries if available
function configureBundledFFmpeg() {
    const candidateDirs = [];
    if (process.resourcesPath) candidateDirs.push(path.join(process.resourcesPath, 'tools'));
    if (process.env.PORTABLE_EXECUTABLE_DIR) candidateDirs.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'tools'));
    candidateDirs.push(path.join(__dirname, 'tools'));
    candidateDirs.push(path.join(process.cwd(), 'tools'));

    const ffmpegExe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
    const ffprobeExe = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';

    for (const dir of candidateDirs) {
        if (!fs.existsSync(dir)) continue;
        const ffmpegPath = path.join(dir, ffmpegExe);
        const ffprobePath = path.join(dir, ffprobeExe);
        if (fs.existsSync(ffmpegPath)) {
            ffmpeg.setFfmpegPath(ffmpegPath);
            console.log(`[FFmpeg Setup] Using bundled FFmpeg binary: "${ffmpegPath}"`);
        }
        if (fs.existsSync(ffprobePath)) {
            ffmpeg.setFfprobePath(ffprobePath);
            console.log(`[FFmpeg Setup] Using bundled FFprobe binary: "${ffprobePath}"`);
        }
        if (fs.existsSync(ffmpegPath)) break;
    }
}
configureBundledFFmpeg();

// AI availability status (set at startup)
let aiStatus = { available: false, path: null };

// Middleware
const access = { port: null, token: null }; // set in start()
app.use(createGuard(access));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Multer config
const uploadStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
        const id = uuidv4();
        const ext = path.extname(file.originalname);
        cb(null, id + ext);
    }
});

const ALLOWED_EXTS = ['.dat', '.mp4', '.avi', '.mkv', '.mov', '.flv', '.webm', '.mpeg', '.mpg', '.3gp', '.vob', '.mp3', '.wav', '.aac', '.flac'];

const upload = multer({
    storage: uploadStorage,
    limits: { fileSize: 4 * 1024 * 1024 * 1024 }, // 4 GB
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (!ALLOWED_EXTS.includes(ext)) {
            return cb(new Error(`Unsupported format: ${ext}. Supported: ${ALLOWED_EXTS.join(', ')}`));
        }

        // Validate basic MIME type prefix if present
        if (file.mimetype) {
            const isVideo = file.mimetype.startsWith('video/');
            const isAudio = file.mimetype.startsWith('audio/');
            const isOctet = file.mimetype === 'application/octet-stream'; // Common for .dat / raw formats
            if (!isVideo && !isAudio && !isOctet) {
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
        path.join(aiUpscaler.TEMP_DIR, aiUpscaler.getTempJobId(job.inputPath)),
        path.join(aiUpscaler.TEMP_DIR, `preview_${id}.mp4`),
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

// ─── POST /api/upload ───────────────────────────────────────────────
app.post('/api/upload', upload.single('video'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }
    const fileId = path.basename(req.file.filename, path.extname(req.file.filename));
    const ext = path.extname(req.file.originalname).toLowerCase();

    jobs.set(fileId, {
        originalName: req.file.originalname,
        inputPath: req.file.path,
        inputExt: ext,
        status: 'uploaded',
        progress: 0,
        stage: '',
    });

    res.json({
        id: fileId,
        originalName: req.file.originalname,
        size: req.file.size,
        ext
    });
});

// ─── GET /api/stream/:id ────────────────────────────────────────────
// Stream the uploaded file back for video preview in the browser
app.get('/api/stream/:id', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });

    const filePath = job.inputPath;
    if (!fs.existsSync(filePath)) {
        return res.status(404).json({ error: 'File not found on disk' });
    }

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    // Determine MIME type
    const extToMime = {
        '.mp4': 'video/mp4',
        '.avi': 'video/x-msvideo',
        '.mkv': 'video/x-matroska',
        '.mov': 'video/quicktime',
        '.webm': 'video/webm',
        '.flv': 'video/x-flv',
        '.mpeg': 'video/mpeg',
        '.mpg': 'video/mpeg',
        '.3gp': 'video/3gpp',
        '.dat': 'video/mpeg',
    };
    const mime = extToMime[job.inputExt] || 'video/mp4';

    if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
        const chunkSize = end - start + 1;

        const file = fs.createReadStream(filePath, { start, end });
        const head = {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunkSize,
            'Content-Type': mime,
        };

        res.writeHead(206, head);
        file.pipe(res);
    } else {
        const head = {
            'Content-Length': fileSize,
            'Content-Type': mime,
        };
        res.writeHead(200, head);
        fs.createReadStream(filePath).pipe(res);
    }
});

// ─── GET /api/stream/:id (Stream original file with HTTP Range support for seeking) ───
app.get('/api/stream/:id', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });

    const filePath = job.inputPath;
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Source file missing' });

    const stat = fs.statSync(filePath);
    const fileSize = stat.size;
    const range = req.headers.range;

    // Determine MIME type
    const extToMime = {
        '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
        '.avi': 'video/x-msvideo', '.mov': 'video/quicktime', '.flv': 'video/x-flv',
        '.mpeg': 'video/mpeg', '.mpg': 'video/mpeg', '.3gp': 'video/3gpp',
        '.vob': 'video/mpeg', '.dat': 'video/mpeg'
    };
    const mime = extToMime[job.inputExt] || 'application/octet-stream';

    if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = parseInt(parts[0], 10);
        const end = parts[1] ? parseInt(parts[1], 10) : fileSize - 1;
        const chunkSize = end - start + 1;

        res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${fileSize}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunkSize,
            'Content-Type': mime,
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
        res.writeHead(200, {
            'Content-Length': fileSize,
            'Content-Type': mime,
            'Accept-Ranges': 'bytes',
        });
        fs.createReadStream(filePath).pipe(res);
    }
});

// ─── GET /api/preview/:id (Full-duration H.264 preview for legacy .DAT / .VOB / .AVI) ───
app.get('/api/preview/:id', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });

    // For standard web MP4/WebM files, stream the original file directly with Range support
    if (job.inputExt === '.mp4' || job.inputExt === '.webm') {
        return res.redirect(`/api/stream/${req.params.id}`);
    }

    const tempDir = aiUpscaler.TEMP_DIR || path.join(__dirname, 'temp');
    if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

    const previewPath = path.join(tempDir, `preview_${req.params.id}.mp4`);

    // If preview MP4 already exists, serve directly
    if (fs.existsSync(previewPath)) {
        return res.sendFile(previewPath);
    }

    // For legacy formats (.dat, .vob, .avi, .flv, .3gp, .mpeg), generate a full-duration H.264 MP4 preview
    console.log(`[Preview] Generating full-duration preview for legacy asset ${req.params.id} (${job.inputExt})...`);

    let cmd = ffmpeg(job.inputPath);
    if (job.inputExt === '.dat') {
        cmd = cmd.inputFormat('mpeg');
    }

    // Tracked so it is stopped when the app quits
    control.trackCommand({}, cmd);
    cmd.outputOptions([
        '-vf', 'scale=640:-2:flags=fast_bilinear',
        '-c:v', 'libx264',
        '-preset', 'ultrafast',
        '-crf', '28',
        '-pix_fmt', 'yuv420p',
        '-c:a', 'aac',
        '-b:a', '96k',
        '-movflags', '+faststart'
    ])
        .output(previewPath)
        .on('end', () => {
            console.log(`[Preview] Full-duration MP4 preview generated: ${previewPath}`);
            res.sendFile(previewPath);
        })
        .on('error', (err) => {
            console.error('[Preview] Preview generation error, falling back to direct stream:', err.message);
            storage.discardPart(previewPath);
            res.redirect(`/api/stream/${req.params.id}`);
        })
        .run();
});

// ─── POST /api/clear-cache (Free uploads and temp files, never exports) ───
app.post('/api/clear-cache', (req, res) => {
    const active = [...jobs].filter(([, job]) => storage.isRunningOrQueued(job));
    const { freedBytes, fileCount } = storage.cleanWorkDirs(WORK_DIRS, workFilesOf(active));

    // Keep active jobs, and finished ones so their export can still be downloaded
    for (const [id, job] of jobs) {
        if (!storage.isRunningOrQueued(job) && job.status !== 'done') jobs.delete(id);
    }

    console.log(`[Cache] Cleared ${fileCount} files/folders, freed ${freedBytes} bytes`);
    res.json({ message: 'Cache cleared successfully', freedBytes, fileCount });
});

// ─── GET /api/probe/:id ─────────────────────────────────────────────
app.get('/api/probe/:id', (req, res) => {
    const job = getOrCreateJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'File not found' });

    const inputPath = job.inputPath;

    ffmpeg.ffprobe(inputPath, (err, metadata) => {
        if (err) {
            console.error(`[ProbeError] Failed to probe file ${req.params.id}:`, err.message);
            return res.status(500).json({ error: 'Failed to analyze video file metadata.' });
        }

        const videoStream = metadata.streams.find(s => s.codec_type === 'video');
        const audioStream = metadata.streams.find(s => s.codec_type === 'audio');

        // Safe FPS parser (replaces dangerous eval)
        function parseFps(fpsStr) {
            if (!fpsStr) return 'N/A';
            try {
                const parts = fpsStr.split('/');
                if (parts.length === 2) {
                    const num = parseInt(parts[0], 10);
                    const den = parseInt(parts[1], 10);
                    if (den > 0) return (num / den).toFixed(2);
                }
                const val = parseFloat(fpsStr);
                return isNaN(val) ? 'N/A' : val.toFixed(2);
            } catch (e) {
                return 'N/A';
            }
        }

        const info = {
            container: metadata.format.format_long_name || metadata.format.format_name || 'Unknown',
            duration: metadata.format.duration ? parseFloat(metadata.format.duration).toFixed(2) : 'N/A',
            bitrate: metadata.format.bit_rate ? Math.round(parseInt(metadata.format.bit_rate) / 1000) : 'N/A',
            size: metadata.format.size ? parseInt(metadata.format.size) : 0,
            video: videoStream ? {
                codec: videoStream.codec_long_name || videoStream.codec_name || 'Unknown',
                codecShort: videoStream.codec_name || 'Unknown',
                width: videoStream.width || 0,
                height: videoStream.height || 0,
                fps: parseFps(videoStream.r_frame_rate),
                pixelFormat: videoStream.pix_fmt || 'Unknown'
            } : null,
            audio: audioStream ? {
                codec: audioStream.codec_long_name || audioStream.codec_name || 'Unknown',
                codecShort: audioStream.codec_name || 'Unknown',
                sampleRate: audioStream.sample_rate || 'N/A',
                channels: audioStream.channels || 0
            } : null,
        };

        job.probeInfo = info;
        res.json(info);
    });
});

// ─── GET /api/ai-status ─────────────────────────────────────────────
app.get('/api/ai-status', async (req, res) => {
    aiStatus = await aiUpscaler.checkAIAvailability();
    res.json(aiStatus);
});

// ─── Codec/format mappings ──────────────────────────────────────────
function getCodecSettings(format, quality) {
    const qualityMap = {
        high: { crf: 18, vp9Crf: 25, mpegQ: 2, audioBitrate: '192k', preset: 'medium' },
        medium: { crf: 23, vp9Crf: 31, mpegQ: 5, audioBitrate: '128k', preset: 'fast' },
        low: { crf: 28, vp9Crf: 38, mpegQ: 8, audioBitrate: '96k', preset: 'veryfast' },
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
const isWorkFolder = (dir) => WORK_DIRS.some(workDir => storage.isInside(dir, workDir));

// Check that exports can be saved in a folder. Returns the full path or throws.
function prepareOutputDir(dir) {
    const resolved = path.resolve(String(dir));
    if (isWorkFolder(resolved)) throw new Error(WORK_FOLDER_ERROR);
    try {
        fs.mkdirSync(resolved, { recursive: true });
        const testFile = path.join(resolved, `.videoforge-${uuidv4()}`);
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
const VALID_QUALITIES = ['high', 'medium', 'low'];
const VALID_RESOLUTIONS = ['source', '3840x2160', '2560x1440', '1920x1080', '1280x720', '854x480'];
const AI_MODES = ['2x', '4x', 'ai-enhance'];
const VALID_UPSCALE_MODES = ['2x', '4x', 'ai-enhance', 'denoise', 'sharpen'];

function sanitizeFilename(name, fallback) {
    if (!name || typeof name !== 'string') return fallback;
    let clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
    clean = clean.replace(/^[.\s]+|[.\s]+$/g, '');
    return clean || fallback;
}

app.post('/api/convert', (req, res) => {
    if (shuttingDown) return res.status(503).json({ error: 'VideoForge is closing' });

    const {
        id,
        format = 'mp4',
        outputName = null,
        resolution = 'source',
        quality = 'medium',
        upscale = false,
        upscaleMode = '2x',
        aiUpscale = false,
        deinterlace = false,
        outputDir = null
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

    const job = getOrCreateJob(id);
    if (!job) return res.status(404).json({ error: 'File not found' });
    if (job.status === 'converting' || job.status === 'queued') {
        return res.status(409).json({ error: 'Conversion already in progress or queued' });
    }
    if (!fs.existsSync(job.inputPath)) {
        return res.status(404).json({ error: 'The imported file is no longer available. Please import it again.' });
    }

    // Without AI, refuse the request. A plain resize must never pass as AI.
    const useAI = (upscale || aiUpscale) && AI_MODES.includes(upscaleMode);
    if (useAI && !aiStatus.available) {
        return res.status(409).json({ error: aiStatus.warning || 'AI not installed' });
    }

    const settings = getCodecSettings(format, quality);
    const defaultBaseName = path.basename(job.originalName, path.extname(job.originalName));
    const finalBaseName = sanitizeFilename(outputName, defaultBaseName);

    let effectiveOutputDir;
    try {
        effectiveOutputDir = prepareOutputDir(outputDir || customOutputDir || OUTPUT_DIR);
    } catch (e) {
        return res.status(400).json({ error: e.message });
    }

    // Never reuse a name that is on disk or reserved by another job
    const outputPath = storage.pickOutputPath(effectiveOutputDir, finalBaseName, settings.ext, jobs.values());
    const outputFileName = path.basename(outputPath);
    const partPath = storage.partPathFor(outputPath, id);

    job.status = 'queued';
    job.progress = 0;
    job.stage = 'Queued';
    job.warning = job.error = job.speed = job.eta = null;
    job.startedAt = job.endTime = null;
    job.cancelRequested = false;
    job.outputPath = outputPath;
    job.outputFileName = outputFileName;
    job.outputBaseName = finalBaseName;
    job.outputFormat = format;
    job.startTime = Date.now();

    console.log(`[Convert] Queued ${useAI ? 'AI' : 'FFmpeg'} job ${id}: ${outputPath}`);
    const queue = useAI ? aiQueue : standardQueue;
    job.finished = queue.add(job, () => runJob(job, partPath, () => useAI
        ? aiUpscaler.processVideoWithAI(job, {
            inputPath: job.inputPath,
            outputPath: partPath,
            format,
            quality,
            scale: upscaleMode === 'ai-enhance' ? '4x' : upscaleMode,
            formatSettings: settings
        })
        : runFFmpegPipeline(job, { format, resolution, upscale, upscaleMode, deinterlace, settings, partPath })
    ));

    res.json({ message: 'Conversion started', outputFileName });
});

// ─── Run one job from start to finish. Never throws. ────────────────
async function runJob(job, partPath, encode) {
    job.status = 'converting';
    job.stage = 'Starting';
    job.startedAt = Date.now();
    try {
        await encode();
        control.throwIfCancelled(job);
    } catch (err) {
        storage.discardPart(partPath);
        if (job.cancelRequested) return markCancelled(job);
        console.error('[Convert] Job failed:', err.message);
        return endJob(job, 'error', 'Error', err.message || 'Video processing failed during encoding.');
    }

    try {
        const others = [...jobs.values()].filter(other => other !== job);
        job.outputPath = storage.commitOutput(partPath, job.outputPath, job.outputBaseName, others);
        job.outputFileName = path.basename(job.outputPath);
    } catch (err) {
        // The encode itself worked, so keep the file and say where it is
        console.error('[Output] Could not rename export:', err.message);
        return endJob(job, 'error', 'Error', `The export finished but could not be renamed. It is saved as ${partPath}`);
    }

    try { job.outputSize = fs.statSync(job.outputPath).size; } catch (e) { job.outputSize = 0; }
    job.outputInfo = await probeOutput(job.outputPath, job.outputFormat);
    job.progress = 100;
    endJob(job, 'done', 'Complete!');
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

// ─── Standard FFmpeg Pipeline ───────────────────────────────────────
function runFFmpegPipeline(job, options) {
    return new Promise((resolve, reject) => {
        const { format, resolution, upscale, upscaleMode, settings, partPath } = options;

        // Build FFmpeg command
        let cmd = ffmpeg(job.inputPath).outputOptions('-y');

        // For .dat files, force MPEG input format
        if (job.inputExt === '.dat') {
            cmd = cmd.inputFormat('mpeg');
        }

        // Handle Audio Extraction or GIF separately
        if (format === 'gif') {
            cmd = cmd
                .outputOptions(['-vf', 'fps=10,scale=480:-1:flags=lanczos', '-loop', '0'])
                .toFormat('gif');
        } else if (settings.vcodec === null) {
            // Audio extraction mode
            if (settings.acodec) cmd = cmd.audioCodec(settings.acodec);
            if (settings.extraArgs.length > 0) cmd = cmd.outputOptions(settings.extraArgs);
        } else {
            // Video codec
            cmd = cmd.videoCodec(settings.vcodec);

            // Audio codec
            cmd = cmd.audioCodec(settings.acodec);
            if (settings.audioBitrate && format !== '3gp') {
                cmd = cmd.audioBitrate(settings.audioBitrate);
            }

            // Quality options
            if (settings.vcodec === 'libx264' || settings.vcodec === 'libx265') {
                cmd = cmd.outputOptions([`-crf`, `${settings.crf}`, `-preset`, `${settings.preset || 'medium'}`]);
            } else if (settings.vcodec === 'libvpx-vp9') {
                cmd = cmd.outputOptions([`-crf`, `${settings.vp9Crf || 31}`, '-b:v', '0']);
            } else if (settings.vcodec === 'mpeg2video') {
                cmd = cmd.outputOptions([`-q:v`, `${settings.mpegQ || 5}`]);
            }

            // Build video filter chain
            const vfFilters = [];

            // Deinterlacing filter for old VCD/DVD/VHS rips
            if (options.deinterlace) {
                vfFilters.push('yadif=0:-1:0');
            }

            // Resolution scaling
            if (resolution !== 'source') {
                const [w, h] = resolution.split('x');
                vfFilters.push(`scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`);
            }

            // FFmpeg filters. 2x, 4x and AI Enhance always use the AI pipeline.
            if (upscale) {
                if (upscaleMode === 'denoise') {
                    vfFilters.push('hqdn3d=4:3:6:4.5');
                }
                if (upscaleMode === 'sharpen') {
                    vfFilters.push('unsharp=5:5:1.5:5:5:0.5');
                }
            }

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

        cmd.on('progress', ({ percent, timemark }) => {
            const elapsed = (Date.now() - job.startedAt) / 1000;
            const encoded = String(timemark).split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
            if (encoded > 0) {
                const speed = encoded / elapsed;
                job.speed = `${speed.toFixed(speed < 10 ? 2 : 0)}x`;
            }
            if (percent > 0) {
                const pct = Math.min(percent, 99);
                job.progress = Math.round(pct);
                job.eta = Math.round(elapsed * (100 - pct) / pct);
            }
        });
        cmd.on('end', () => resolve());
        cmd.on('error', reject);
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
        warning: job.warning || null,
        error: job.error || null,
    };
    if (job.status === 'done') {
        info.conversionTime = job.conversionTime;
        info.outputPath = job.outputPath;
        info.outputFileName = job.outputFileName;
        info.outputSize = job.outputSize;
        info.outputInfo = job.outputInfo;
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
    await checkFFmpeg();

    // Check AI tool availability
    aiStatus = await aiUpscaler.checkAIAvailability();
    if (aiStatus.available) {
        const gpuName = aiStatus.gpu ? aiStatus.gpu.name : 'Default GPU';
        console.log(`✅ Real-ESRGAN detected at: ${aiStatus.path}`);
        console.log(`🚀 GPU Acceleration Enabled: "${gpuName}"`);
    } else {
        console.log(`⚠️  AI upscaling disabled. ${aiStatus.warning}`);
    }

    return new Promise((resolve, reject) => {
        // This computer only, never the network
        const server = app.listen(port, '127.0.0.1', () => {
            access.port = server.address().port;
            access.token = token;
            httpServer = server;
            // Only the instance that owns the port may clean the shared work folders
            setInterval(cleanupOldFiles, 30 * 60 * 1000).unref();
            const actualPort = server.address().port;
            console.log(`\n🎬 VideoForge server running at http://localhost:${actualPort}\n`);
            resolve(server);
        });

        server.on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                console.error(`\n❌ Port ${port} is already in use.`);
                console.error(`   Either stop the other process or use a different port.`);
            } else {
                console.error('Server error:', err);
            }
            reject(err);
        });
    });
}

// ─── Stop everything (app quit) ─────────────────────────────────────
let httpServer = null;
let shuttingDown = false;

async function shutdown() {
    shuttingDown = true;
    const stopped = activeJobs().map(cancelJob);
    control.cancelAll(); // previews
    await Promise.all(stopped);
    if (httpServer) {
        httpServer.close();
        httpServer.closeAllConnections();
    }
}

if (require.main === module) {
    start().catch(() => process.exit(1));
}

module.exports = { app, start, shutdown, activeJobs, jobs, cleanupOldFiles };

