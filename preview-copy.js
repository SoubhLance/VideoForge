/**
 * preview-copy.js - Makes a file ready for editing: counts its pictures, and decides what the
 * player shows.
 *
 * The original plays directly only if it was read from start to end and everything about it is
 * proven to fit (see whyCopy). Every other file gets a small copy with the same numbers.
 * The copies are in one folder of the app, and only files with our own names are deleted there.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
const control = require('./job-control');
const storage = require('./storage');
const { run, lastError, DamageLog } = require('./ai-upscaler');
const { directPlayType, previewSize } = require('./preview');
const { saveSound, soundInput } = require('./cut-sound');
const { LOSSLESS_DAMAGE, describe, inputArgs, grid, readBoth, isProblem, numberingVersion } = require('./frame-map');

const VIDEO_RATE = 4e6; // most bits per second of a copy
const SOUND_RATE = 128e3;
const limits = { totalBytes: 20e9, reserveBytes: 2e9, checkMs: 2000 }; // changed by the tests
const OUR_FILE = /^[0-9a-f]{32}(\.small)?(\.\d+-[0-9a-f]{8}\.part)?\.(mp4|json|pcm|png)$/; // png: see image-copy.js

// ─── The folder ─────────────────────────────────────────────────────
/** Our files, oldest first. A link is never followed, and other files are not ours to delete. */
function listFiles(dir) {
    if (!fs.existsSync(dir) || fs.lstatSync(dir).isSymbolicLink()) return [];
    return fs.readdirSync(dir).filter(name => OUR_FILE.test(name)).flatMap((name) => {
        try {
            const stat = fs.lstatSync(path.join(dir, name));
            return stat.isFile() ? [{ name, key: name.slice(0, 32), size: stat.size, usedAt: stat.mtimeMs }] : [];
        } catch (e) {
            return []; // deleted a moment ago
        }
    }).sort((a, b) => a.usedAt - b.usedAt);
}

const totalSize = (files) => files.reduce((sum, { size }) => sum + size, 0);

const isPart = ({ name }) => name.includes('.part.'); // still being written, or left by a crash and deleted at the next start

/** Delete copies, but not those of the given keys. Returns { freedBytes, fileCount }. */
function removeCopies(dir, keepKeys, enough = () => false) {
    const result = { freedBytes: 0, fileCount: 0 };
    for (const { name, key, size } of listFiles(dir).filter(file => !isPart(file))) {
        if (enough()) break;
        if (keepKeys.includes(key)) continue;
        try {
            fs.unlinkSync(path.join(dir, name));
            result.freedBytes += size;
            result.fileCount++;
        } catch (e) { /* open in another program, try again next time */ }
    }
    return result;
}

const copiesSize = (dir, keepKeys) => totalSize(listFiles(dir).filter(file => !isPart(file) && !keepKeys.includes(file.key)));

const { freeSpace, gigabytes } = storage;

/** Make room for a new copy. Throws if there is not enough, before anything is written. */
function makeRoom(dir, bytes, keepKeys) {
    fs.mkdirSync(dir, { recursive: true });
    const fits = () => totalSize(listFiles(dir)) + bytes <= limits.totalBytes && freeSpace(dir) >= bytes + limits.reserveBytes;
    removeCopies(dir, keepKeys, fits);
    if (fits()) return;
    if (freeSpace(dir) < bytes + limits.reserveBytes) {
        throw new Error(`Not enough free space to edit this video. The preview copy can need ${gigabytes(bytes)}, and ${gigabytes(limits.reserveBytes)} must stay free. You can still convert it.`);
    }
    throw new Error('This video is too long for the preview copies. You can still convert it.');
}

// ─── Direct or copy ─────────────────────────────────────────────────
/** What can be said without reading the file. Null: it may be safe, so read it. */
function whyCopyAtOnce(metadata, source) {
    if (source.isMpeg) return 'a disc or MPEG file';
    if (!directPlayType(metadata)) return 'a format the player cannot open';
    if (!source.packets) return 'the pictures have no times';
    if (!source.safeTimes) return 'the times of the pictures do not fit one steady rate';
    return null;
}

/** What only reading everything shows. Null: proven safe. */
function whyCopyAfterReading(source, read) {
    if (read.problem) return `damaged: ${read.problem}`;
    if (read.changed) return 'the picture size or the sound format changes';
    if (read.decoded !== source.packets) return `${source.packets} pictures are stored, but ${read.decoded} can be shown`;
    return null;
}

