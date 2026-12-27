/**
 * storage.js - Rules that keep user files safe.
 *
 *   - Cleanup only looks inside the app-owned work folders it is given.
 *   - Cleanup skips everything that belongs to a protected job.
 *   - Exports never replace an existing file.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const isRunningOrQueued = (job) => job.status === 'converting' || job.status === 'queued';

// Windows and macOS treat Video.mp4 and video.mp4 as the same file
const pathKey = (p) => path.resolve(p).toLowerCase();

// Resolve links, even when the last folders do not exist yet
function realPath(p) {
    const resolved = path.resolve(p);
    try {
        return fs.realpathSync.native(resolved);
    } catch (e) {
        const parent = path.dirname(resolved);
        return parent === resolved ? resolved : path.join(realPath(parent), path.basename(resolved));
    }
}

function isInside(child, parent) {
    const c = pathKey(realPath(child));
    const p = pathKey(realPath(parent));
    return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

// ─── Cleanup ────────────────────────────────────────────────────────
function sizeOf(target) {
    try {
        const stat = fs.lstatSync(target);
        if (!stat.isDirectory()) return stat.size;
        return fs.readdirSync(target).reduce((sum, name) => sum + sizeOf(path.join(target, name)), 0);
    } catch (e) {
        return 0;
    }
}

/** Everything directly inside the work folders, without the protected paths. */
function cleanable(workDirs, protectedPaths) {
    const keep = new Set(protectedPaths.map(pathKey));
    return workDirs.flatMap((dir) => {
        try {
            return fs.readdirSync(dir).map(name => path.join(dir, name)).filter(file => !keep.has(pathKey(file)));
        } catch (e) {
            return [];
        }
    });
}

/**
 * Delete entries directly inside the given work folders.
 * protectedPaths: files or folders to keep. maxAgeMs: 0 deletes any age.
 */
function cleanWorkDirs(workDirs, protectedPaths, maxAgeMs = 0) {
    const result = { freedBytes: 0, fileCount: 0 };
    for (const fullPath of cleanable(workDirs, protectedPaths)) {
        try {
            if (maxAgeMs > 0 && Date.now() - fs.lstatSync(fullPath).mtimeMs <= maxAgeMs) continue;
            const size = sizeOf(fullPath);
            fs.rmSync(fullPath, { recursive: true, force: true });
            result.freedBytes += size;
            result.fileCount++;
        } catch (e) { /* locked file, try again next time */ }
    }
    return result;
}

/** Bytes that cleanWorkDirs would free. */
const cleanableSize = (workDirs, protectedPaths) => cleanable(workDirs, protectedPaths).reduce((sum, file) => sum + sizeOf(file), 0);

// ─── Temporary files that show their owner ──────────────────────────
/** Part of a name: the process that writes the file, and something unique. */
const ownerTag = () => `${process.pid}-${randomUUID().slice(0, 8)}`;
const OWNED = /(?:^cut-|\.)(\d+)-[0-9a-f]{8}(?:$|\.part\.)/;

function isRunning(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

/** At the start: delete what a crashed VideoForge left behind, but nothing of one that still runs. */
function removeLeftovers(dirs) {
    const startOfPc = Date.now() - os.uptime() * 1000;
    let count = 0;
    for (const file of cleanable(dirs, [])) {
        const pid = Number(path.basename(file).match(OWNED)?.[1]);
        try {
            if (!pid || (pid !== process.pid && isRunning(pid) && fs.lstatSync(file).mtimeMs > startOfPc)) continue;
            fs.rmSync(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
            count++;
        } catch (e) { /* locked file, the regular cleanup tries again */ }
    }
    return count;
}

// ─── Write without risk ─────────────────────────────────────────────
/** Write a new file next to another one, complete and on the disk. Returns its path. */
function writeTemp(file, text) {
    const temp = `${file}.${ownerTag()}.tmp`;
    try {
        const handle = fs.openSync(temp, 'wx');
        try {
            const data = Buffer.from(text);
            for (let at = 0; at < data.length;) at += fs.writeSync(handle, data, at);
            fs.fsyncSync(handle);
        } finally {
            fs.closeSync(handle);
        }
        return temp;
    } catch (e) {
        fs.rmSync(temp, { force: true });
        throw e;
    }
}

/** Replace a file in one step. If anything goes wrong, the old one is still there. */
function writeSafely(file, text) {
    const temp = writeTemp(file, text);
    for (let tries = 5; ; tries--) {
        try {
            return fs.renameSync(temp, file);
        } catch (e) {
            // A virus scanner can hold the old file for a moment
            if (tries > 1 && ['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
                continue;
            }
            fs.rmSync(temp, { force: true });
            throw e;
        }
    }
}

/** Why a file could not be written, in words for the user. */
function plainError({ code, message }) {
    if (code === 'ENOSPC') return 'The disk is full.';
    if (['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(code)) return 'Windows does not allow writing there. The folder or the file may be read-only.';
    if (['ENOENT', 'ENODEV', 'ENXIO'].includes(code)) return 'The folder is not there any more.';
    return message;
}

const freeSpace = (dir) => {
    const { bavail, bsize } = fs.statfsSync(dir);
    return bavail * bsize;
};
const gigabytes = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;

// ─── Export names ───────────────────────────────────────────────────
function nameAt(dir, baseName, ext, n) {
    return path.join(dir, `${baseName}${n ? `_${n}` : ''}${ext}`);
}

/** First name that is not on disk and not reserved by another running or queued job. */
function pickOutputPath(dir, baseName, ext, jobs) {
    const reserved = new Set();
    for (const job of jobs) {
        if (isRunningOrQueued(job) && job.outputPath) reserved.add(pathKey(job.outputPath));
    }
    for (let n = 0; ; n++) {
        const candidate = nameAt(dir, baseName, ext, n);
        if (!reserved.has(pathKey(candidate)) && !fs.existsSync(candidate)) return candidate;
    }
}

/** Encoders write here first. The extension stays last so FFmpeg knows the format. */
function partPathFor(outputPath, jobId) {
    const { dir, name, ext } = path.parse(outputPath);
    return path.join(dir, `${name}.${jobId}.part${ext}`);
}

/**
 * Move a finished .part file to its final name and return that name.
 * The 'wx' flag creates the name only if it is free, so a file that appeared
 * during the encode is kept and this export gets the next number.
 */
function commitOutput(partPath, outputPath, baseName, otherJobs) {
    const { dir, ext } = path.parse(outputPath);
    let target = outputPath;

    for (;;) {
        try {
            fs.closeSync(fs.openSync(target, 'wx'));
            break;
        } catch (e) {
            if (e.code !== 'EEXIST') throw e;
            target = pickOutputPath(dir, baseName, ext, otherJobs);
        }
    }
    try {
        fs.renameSync(partPath, target);
    } catch (e) {
        fs.rmSync(target, { force: true }); // our own empty placeholder
        throw e;
    }
    return target;
}

function discardPart(partPath) {
    try {
        // Retries only work together with 'recursive'
        fs.rmSync(partPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
        console.warn(`[Output] Could not remove partial file: ${e.message}`);
    }
}

module.exports = {
    isRunningOrQueued, isInside, cleanWorkDirs, cleanableSize,
    pickOutputPath, partPathFor, commitOutput, discardPart, ownerTag, isRunning, removeLeftovers, writeTemp, writeSafely, plainError, freeSpace, gigabytes,
};