/** Start FFmpeg behind everything else and follow it. Resolves to { frames, problem, changed, decoded }. */
async function follow(task, ffmpegPath, args, { onFrame, onCheck = () => null, stopAtProblem = false, watch }) {
    const reader = run(task, ffmpegPath, ['-hide_banner', '-nostats', '-nostdin', '-y', '-v', 'level+info', '-progress', 'pipe:1', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    try { os.setPriority(reader.proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (e) { /* it already ended */ }
    const damage = new DamageLog();
    const result = { frames: 0, problem: null, changed: false, decoded: 0, damaged: damage.ranges };
    let time = 0;
    let rest = '';
    let stopped = null;
    reader.proc.stderr.on('data', (data) => {
        watch.progress('read', result.decoded);
        const lines = (rest + data).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) {
            const shown = line.match(/ pts_time:(-?[\d.]+)/);
            if (shown) {
                result.decoded++;
                time = Math.max(0, Number(shown[1]));
                continue;
            }
            if (isProblem(line)) damage.add(time);
            if (/Reconfiguring filter graph|Changing (video|audio) frame properties/.test(line)) result.changed = true;
            else if (!result.problem && isProblem(line)) {
                result.problem = line.replace(/^(\[[^\]]*\] ?)+/, '').slice(0, 200);
                if (stopAtProblem) { stopped = 'problem'; reader.kill(); }
            }
        }
    });
    reader.proc.stdout.on('data', (data) => {
        for (const [, n] of String(data).matchAll(/^frame=\s*(\d+)/gm)) result.frames = Number(n);
        watch.progress('frames', result.frames);
        onFrame(result.frames);
    });
    const timer = setInterval(() => {
        const reason = onCheck();
        if (reason) { stopped = new Error(reason); reader.kill(); }
    }, limits.checkMs);
    const code = await reader.done;
    clearInterval(timer);
    control.throwIfCancelled(task);
    if (stopped instanceof Error) throw stopped;
    if (!stopped && code !== 0) throw new Error(`The video could not be read: ${reader.startError?.message || result.problem || lastError(reader.output) || `exit code ${code}`}`);
    return result;
}

const readArgs = (task, source) => [...inputArgs(task, source), '-map', '0:V:0', ...(source.hasAudio ? ['-map', '0:a:0'] : []),
    '-vf', ['showinfo=checksum=0', ...grid(source)].join(','), '-fps_mode', 'passthrough', '-f', 'null', '-'];

/** showinfo comes last here, so a message about damage is next to the number of its picture. */
const copyArgs = (task, source, sound, file) => [
    ...inputArgs(task, source), ...(sound ? soundInput(source, sound) : []), ...readBoth(source, { picture: true }),
    '-filter_complex', `[0:V:0]${[...grid(source), 'showinfo=checksum=0', `scale=${previewSize(source)}`, 'setsar=1', 'format=yuv420p'].join(',')}[v]`,
    '-map', '[v]', '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-g', '12',
    '-maxrate', `${VIDEO_RATE}`, '-bufsize', `${VIDEO_RATE * 2}`,
    ...(sound ? ['-map', '1:a:0', '-c:a', 'aac', '-b:a', `${SOUND_RATE}`, '-ac', '2', '-ar', '48000'] : []),
    '-movflags', '+faststart', '-f', 'mp4', file];

const probe = (file, options = []) => new Promise((resolve, reject) => {
    ffmpeg.ffprobe(file, options, (err, data) => (err ? reject(err) : resolve(data)));
});

/** Pictures in a disc, only for the progress. Its length in seconds can be wrong. */
async function countPackets(task, ffmpegPath, source) {
    const reader = run(task, ffmpegPath, ['-v', 'error', '-nostdin', '-progress', 'pipe:1', ...inputArgs(task, source), '-map', '0:V:0', '-c', 'copy', '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let count = 0;
    reader.proc.stdout.on('data', (data) => { for (const [, n] of String(data).matchAll(/^frame=\s*(\d+)/gm)) count = Number(n); });
    return (await reader.done) === 0 ? count : 0;
}

// ─── Make one file ready ────────────────────────────────────────────
/** The same file, the same way of counting: the same key. */
async function keyOf(inputPath, ffmpegPath) {
    const { size, mtimeMs } = await fs.promises.stat(inputPath);
    return crypto.createHash('sha256').update([path.resolve(inputPath), size, mtimeMs, await numberingVersion(ffmpegPath)].join('|')).digest('hex').slice(0, 32);
}

const isMap = (map, numbering) => map?.numbering === numbering && Number.isInteger(map.frames) && map.frames > 0
    && typeof map.source?.fps === 'string' && typeof map.direct === 'boolean' && Array.isArray(map.damaged);

/** A result from before, if its copy is still there. */
async function findMap(dir, key, ffmpegPath) {
    try {
        const map = JSON.parse(fs.readFileSync(path.join(dir, `${key}.json`), 'utf8'));
        if (!isMap(map, await numberingVersion(ffmpegPath)) || map.key !== key) return null;
        for (const ext of map.direct ? ['json'] : ['json', 'mp4']) fs.utimesSync(path.join(dir, `${key}.${ext}`), new Date(), new Date()); // used now
        return map;
    } catch (e) {
        return null; // not made yet, or damaged
    }
}

/**
 * Count the pictures of a file. task: { inputPath, inputExt }, cancelled like a job.
 * options: { ffmpegPath, dir, keepKeys, forceCopy, watch, onProgress(0 to 100, or null while the length is not known) }
 * Resolves to { key, numbering, frames, direct, reason, damaged, source }.
 */
async function prepare(task, { ffmpegPath, dir, keepKeys = [], forceCopy = false, watch = control.noWatch, onProgress = () => {} }) {
    const key = await keyOf(task.inputPath, ffmpegPath);
    const saved = await findMap(dir, key, ffmpegPath);
    if (saved && !(forceCopy && saved.direct)) return saved;

    watch.allow((await fs.promises.stat(task.inputPath)).size); // some checks read the whole file first
    const metadata = await probe(task.inputPath);
    if (!metadata.streams.some(s => s.codec_type === 'video' && !s.disposition?.attached_pic)) throw new Error('Only files with a picture can be edited for now. You can still convert this file.');
    const source = await describe(task, ffmpegPath);
    watch.allow(0);
    control.throwIfCancelled(task);
    let total = source.packets ? Math.round(source.duration * source.num / source.den) : 0;
    const counting = total ? null : countPackets(task, ffmpegPath, source).then((count) => { total = count; });
    const onFrame = (frame) => onProgress(total ? Math.min(99, Math.round(100 * frame / total)) : null);

    let reason = forceCopy ? 'the player could not show the original' : whyCopyAtOnce(metadata, source);
    let read = null;
    if (!reason) {
        read = await follow(task, ffmpegPath, readArgs(task, source), { onFrame, watch, stopAtProblem: true });
        reason = whyCopyAfterReading(source, read);
    }

    const { times, base, ...facts } = source; // too long to save
    const direct = !reason;
    if (!direct) {
        await counting; // its length in seconds decides how much space is needed
        const seconds = total ? total * source.den / source.num : source.duration;
        const samples = source.hasAudio ? source.sampleRate * source.channels * 2 : 0; // bytes per second, only while the copy is made
        makeRoom(dir, seconds * ((VIDEO_RATE + SOUND_RATE) / 8 + samples), [key, ...keepKeys]);
        const unique = `${key}.${storage.ownerTag()}.part`;
        const part = path.join(dir, `${unique}.mp4`);
        const soundFile = path.join(dir, `${unique}.pcm`);
        const onCheck = () => {
            if (freeSpace(dir) < limits.reserveBytes / 2) return 'The disk is almost full, so the preview copy was stopped. You can still convert this video.';
            if (totalSize(listFiles(dir)) > limits.totalBytes * 1.1) return 'The preview copies need too much space. You can still convert this video.';
            return null;
        };
        // Only MPEG-1 and MPEG-2 show damage the same way every time. The rest needs one thread for that.
        const needsOneThread = !LOSSLESS_DAMAGE.includes(source.codec);
        try {
            const sound = source.hasAudio ? await saveSound(task, ffmpegPath, source, [{ input: inputArgs(task, source) }], soundFile, watch) : null;
            control.throwIfCancelled(task);
            source.oneThread = facts.oneThread = Boolean(read?.problem) && needsOneThread;
            read = await follow(task, ffmpegPath, copyArgs(task, source, sound, part), { onFrame, onCheck, watch, stopAtProblem: needsOneThread && !source.oneThread });
            if (read.problem && needsOneThread && !source.oneThread) {
                source.oneThread = facts.oneThread = true;
                read = await follow(task, ffmpegPath, copyArgs(task, source, sound, part), { onFrame, onCheck, watch });
            }
            const stored = Number((await probe(part)).streams.find(s => s.codec_type === 'video')?.nb_frames);
            if (!read.frames || stored !== read.frames) throw new Error(`The preview copy is not complete: ${stored} of ${read.frames} pictures.`);
            fs.renameSync(part, path.join(dir, `${key}.mp4`));
        } finally {
            for (const file of [part, soundFile]) fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 100, recursive: true });
        }
    }
    if (await keyOf(task.inputPath, ffmpegPath) !== key) throw new Error('The file changed while it was being read. Please try again.');
    const map = { key, numbering: await numberingVersion(ffmpegPath), frames: read.frames, direct, reason, damaged: read.damaged, source: facts };
    fs.mkdirSync(dir, { recursive: true });
    const temp = path.join(dir, `${key}.${storage.ownerTag()}.part.json`);
    fs.writeFileSync(temp, JSON.stringify(map));
    fs.renameSync(temp, path.join(dir, `${key}.json`));
    return map;
}

const copyPath = (dir, map) => path.join(dir, `${map.key}.mp4`);

module.exports = { limits, prepare, keyOf, copyPath, removeCopies, copiesSize, makeRoom, listFiles };
