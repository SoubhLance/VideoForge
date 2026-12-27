/**
 * ai-upscaler.js - AI upscaling with Real-ESRGAN.
 *
 * One FFmpeg reads the video as PNG frames, Real-ESRGAN enlarges them in small
 * chunks, and one FFmpeg encodes them. Both FFmpegs run for the whole job, so
 * there are no cuts between chunks and only a few chunks are ever on disk.
 *
 * Real-ESRGAN exits with code 0 even when the GPU fails or a frame is missing,
 * so every frame is checked here.
 */
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
const { place, seen, isCut, roomyCrop } = require('./public/project');
const { steadyFilters, colourFilters } = require('./effect-export');
const { roomFilters, trimFilters } = require('./crop');
const control = require('./job-control');
const paths = require('./paths');
const { EXE_NAME, findModelDir } = require('./ai-tools');
const { LABELS, chooseEncoders, encoderOptions, testEncoder } = require('./encoders');

const TEMP_DIR = paths.tempDir;
const ATTEMPTS = 3;                // per frame
const CHUNK_PIXELS = 600e6;        // enlarged pixels per chunk, roughly 0.2 to 1 GB of PNG
const MAX_CHUNK_FRAMES = 240;
const MAX_JUMP_SECONDS = 60;       // over unreadable parts of the source
const limits = { gpuCheckMs: 60000, sampleMs: 15000 }; // changed by the tests

/**
 * tile and threads (load, GPU, save) are the fastest ones measured on an RTX 4060
 * Laptop with 288p to 1080p input. Light models mostly wait for PNG saving.
 */
const MODELS = {
    recommended: {
        files: ['realesr-general-x4v3'], name: 'realesr-general-x4v3',
        modelScale: () => 4, tile: 400, threads: [2, 2, 12],
    },
    animation: {
        files: ['realesr-animevideov3-x2', 'realesr-animevideov3-x4'], name: 'realesr-animevideov3',
        modelScale: scale => scale, tile: 400, threads: [4, 4, 8],
    },
    best: {
        files: ['realesrgan-x4plus'], name: 'realesrgan-x4plus',
        modelScale: () => 4, tile: 0, threads: [1, 2, 2], // tile 0: chosen by the program
    },
};
// These two models only exist for 4x, so 2x is made by shrinking the 4x result.

// How much of the picture comes from the AI, in percent. The rest is a plain resize of the same frame.
const LOOKS = {
    natural: { ai: 50, grain: true },
    balanced: { ai: 70 },
    sharp: { ai: 100 },
};
const GRAIN = 'noise=c0s=4:c0f=t'; // light, only in the brightness, and the same in every export
const lookOf = ({ model, look = 'sharp' }) => LOOKS[model === 'animation' ? 'sharp' : look];

// Used one after the other when the GPU runs out of memory or fails
const LOWER_SETTINGS = [{ tile: 0, threads: [1, 2, 2] }, { tile: 100, threads: [1, 1, 1] }];

/** Tile and thread options. level 0 is the fastest, and uses fewer save threads if RAM is short. */
function upscalerSettings(model, level, outputPixels, freeRam = os.freemem(), cores = os.cpus().length) {
    const { tile, threads: [load, gpu, save] } = level === 0 ? model : LOWER_SETTINGS[Math.min(level, LOWER_SETTINGS.length) - 1];
    // Every save thread holds one uncompressed frame, and up to 8 more wait in line
    const framesInRam = Math.floor(freeRam * 0.6 / (outputPixels * 3)) - 8;
    return { tile, threads: [load, gpu, Math.max(1, Math.min(save, cores, framesInRam))].join(':') };
}

// ─── Processes ──────────────────────────────────────────────────────
/** Start a program that is stopped by cancel and quit. done never rejects. */
/** Start a program of a job. watch: see job-control.js, for programs that write to us all the time. */
function run(job, command, args, options = {}) {
    const proc = spawn(command, args, { windowsHide: true, ...options });
    const kill = () => proc.kill('SIGKILL');
    const untrack = control.track(job, kill);
    const state = { proc, kill, output: '', startError: null };
    proc.stderr.on('data', (data) => { state.output = (state.output + data).slice(-20000); });
    state.done = new Promise((resolve) => {
        proc.on('error', (err) => { state.startError = err; untrack(); resolve(null); });
        proc.on('close', (code) => { untrack(); resolve(code); });
    });
    return state;
}

/** End a process, also if nobody read all of its output. */
function stop({ proc, kill, done }) {
    kill();
    for (const stream of [proc.stdin, proc.stdout]) stream?.destroy();
    return done;
}

const lastLine = (text) => text.trim().split(/\r?\n/).pop().trim();
/** The same for an FFmpeg that also writes information. Empty if it gave no reason. */
const lastError = (text) => lastLine(text.split(/\r?\n/).filter(line => /\[(error|fatal)\]/.test(line)).join('\n'));

// ─── GPU check ──────────────────────────────────────────────────────
// 64x64 gray PNG. NVIDIA cards hang for over 20 seconds on images below 32x32.
const TEST_IMAGE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoEqv9ErYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAB8+AWnmfUycAAAAAElFTkSuQmCC', 'base64');

/** Higher is better: NVIDIA, other graphics cards, integrated graphics, software. */
function gpuRank(name) {
    if (/llvmpipe|swiftshader|basic render/i.test(name)) return 0;
    if (/nvidia|geforce|quadro|rtx|gtx/i.test(name)) return 3;
    if (/radeon.*(rx|pro|vii)|\barc\b|apple/i.test(name)) return 2;
    return 1;
}

/** GPUs in the order Real-ESRGAN numbers them. Lines look like "[1 NVIDIA GeForce]  queueC=2". */
function parseGpus(output) {
    const gpus = new Map();
    for (const [, id, name] of output.matchAll(/^\[(\d+) (.+?)\]\s/gm)) gpus.set(Number(id), { id: Number(id), name });
    return [...gpus.values()];
}

/** Enlarge a small picture on one GPU, or on the one that Real-ESRGAN picks itself. */
async function testGpu(exePath, id) {
    const input = path.join(TEMP_DIR, '_gputest_in.png');
    const output = path.join(TEMP_DIR, '_gputest_out.png');
    fs.mkdirSync(TEMP_DIR, { recursive: true });
    fs.writeFileSync(input, TEST_IMAGE);

    const test = run({}, exePath, ['-i', input, '-o', output, '-v', ...(id === undefined ? [] : ['-g', `${id}`])], { cwd: path.dirname(exePath) });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; test.kill(); }, limits.gpuCheckMs);
    const code = await test.done;
    clearTimeout(timer);
    for (const file of [input, output]) fs.rmSync(file, { force: true });

    // The names are printed before the test, so they count even if it was slow or failed
    return { gpus: parseGpus(test.output), problem: checkProblem(test, code, timedOut), timedOut };
}

/** The best GPU that passes the test. With several, each one is tested by itself. */
async function detectGpu(exePath) {
    const first = await testGpu(exePath);
    const { gpus } = first;
    const none = (problem) => ({ gpu: null, gpus, warning: `No GPU for AI: ${problem}` });
    const usable = gpus.filter(({ name }) => gpuRank(name) > 0).sort((a, b) => gpuRank(b.name) - gpuRank(a.name));
    if (!usable.length) return none(first.problem || 'Real-ESRGAN ran, but listed no graphics card.');

    const problems = [];
    for (const gpu of usable) {
        const result = first.timedOut || gpus.length === 1 ? first : await testGpu(exePath, gpu.id);
        // The first use of a slow GPU can take minutes. It still works.
        if (result.timedOut) return { gpu, gpus, warning: `${gpu.name} was found, but ${result.problem}` };
        if (!result.problem) return { gpu, gpus, warning: problems.join(' ') || null };
        problems.push(`${gpu.name} did not work: ${result.problem}`);
    }
    return none(problems.join(' '));
}

function checkProblem(test, code, timedOut) {
    if (test.startError) return test.startError.blocked ? test.startError.message : `Real-ESRGAN could not start (${test.startError.message}).`;
    if (timedOut) return `the check did not finish in ${Math.round(limits.gpuCheckMs / 1000)} seconds.`;
    if (code === 0xC0000135) return 'a Windows file such as vulkan-1.dll is missing. Update the graphics driver.';
    const failed = test.output.match(/^.*failed.*$/m);
    if (failed) return `Real-ESRGAN said "${failed[0].trim()}".`;
    if (code !== 0) return `Real-ESRGAN stopped with code ${code}. ${lastLine(test.output)}`;
    return null;
}

// ─── Is AI installed, and can it run? ───────────────────────────────
function findExe(dir) {
    if (!fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isFile() && entry.name === EXE_NAME) return fullPath;
        const found = entry.isDirectory() && findExe(fullPath);
        if (found) return found;
    }
    return null;
}

const findUpscaler = () => paths.toolDirs().map(findExe).find(Boolean) || null;

async function checkAIAvailability() {
    const exePath = findUpscaler();
    const notInstalled = { available: false, installed: false, path: null, gpu: null, gpus: [], models: {} };
    if (!exePath) return { ...notInstalled, warning: 'AI not installed: Real-ESRGAN was not found.' };

    // Folder of each model, or null if a file is missing
    const dirs = [...paths.modelDirs(), path.join(path.dirname(exePath), 'models')];
    const models = Object.fromEntries(Object.entries(MODELS).map(([key, { files }]) => [key, findModelDir(files, dirs)]));
    if (!Object.values(models).some(Boolean)) return { ...notInstalled, warning: 'AI not installed: the model files are missing.' };

    const result = await detectGpu(exePath).catch(err => ({ gpu: null, gpus: [], warning: `No GPU for AI: ${err.message}` }));
    return { available: Boolean(result.gpu), installed: true, path: exePath, models, ...result };
}

// ─── What is in the source ──────────────────────────────────────────
const toNumber = (ratio) => {
    const [a, b = 1] = String(ratio).split(/[/:]/).map(Number);
    return a > 0 && b > 0 ? a / b : 0;
};

/** One constant frame rate, as FFmpeg wrote it ("30000/1001") so that sound stays in sync. */
function pickFrameRate({ r_frame_rate: base, avg_frame_rate: average }) {
    const b = toNumber(base);
    const a = toNumber(average);
    if (!a && !b) return '25';
    if (!b) return average;
    // Interlaced video can report fields (59.94) instead of frames (29.97)
    if (a && Math.abs(b / a - 2) < 0.02) return average;
    if (b <= 60.5) return base;
    return a && a <= 60.5 ? average : '60';
}

/**
 * Phones store an upright video lying on its side, with a note to turn it. FFmpeg does that while
 * reading, so every size after that is the turned one. True if width and height change places.
 * The library that runs FFprobe puts the note on the stream itself, FFprobe's own JSON has a list.
 */
function isOnItsSide({ side_data_list: list, rotation }) {
    const degrees = Number(list?.find(d => d.rotation !== undefined)?.rotation ?? rotation) || 0;
    return Math.abs(degrees) % 180 === 90;
}

function describeSource(metadata) {
    const video = metadata.streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (!video) throw new Error('This file has no video to upscale.');
    let { width, height } = video;
    let shape = (width / height) * (toNumber(video.sample_aspect_ratio) || 1);
    if (isOnItsSide(video)) {
        [width, height] = [height, width];
        shape = 1 / shape;
    }
    const hdr = ['smpte2084', 'arib-std-b67'].includes(video.color_transfer);
    const matrix = { bt709: 'bt709', bt2020nc: 'bt2020', smpte170m: 'bt601', bt470bg: 'bt601' }[video.color_space]
        || (height >= 720 ? 'bt709' : 'bt601');
    const fps = pickFrameRate(video);
    const duration = Number(metadata.format.duration) || Number(video.duration) || 0;
    return {
        width, height, shape, matrix, hdr, fps, duration,
        isMpeg: /^mpeg(ts)?$/.test(metadata.format.format_name),
        steadyClock: false,
        frames: Math.round(duration * toNumber(fps)),
        hasAudio: metadata.streams.some(s => s.codec_type === 'audio'),
    };
}

const FIELDS = { progressive: 'prog', tt: 'tff', bt: 'tff', bb: 'bff', tb: 'bff' }; // the field that is shown first

/** How the pictures are stored: what FFmpeg would know by itself if it opened the file. Null for what is not known. */
function probeColours(inputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(inputPath, (err, metadata) => {
            const video = metadata?.streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
            if (!video) return reject(new Error(`Could not read the video: ${err?.message || 'no picture'}`));
            const known = value => (value && !['unknown', 'unspecified', 'reserved'].includes(value) ? value : null);
            const [wide, high] = (video.sample_aspect_ratio || '0:1').split(':').map(Number);
            const shape = [wide * video.width, high * video.height];
            if (isOnItsSide(video)) shape.reverse();
            const format = video.pix_fmt || 'yuv420p';
            resolve({
                format: format === 'pal8' ? 'rgb24' : format.replace(/^yuvj/, 'yuv'),
                range: format.startsWith('yuvj') ? 'pc' : known(video.color_range),
                space: known(video.color_space), primaries: known(video.color_primaries), transfer: known(video.color_transfer),
                fields: FIELDS[video.field_order] || null,
                shape: wide > 0 && high > 0 ? shape : null, // of the whole picture: [width, height]
            });
        });
    });
}

function probeSource(inputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(inputPath, (err, metadata) => {
            if (err) return reject(new Error(`Could not read the video: ${err.message}`));
            try { resolve(describeSource(metadata)); } catch (e) { reject(e); }
        });
    });
}

/**
 * Damaged discs have a few packets with impossible times. FFmpeg then moves everything
 * after them, and picture and sound drift apart. If the length fits the number of frames,
 * the clock is good apart from those packets, so keep it (see skipWrongTimes).
 * If the clock restarts in the middle, as in some DVD files, FFmpeg's way is needed.
 */
function hasSteadyClock(inputPath, source) {
    if (!source.isMpeg || !source.duration) return Promise.resolve(false);
    return new Promise((resolve) => {
        ffmpeg.ffprobe(inputPath, ['-count_packets', '-select_streams', 'V:0'], (err, metadata) => {
            const packets = Number(metadata?.streams?.[0]?.nb_read_packets);
            const part = packets / toNumber(source.fps) / source.duration;
            resolve(!err && part > 0.7 && part < 1.1); // film on DVD stores 24 of 30 frames
        });
    });
}

/** Does the clock of a disc jump? Good files never go back or far ahead between two packets. */
async function hasWrongTimes(job, source) {
    if (!source.isMpeg) return false;
    const ffprobe = await new Promise(resolve => ffmpeg()._getFfprobePath((err, file) => resolve(file || 'ffprobe')));
    const last = {}; // stream → time of its last packet
    let found = false;
    let rest = '';
    const reader = run(job, ffprobe, ['-v', 'error', ...(job.inputExt === '.dat' ? ['-f', 'mpeg'] : []),
        '-show_entries', 'packet=stream_index,dts_time', '-of', 'csv=p=0', job.inputPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    reader.proc.stdout.on('data', (data) => {
        const lines = (rest + data).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) {
            const [stream, text] = line.split(',');
            const time = parseFloat(text);
            if (Number.isNaN(time)) continue;
            const step = time - (last[stream] ?? time);
            last[stream] = time;
            if (step < -0.5 || step > 10) found = true;
        }
        if (found) reader.kill();
    });
    await reader.done;
    return found;
}

/**
 * What a normal export needs to keep a damaged disc in sync: { input, video, audio }.
 * Null for every other file, which FFmpeg handles well by itself.
 */
async function clockFix(job, ffmpegPath) {
    let source;
    try { source = await probeSource(job.inputPath); } catch (e) { return null; } // no video, or not readable
    if (!await hasWrongTimes(job, source) || !await hasSteadyClock(job.inputPath, source)) return null;
    source.steadyClock = true;
    return {
        input: ['-max_error_rate', '1', ...clockArgs(source), ...(source.hasAudio ? await dropOtherSound(job, ffmpegPath) : [])],
        video: [skipWrongTimes('select', 0), `fps=${source.fps}:start_time=0`],
        audio: source.hasAudio ? soundFilter(source) : null,
    };
}

const even = (n) => Math.max(2, Math.round(n / 2) * 2);

/** Size of the picture and of the whole frame, always with square pixels. */
function outputSize({ width, height, shape }, scale, resolution) {
    if (resolution === 'source') {
        // Stretch the side that is too short, so no detail is lost
        const w = Math.max(width, height * shape) * scale;
        const size = { width: even(w), height: even(w / shape) };
        return { picture: size, frame: size };
    }
    const [w, h] = resolution.split('x').map(Number);
    return {
        picture: { width: Math.min(w, even(h * shape)), height: Math.min(h, even(w / shape)) },
        frame: { width: w, height: h },
    };
}

// ─── Damaged parts of the source ────────────────────────────────────
/** Collects damaged times, in seconds from the start of the video. */
class DamageLog {
    constructor() { this.ranges = []; }

    add(from, to = from) {
        const near = this.ranges.find(range => from <= range.to + 2 && to >= range.from - 2);
        if (!near) return this.ranges.push({ from, to });
        near.from = Math.min(near.from, from);
        near.to = Math.max(near.to, to);
    }
}

// Decoder messages about normal files
const HARMLESS = /mmco: unref short failure|co located POCs unavailable|deprecated pixel format/;

/** Watch FFmpeg's messages. showinfo prints the time of each frame, so errors can be placed. */
function watchDamage(reader, seek, offset, damage) {
    let rest = '';
    let time = seek;
    reader.lastError = null;    // text
    reader.lastErrorAt = null;  // seconds
    reader.proc.stderr.on('data', (data) => {
        const lines = (rest + data).split(/\r?\n/);
        rest = lines.pop();
        for (const line of lines) {
            const frame = line.match(/ pts_time:(-?[\d.]+)/);
            if (frame) time = Math.max(0, offset + Number(frame[1]));
            else if (/\[(error|fatal)\]/.test(line) && !HARMLESS.test(line)) {
                reader.lastError = line;
                reader.lastErrorAt = time;
                damage.add(time);
            }
        }
    });
}

// ─── Read frames ────────────────────────────────────────────────────
/**
 * A damaged sound packet can look like another sound format. FFmpeg then starts its filters
 * again, which puts silence as long as the whole video so far into the sound. FFmpeg 8 can
 * drop such packets, but it trusts the first one. So the first ones must all look the same.
 */
function dropOtherSound(job, ffmpegPath) {
    return new Promise((resolve) => {
        const option = ['-drop_changed:a', '1'];
        execFile(ffmpegPath, ['-hide_banner', '-nostats', '-nostdin', ...option, ...sourceArgs(job), '-map', '0:a:0', '-af', 'ashowinfo', '-frames:a', '20', '-f', 'null', '-'],
            { windowsHide: true, timeout: 20000, maxBuffer: 1e7 }, (err, stdout, stderr) => {
                const shown = [...stderr.matchAll(/ n:(\d+) .* fmt:(\S+) .*chlayout:(\S+) rate:(\d+)/g)].map(m => m.slice(2).join());
                const stream = stderr.match(/Stream #0.*Audio: .*?, (\d+) Hz, (\w+)/);
                const fits = shown.length >= 10 && shown[0].endsWith(`,${stream?.[2]},${stream?.[1]}`);
                resolve(!err && fits ? option : []);
            });
    });
}

const sourceArgs = (job) => ['-max_error_rate', '1', ...(job.inputExt === '.dat' ? ['-f', 'mpeg'] : []), '-i', job.inputPath];

const clockArgs = (source) => (source.steadyClock ? ['-copyts', '-start_at_zero'] : []);

/** Filter that drops single frames whose time jumps. A real gap is accepted after a few frames. */
function skipWrongTimes(filter, start) {
    return `${filter}='if(isnan(prev_selected_t),lt(t,${start}+10+n),gte(t,prev_selected_t)*lt(t,prev_selected_t+1+n-prev_selected_n))'`;
}

/** Keeps a late start and gaps in the sound. After damage on a disc, small gaps count too. */
const soundFilter = ({ steadyClock }) => (steadyClock
    ? `a${skipWrongTimes('select', 0)},aresample=async=1:first_pts=0:min_hard_comp=0.03`
    : 'aresample=async=1:first_pts=0');

function startReader(job, ffmpegPath, source, { deinterlace, denoise, view, steady = [] }, damage, { seek = 0, frames = 0 } = {}) {
    const start = source.steadyClock ? seek.toFixed(3) : 0; // time of the first frame
    const filters = [
        source.steadyClock && skipWrongTimes('select', start),
        'showinfo=checksum=0', // for watchDamage
        deinterlace && 'yadif=0:-1:0',
        denoise && 'hqdn3d=2:1.5:3:3',
        // Fills gaps by repeating a frame, so the picture never runs ahead of the sound
        `fps=${source.fps}:start_time=${start}`,
        ...steady, ...roomFilters(source, view),
        `scale=in_color_matrix=${source.matrix}:flags=lanczos+accurate_rnd+full_chroma_int`,
        'format=rgb24',
    ].filter(Boolean);
    // One decoder thread keeps errors and frame times in order. It is far faster than the AI.
    const reader = run(job, ffmpegPath, ['-hide_banner', '-nostats', '-v', 'level+info', '-nostdin', '-threads', '1', ...clockArgs(source),
        ...(seek ? ['-ss', seek.toFixed(3)] : []), ...sourceArgs(job),
        '-map', '0:V:0', '-vf', filters.join(','), ...(frames ? ['-frames:v', `${frames}`] : []),
        '-c:v', 'png', '-compression_level', '1', '-f', 'image2pipe', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    watchDamage(reader, seek, source.steadyClock ? 0 : seek, damage);
    return reader;
}

/**
 * Every frame of the video as { png, repeat }. FFmpeg hides most damage itself. If it
 * stops too early, jump over the damage and repeat the last good frame in the gap, so
 * the length stays the same. session: { closed, processes }
 */
async function* readFrames(job, options, source, damage, session) {
    const rate = toNumber(source.fps);
    let count = 0;
    let last = null;
    let jump = 1; // seconds
    for (;;) {
        const reader = startReader(job, options.ffmpegPath, source, options, damage, { seek: count / rate });
        session.processes.push(reader);
        const startCount = count;
        let cutOff = false;
        try {
            for await (const png of readPngs(reader.proc.stdout)) {
                last = png;
                count++;
                jump = 1;
                yield { png, repeat: 1 };
            }
        } catch (err) {
            cutOff = true;
        }
        const code = await reader.done;
        if (session.closed) return;
        control.throwIfCancelled(job);
        if (!last) throw new Error(`Reading the video failed: ${reader.startError?.message || reader.lastError || 'no frames found'}`);

        const at = count / rate;
        const missing = source.frames - count;
        // After a jump, finding no frames at all means the damage goes on
        const endedBadly = cutOff || code !== 0 || count === startCount || (reader.lastErrorAt !== null && reader.lastErrorAt > at - 2);
        if (missing <= 1 || !endedBadly) return;

        // Nothing readable for a while: this is the end. Hold the last frame, but not for hours.
        const giveUp = jump > MAX_JUMP_SECONDS;
        const repeat = Math.min(missing, Math.round((giveUp ? MAX_JUMP_SECONDS : jump) * rate));
        console.warn(`[AI] The source is damaged at ${at.toFixed(1)}s, repeating one frame ${repeat} times`);
        damage.add(at, at + repeat / rate);
        yield { png: last, repeat };
        if (giveUp) return;
        count += repeat;
        jump *= 2;
        if (count >= source.frames) return;
    }
}

/** Split FFmpeg's output into PNG files. FFmpeg waits while nobody reads. */
async function* readPngs(stream) {
    let data = Buffer.alloc(0);
    let pos = 8; // after the PNG signature
    for await (const piece of stream) {
        data = Buffer.concat([data, piece]);
        while (data.length >= pos + 8) {
            const end = pos + 12 + data.readUInt32BE(pos);
            if (data.length < end) break;
            const isLast = data.toString('latin1', pos + 4, pos + 8) === 'IEND';
            pos = end;
            if (!isLast) continue;
            yield data.subarray(0, end);
            data = data.subarray(end);
            pos = 8;
        }
    }
    if (data.length > 0) throw new Error('Reading the video stopped in the middle of a frame.');
}

// ─── Upscale one chunk ──────────────────────────────────────────────
/** True if the file is a complete PNG of the right size. */
function isGoodFrame(file, width, height) {
    let fd;
    try {
        fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(24);
        const tail = Buffer.alloc(8);
        fs.readSync(fd, head, 0, 24, 0);
        fs.readSync(fd, tail, 0, 8, Math.max(0, fs.fstatSync(fd).size - 8));
        return head.readUInt32BE(16) === width && head.readUInt32BE(20) === height && tail.toString('latin1', 0, 4) === 'IEND';
    } catch (e) {
        return false;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function startUpscaler(job, ai, model, scale, level, chunk) {
    const modelScale = model.modelScale(scale);
    const { tile, threads } = upscalerSettings(model, level, chunk.width * chunk.height * modelScale ** 2);
    return run(job, ai.path, ['-i', chunk.inDir, '-o', chunk.outDir, '-m', model.dir, '-n', model.name, '-s', `${modelScale}`,
        '-g', `${ai.gpu.id}`, '-t', `${tile}`, '-j', threads, '-f', 'png'], { cwd: path.dirname(ai.path), stdio: ['ignore', 'ignore', 'pipe'] });
}

/**
 * Upscale all frames in chunk.inDir. Retries bad frames, and throws if one stays bad.
 * state.level goes up when the GPU fails, and stays up for the rest of the job.
 */
async function upscaleChunk(job, ai, model, scale, chunk, state) {
    const modelScale = model.modelScale(scale);
    let todo = chunk.names;
    let reason = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const upscaler = startUpscaler(job, ai, model, scale, state.level, chunk);
        if (state.onOutput) upscaler.proc.stderr.on('data', state.onOutput);
        const code = await upscaler.done;
        control.throwIfCancelled(job);

        // After a Vulkan error the program still writes pictures, but they are garbage
        const gpuFailed = /^vk\w+ failed.*$/m.test(upscaler.output);
        const bad = todo.filter(name => gpuFailed
            || !isGoodFrame(path.join(chunk.outDir, name), chunk.width * modelScale, chunk.height * modelScale));
        for (const name of todo) {
            if (bad.includes(name)) fs.rmSync(path.join(chunk.outDir, name), { force: true });
            else if (chunk.plainDir) fs.renameSync(path.join(chunk.inDir, name), path.join(chunk.plainDir, name)); // for mixChunk
            else fs.rmSync(path.join(chunk.inDir, name), { force: true });
        }
        if (bad.length === 0) return;

        todo = bad;
        if (gpuFailed || code !== 0) state.level++; // probably out of memory
        reason = upscaler.startError?.message || (upscaler.output.match(/^.*failed.*$/m) || [])[0] || lastLine(upscaler.output) || `exit code ${code}`;
        console.warn(`[AI] ${bad.length} frame(s) failed, attempt ${attempt} of ${ATTEMPTS}: ${reason}`);
    }
    throw new Error(`Real-ESRGAN failed on frame ${Number.parseInt(todo[0], 10)} after ${ATTEMPTS} attempts: ${reason}`);
}

// ─── Look ───────────────────────────────────────────────────────────
/** Before the AI: keep the source frames, if the look needs them. */
function keepPlain(chunk, look) {
    if (look.ai === 100) return;
    chunk.plainDir = path.join(chunk.dir, 'plain');
    fs.mkdirSync(chunk.plainDir, { recursive: true });
}

/** Mix every AI frame with its own source frame. Both have the same file name, so they always belong together. */
/** Bars around a picture, or the part of it that is kept. at: see place() in project.js. */
const placeFilter = ({ size, x, y }) => (x < 0 || y < 0 ? `crop=${size.width}:${size.height}:${-x}:${-y}` : `pad=${size.width}:${size.height}:${x}:${y}`);

/** Filters that make the bars around a picture black again, for example after the light grain. */
function barFilters({ size, x, y, width, height }, enable = '') {
    const boxes = [[0, 0, x, size.height], [x + width, 0, size.width - x - width, size.height], [0, 0, size.width, y], [0, y + height, size.width, size.height - y - height]];
    return boxes.filter(([, , w, h]) => w > 0 && h > 0).map(([left, top, w, h]) => `drawbox=${left}:${top}:${w}:${h}:black:fill${enable}`);
}

async function mixChunk(job, ffmpegPath, look, chunk, size, session) {
    const { fit, plain, view, source } = chunk.segment || {}; // of a join: every clip has its own place in the result
    if (!chunk.plainDir && !fit && !view) return;
    const { width, height } = fit || size;
    const inputs = plain ? ['in'] : chunk.plainDir ? ['out', 'plain'] : ['out'];
    const mixedDir = path.join(chunk.dir, 'mixed');
    fs.mkdirSync(mixedDir, { recursive: true });
    const first = `${Number.parseInt(chunk.names[0], 10)}`;
    const resize = [...trimFilters(source, view), `scale=${width}:${height}:flags=lanczos+accurate_rnd`, 'format=gbrp'].join(',');
    // Paths inside the folder of the chunk: a % in the full path would be read as a part of the pattern
    const mixer = run(job, ffmpegPath, ['-y', '-v', 'error', '-nostdin', ...inputs.flatMap(dir => ['-start_number', first, '-i', `${dir}/%08d.png`]),
        '-filter_complex', [
            inputs.length === 1 ? `[0:v]${resize}` : `[0:v]${resize}[ai];[1:v]${resize}[plain];[ai][plain]mix=inputs=2:weights='${look.ai} ${100 - look.ai}':scale=0.01`,
            ...colourFilters(view, chunk.dir, { inside: true }), ...(fit ? ['setsar=1', placeFilter(fit)] : []), 'format=rgb24',
        ].join(','),
        '-fps_mode', 'passthrough', '-c:v', 'png', '-compression_level', '1', '-start_number', first, 'mixed/%08d.png'],
    { cwd: chunk.dir, stdio: ['ignore', 'ignore', 'pipe'] });
    session.processes.push(mixer);
    const code = await mixer.done;
    control.throwIfCancelled(job);
    if (code !== 0 || chunk.names.some(name => !isGoodFrame(path.join(mixedDir, name), size.width, size.height))) {
        throw new Error(`Mixing the look failed: ${mixer.startError?.message || lastLine(mixer.output) || `exit code ${code}`}`);
    }
    for (const dir of inputs) removeFolder(path.join(chunk.dir, dir));
    chunk.outDir = mixedDir;
}

// ─── Encode ─────────────────────────────────────────────────────────
/** The first encoder that works at this size. Tested now, not hours into the job. */
async function pickEncoder({ ffmpegPath, format, settings, gpuEncoders }, { width, height }) {
    if (settings.vcodec !== 'libx264') return settings.vcodec;
    for (const name of chooseEncoders(format, Math.max(width, height), gpuEncoders)) {
        if (name === 'libx264' || await testEncoder(ffmpegPath, name, `${width}x${height}`)) return name;
    }
}

function startWriter(job, options, source, encoder, { picture, frame }, layers = null) {
    const mixer = options.cut?.mixer; // what happens between the clips, see join-mixer.js
    const { ffmpegPath, format, settings, partPath, cut } = options;
    const filters = [
        `scale=${picture.width}:${picture.height}:flags=lanczos+accurate_rnd:out_color_matrix=bt709:out_range=tv`,
        'format=yuv420p', ...(lookOf(options).grain ? [GRAIN] : []), 'setsar=1',
        `pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2`, ...(lookOf(options).grain && cut?.bars || []),
        'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
    ];
    let chain = ['-vf', filters.join(',')];
    if (cut?.bars?.length) { // too long for a command with many clips
        const file = path.join(cut.dir, 'result.txt');
        fs.writeFileSync(file, filters.join(','));
        chain = ['-/filter:v', file];
    }
    const audio = source.hasAudio ? [
        '-map', '1:a:0', '-c:a', settings.acodec, ...(format === '3gp' ? [] : ['-b:a', settings.audioBitrate]),
        ...(cut ? [] : ['-af', soundFilter(source)]),
    ] : [];
    const writer = layers || mixer ? startLayeredWriter(job, options, source, encoder, frame, chain, audio, layers) : run(job, ffmpegPath, ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:1', ...(cut ? [] : clockArgs(source)),
        '-f', 'image2pipe', '-c:v', 'png', '-framerate', source.fps, '-i', 'pipe:0',
        ...(cut ? cut.sound || [] : [...source.dropOtherSound, ...sourceArgs(job)]),
        '-map', '0:v:0', ...chain, '-c:v', encoder, ...encoderOptions(encoder, format, settings),
        ...audio, ...settings.extraArgs, partPath], { stdio: ['pipe', 'pipe', 'pipe'] });

    writer.written = 0; // frames FFmpeg says it encoded
    writer.progress ||= writer.proc.stdout;
    writer.progress.on('data', (data) => {
        for (const [, n] of String(data).matchAll(/^frame=\s*(\d+)/gm)) writer.written = Number(n);
    });
    writer.proc.stdin.on('error', () => {}); // reported by its exit code
    writer.failed = writer.done.then((code) => {
        if (writer.problem) throw writer.problem;
        throw new Error(`Encoding failed: ${writer.startError?.message || lastLine(writer.output) || `exit code ${code}`}`);
    });
    writer.failed.catch(() => {});
    return writer;
}

/**
 * With something on top or between the clips there are two programs: one makes the finished pictures of the main video, as without
 * layers, and the other one encodes them after the layers were drawn into them. It looks like one program.
 */
function startLayeredWriter(job, { ffmpegPath, format, settings, partPath, cut }, source, encoder, { width, height }, chain, audio, layers) {
    const maker = run(job, ffmpegPath, ['-y', '-v', 'error', '-nostats', '-f', 'image2pipe', '-c:v', 'png', '-framerate', source.fps, '-i', 'pipe:0',
        ...chain, '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1'], { stdio: ['pipe', 'pipe', 'pipe'] });
    const writer = run(job, ffmpegPath, ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:1',
        '-f', 'rawvideo', '-pixel_format', 'yuv420p', '-video_size', `${width}x${height}`, '-framerate', source.fps, '-i', 'pipe:0', ...(cut.sound || []),
        '-map', '0:v:0', '-vf', 'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709,setsar=1', '-c:v', encoder, ...encoderOptions(encoder, format, settings),
        ...audio, ...settings.extraArgs, partPath], { stdio: ['pipe', 'pipe', 'pipe'] });
    writer.proc.stdin.on('error', () => {}); // reported by its exit code
    const both = {
        proc: maker.proc, progress: writer.proc.stdout, problem: null, kill() { maker.kill(); writer.kill(); },
        get output() { return writer.output || maker.output; }, get startError() { return writer.startError || maker.startError; },
    };
    both.done = (async () => {
        try {
            const { mixer } = cut;
            await (layers ? layers.pump(maker.proc.stdout, writer, mixer) : mixer.pump(job, maker.proc.stdout, writer));
            const code = writer.proc.exitCode ?? await maker.done;
            if (code !== 0) throw new Error(`Encoding failed: ${lastLine(both.output) || `exit code ${code}`}`);
            writer.proc.stdin.end();
        } catch (err) {
            both.problem = err;
            await Promise.all([stop(maker), stop(writer)]);
            return null;
        }
        return writer.done;
    })();
    return both;
}

/** Send a finished chunk to the encoder and delete its files. */
async function writeChunk(writer, chunk) {
    for (const name of chunk.names) {
        const file = path.join(chunk.outDir, name);
        const data = await fs.promises.readFile(file);
        for (let i = 0; i < (chunk.repeats[name] || 1); i++) {
            if (writer.proc.stdin.write(data)) continue;
            await Promise.race([new Promise(resolve => writer.proc.stdin.once('drain', resolve)), writer.failed]);
        }
        await fs.promises.rm(file, { force: true });
    }
    removeFolder(chunk.dir);
}

async function finishWriter(writer, total, encoder) {
    writer.proc.stdin.end();
    const code = await writer.done;
    if (code !== 0) return writer.failed;
    // MPEG only allows some frame rates, so FFmpeg may add or drop frames there
    if (encoder !== 'mpeg2video' && writer.written < total) {
        throw new Error(`The export is missing frames: ${writer.written} of ${total} were saved.`);
    }
}

// ─── Chunks ─────────────────────────────────────────────────────────
function removeFolder(dir) {
    try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
        console.warn(`[AI] Could not remove ${dir}: ${e.message}`);
    }
}

/** Tell the safety stop about every frame that was read. */
async function* watched(frames, watch) {
    let count = 0;
    for await (const frame of frames) {
        watch.progress('read', ++count);
        yield frame;
    }
}

/** Only the kept frames of a cut, see cut-export.js. A missing one would move everything after it. */
async function* readKeptFrames(job, { total, read = total, readers }, session, watch) {
    let count = 0;
    session.read = 0;
    const started = (reader, every) => {
        session.processes.push(reader);
        reader.proc.stderr.on('data', (data) => { // it names the frames, also the removed ones
            session.read += (String(data).split('pts_time:').length - 1) * every;
            session.readAt = Date.now();
            watch.progress('skipping', {});
        });
    };
    for await (const { reader, pictures, segment, repeat = () => 1 } of readers(started)) {
        for await (const png of readPngs(pictures)) {
            count++;
            const times = repeat();
            if (times) yield { png, repeat: times, segment };
        }
        const code = await reader.done;
        if (session.closed) return;
        control.throwIfCancelled(job);
        if (code !== 0) throw new Error(`Reading the video failed: ${reader.startError?.message || lastError(reader.output) || `exit code ${code}`}`);
    }
    if (count !== read) throw new Error(`Reading the video failed: ${count} of ${read} frames were found.`);
}

function chunkFrames(source, modelScale) {
    const pixels = source.width * source.height * modelScale * modelScale;
    return Math.min(MAX_CHUNK_FRAMES, Math.max(4, Math.floor(CHUNK_PIXELS / pixels)));
}

/**
 * Save the next frames to disk. Returns null at the end of the video. A chunk never has frames of two
 * segments: the first one of the next segment waits in frames.held. count: a number, or a function of the segment.
 */
async function readChunk(frames, dir, firstFrame, count) {
    const chunk = { dir, inDir: path.join(dir, 'in'), outDir: path.join(dir, 'out'), names: [], repeats: {}, total: 0 };
    const isFull = () => chunk.names.length > 0 && chunk.names.length >= (typeof count === 'number' ? count : count(chunk.segment));
    while (!isFull()) {
        const { value, done } = frames.held || await frames.next();
        frames.held = null;
        if (done) break;
        const { png, repeat, segment } = value;
        if (chunk.names.length > 0 && segment !== chunk.segment) {
            frames.held = { value, done };
            break;
        }
        if (chunk.names.length === 0) {
            chunk.segment = segment;
            for (const d of [chunk.inDir, chunk.outDir]) fs.mkdirSync(d, { recursive: true });
            chunk.width = png.readUInt32BE(16);
            chunk.height = png.readUInt32BE(20);
        }
        const name = `${String(firstFrame + chunk.names.length).padStart(8, '0')}.png`;
        await fs.promises.writeFile(path.join(chunk.inDir, name), png);
        chunk.names.push(name);
        if (repeat > 1) chunk.repeats[name] = repeat;
        chunk.total += repeat;
    }
    return chunk.names.length > 0 ? chunk : null;
}

/** Real-ESRGAN prints no frame numbers, so count its files for the progress. */
function watchProgress(job, state, total, session) {
    let moved = { done: 0, at: Date.now() };
    const timer = setInterval(async () => {
        const current = state.chunk ? await fs.promises.readdir(state.chunk.outDir).catch(() => []) : [];
        const done = state.finished + (state.chunk ? Math.min(current.length, state.chunk.names.length) : 0);
        if (state.stopped) return;
        state.onFrames?.(done);
        if (done !== moved.done) moved = { done, at: Date.now() };
        // The GPU has nothing to do while FFmpeg goes to a clip that is far away in the file
        if (!state.chunk && Date.now() - moved.at > 1000 && Date.now() - session.readAt < 1000) {
            job.stage = `Reading to the next clip, ${session.read.toLocaleString('en')} frames read`; // it moves, so nobody thinks it hangs
            job.speed = job.eta = null;
            return;
        }
        if (done === 0) return;
        // Loading the model is slow, so measure from the first finished frame
        state.first ??= { done, at: Date.now() };
        if (done === state.first.done) return;
        const perSecond = (done - state.first.done) / ((Date.now() - state.first.at) / 1000);
        const all = Math.max(total, done);
        job.stage = `Enhancing frames (${done}/${all})`;
        job.progress = Math.min(99, Math.round(100 * done / all));
        job.speed = `${perSecond.toFixed(perSecond < 10 ? 2 : 0)} fps`;
        job.eta = Math.round((all - done) / perSecond);
    }, 500);
    return () => { state.stopped = true; clearInterval(timer); };
}

// ─── Clips on top ───────────────────────────────────────────────────
/** One after the other: the GPU is never asked twice at the same time. */
function createLock() {
    let last = Promise.resolve();
    return (work) => {
        const result = last.then(work);
        last = result.catch(() => {});
        return result;
    };
}

/**
 * Enlarges clips on top that are too small for their place. Each one gets its AI pictures when they are needed,
 * a chunk at a time, and in between the main video goes on. options: those of processVideoWithAI(), with
 * readers(piece, onStart), see layerReaders() in cut-export.js. start(piece, output) works like a program that sends the
 * finished pictures, see createLayers() in layer-export.js.
 */
function createEnlarger(job, options, { gpu = createLock(), session = { closed: false, processes: [] }, onFrames = () => {} } = {}) {
    const { ai, ffmpegPath, scale, readers } = options;
    const look = lookOf(options);
    const model = { ...MODELS[options.model], dir: ai.models[options.model] };
    async function work(piece, maker) {
        const frames = readKeptFrames(job, { total: piece.frames, readers: onStart => readers(piece, onStart) }, session, { progress() {} });
        const state = { level: 0 };
        let named = 0;
        for (let index = 0; ; index++) {
            const chunk = await readChunk(frames, path.join(piece.dir, `chunk${index}`), named + 1, chunkFrames(roomyCrop(piece.map.source, piece.view.crop), model.modelScale(scale)));
            control.throwIfCancelled(job);
            if (!chunk) break;
            if (isCut(piece.view) || piece.view.fx) chunk.segment = { source: piece.map.source, view: piece.view };
            named += chunk.names.length;
            keepPlain(chunk, look);
            await gpu(() => upscaleChunk(job, ai, model, scale, chunk, state));
            await mixChunk(job, ffmpegPath, look, chunk, piece.box, session);
            onFrames(chunk.names.length);
            await writeChunk(maker, chunk);
        }
        maker.proc.stdin.end();
    }
    return {
        extra: look.grain ? [GRAIN] : [],
        start(piece, output) {
            fs.mkdirSync(piece.dir, { recursive: true });
            const maker = run(job, ffmpegPath, ['-y', '-v', 'error', '-nostats', '-f', 'image2pipe', '-c:v', 'png', '-i', 'pipe:0', '-vf', piece.shape.filters.join(','),
                '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-f', 'rawvideo', output], { stdio: ['pipe', 'pipe', 'pipe'] });
            maker.proc.stdin.on('error', () => {}); // reported by its exit code
            maker.failed = maker.done.then((code) => { throw new Error(`Making a layer failed: ${maker.startError?.message || lastLine(maker.output) || `exit code ${code}`}`); });
            maker.failed.catch(() => {});
            session.processes.push(maker);
            const ended = maker.done;
            const made = work(piece, maker).catch((err) => { // it may also be stopped, because it is not needed any more
                maker.startError ||= err;
                maker.kill();
            });
            maker.done = Promise.all([ended, made]).then(([code]) => (maker.startError ? code || 1 : code));
            return maker;
        },
    };
}

// ─── The whole job ──────────────────────────────────────────────────
/**
 * options: { ai, ffmpegPath, gpuEncoders, format, settings, resolution, scale (2 or 4),
 *            model (a key of MODELS), look (a key of LOOKS), deinterlace, denoise, partPath }
 * Sets job.damaged to the damaged times of the source.
 */
async function processVideoWithAI(job, options) {
    const look = lookOf(options);
    const model = { ...MODELS[options.model], dir: options.ai.models[options.model] };
    const dir = path.join(TEMP_DIR, job.id); // not the file name: two sources may share one
    const session = { closed: false, processes: [] };
    const damage = new DamageLog();
    const watch = control.watchStall(job, { what: 'export', limitMs: control.limits.aiStallMs, size: () => fs.statSync(options.partPath, { throwIfNoEntry: false })?.size || 0 });
    let stopWatching = () => {};
    let next = null;
    let layers = null;

    try {
        job.stage = 'Reading the video';
        const { cut } = options; // see aiCut() in cut-export.js, for an edited video
        const source = cut ? { ...cut.source, frames: cut.total, hasAudio: Boolean(cut.sound) } : await probeSource(job.inputPath);
        watch.allow(fs.statSync(job.inputPath, { throwIfNoEntry: false })?.size || 0); // a disc is read once from start to end
        source.steadyClock = !cut && await hasSteadyClock(job.inputPath, source);
        source.dropOtherSound = !cut && source.hasAudio ? await dropOtherSound(job, options.ffmpegPath) : [];
        watch.allow(0);
        const size = cut?.size ? { picture: cut.size, frame: cut.size } : outputSize(source, options.scale, options.resolution);
        const encoder = await pickEncoder(options, size.frame);
        control.throwIfCancelled(job);
        job.encoder = LABELS[encoder];

        const gpu = createLock();
        const state = { finished: 0, chunk: null, level: 0, onOutput: () => watch.progress('enhancing', {}), onFrames: done => watch.progress('enhanced', done) };
        let onTop = 0; // enlarged frames of the layers
        if (cut?.layersFor) {
            const enlarge = createEnlarger(job, { ...options, readers: cut.layerReaders }, { gpu, session, onFrames(count) { onTop += count; state.finished += count; } });
            const { picture, frame } = size;
            const box = { width: picture.width, height: picture.height, x: 2 * Math.floor((frame.width - picture.width) / 4), y: 2 * Math.floor((frame.height - picture.height) / 4) };
            layers = cut.layersFor({ ...frame, matrix: 'bt709', range: 'tv' }, cut.boxes || [{ start: 0, length: source.frames, box }], { enlarge, watch });
            job.stage = 'Preparing the layers';
            await layers.prepare();
        }
        cut?.mixer?.check();
        const writer = startWriter(job, options, source, encoder, size, layers);
        session.processes.push(writer);
        writer.progress.on('data', () => watch.progress('written', writer.written));

        const perChunk = (segment) => chunkFrames(segment ? roomyCrop(segment.source, segment.view?.crop) : source, segment?.plain ? 1 : model.modelScale(options.scale));
        let named = 0; // frames that already have a name
        const frames = watched(cut ? readKeptFrames(job, cut, session, watch) : readFrames(job, options, source, damage, session), watch);
        const read = (index) => {
            const chunk = readChunk(frames, path.join(dir, `${index}`), named + 1, perChunk);
            chunk.catch(() => {}); // handled when awaited below
            return chunk;
        };

        // While the GPU works on one chunk, the next is read and the previous is encoded
        stopWatching = watchProgress(job, state, source.frames + (layers?.enlarged || 0), session);
        next = read(0);
        let writing = Promise.resolve();
        for (let index = 1; ; index++) {
            const chunk = await next;
            control.throwIfCancelled(job);
            if (!chunk) break;
            named += chunk.names.length;
            next = read(index);
            if (!chunk.segment?.plain) {
                keepPlain(chunk, look);
                await gpu(() => {
                    state.chunk = chunk;
                    return upscaleChunk(job, options.ai, model, options.scale, chunk, state);
                });
                state.chunk = null;
            }
            state.finished += chunk.total;
            await writing;
            writing = mixChunk(job, options.ffmpegPath, look, chunk, size.picture, session).then(() => writeChunk(writer, chunk));
            writing.catch(() => {}); // handled by the next await
        }

        stopWatching();
        job.stage = 'Finishing the video';
        job.speed = job.eta = null;
        await writing;
        await finishWriter(writer, state.finished - onTop - (cut?.overlap || 0), encoder);
        job.damaged = cut ? cut.damaged : damage.ranges;
    } catch (err) {
        throw job.cancelRequested ? new control.CancelledError() : err;
    } finally {
        watch.end();
        stopWatching();
        session.closed = true;
        await layers?.close();
        await Promise.all(session.processes.map(stop));
        await options.cut?.mixer?.close();
        await next?.catch(() => {}); // it may still be saving a frame
        removeFolder(dir);
    }
}

// ─── Time estimate ──────────────────────────────────────────────────
const SAMPLE_FRAMES = 48;

/** Seconds until the first frame, and per frame after that. times: when each frame was done. */
function measureSpeed(times) {
    const first = times[0];
    if (times.length < 4) return { first, perFrame: times.at(-1) / times.length };
    // Frames finish in pairs or bursts, so compare the averages of an early and a late group
    const even = times.slice(0, times.length - times.length % 2);
    const group = 2 * Math.floor(even.length / 4);
    const average = (list) => list.reduce((sum, t) => sum + t, 0) / list.length;
    return { first, perFrame: (average(even.slice(-group)) - average(even.slice(0, group))) / (even.length - group) };
}

/** Upscale a few frames for real and work out how long the whole video takes. */
async function estimateTime(target, options) {
    const job = Object.assign(options.task || {}, { inputPath: target.inputPath, inputExt: target.inputExt });
    const model = { ...MODELS[options.model], dir: options.ai.models[options.model] };
    const dir = path.join(TEMP_DIR, `estimate_${target.id}`);
    try {
        const source = await probeSource(job.inputPath);
        const total = options.frames || source.frames; // counted, or only the kept ones
        const seek = Math.floor(source.duration / 3); // the start is often black
        const reader = startReader(job, options.ffmpegPath, source, options, new DamageLog(), { seek, frames: SAMPLE_FRAMES });
        const frames = (async function* () {
            for await (const png of readPngs(reader.proc.stdout)) yield { png, repeat: 1 };
        })();
        const sample = await readChunk(frames, dir, 1, SAMPLE_FRAMES).finally(() => stop(reader));
        if (!sample) throw new Error('No frames could be read from this video.');

        const started = Date.now();
        const upscaler = startUpscaler(job, options.ai, model, options.scale, 0, sample);
        const times = () => fs.readdirSync(sample.outDir).map(name => fs.statSync(path.join(sample.outDir, name)).mtimeMs).sort((a, b) => a - b);
        // Slow models: a few frames are enough
        const timer = setInterval(() => {
            if (Date.now() - started > limits.sampleMs && times().length >= 6) upscaler.kill();
        }, 500);
        await upscaler.done;
        clearInterval(timer);

        const done = times();
        if (done.length === 0) throw new Error(`Real-ESRGAN could not upscale a test frame: ${lastLine(upscaler.output)}`);
        const { first, perFrame } = measureSpeed(done.map(time => (time - started) / 1000));
        const chunks = Math.ceil(total / chunkFrames(source, model.modelScale(options.scale)));
        const seconds = Math.round(total * perFrame + chunks * Math.max(0, first - perFrame));
        return { seconds, frames: total, secondsPerFrame: Number(perFrame.toFixed(3)) };
    } finally {
        removeFolder(dir);
    }
}

// ─── One frame, to compare before and after ─────────────────────────
/** Save a PNG as a JPEG of the given size. */
async function toJpeg(job, ffmpegPath, input, output, { width, height }, grain = false, bars = []) {
    const convert = run(job, ffmpegPath, ['-y', '-v', 'error', '-nostdin', '-i', input,
        '-vf', `scale=${width}:${height}:flags=lanczos+accurate_rnd,${grain ? `format=yuv444p,${GRAIN},` : ''}${bars.map(bar => `${bar},`).join('')}setsar=1`, '-pix_fmt', 'yuvj444p', '-q:v', '2', output],
    { stdio: ['ignore', 'ignore', 'pipe'] });
    if (await convert.done !== 0) throw new Error(`Could not save the picture: ${lastLine(convert.output)}`);
    return fs.promises.readFile(output);
}

/**
 * The frame at options.at, before and after, made like an export makes it.
 * task is cancelled like a job. options: { ai, ffmpegPath, model, look, scale, resolution, deinterlace, denoise, at,
 * frame: { width, height } of a result with its own shape, picture: see place() in project.js, view: of the clip, see viewOf() there,
 * studies, number: of the frame, if the view has effects }
 * Returns JPEGs: { before, after, from: { width, height }, to: { width, height } }
 */
async function upscaleFrame(task, target, options, onProgress = () => {}) {
    const look = lookOf(options);
    const job = Object.assign(task, { inputPath: target.inputPath, inputExt: target.inputExt });
    const model = { ...MODELS[options.model], dir: options.ai.models[options.model] };
    const dir = path.join(TEMP_DIR, `compare_${target.id}`);
    const readFrame = async (source, filters, name) => {
        const reader = startReader(job, options.ffmpegPath, source, filters, new DamageLog(), { seek: options.at, frames: 1 });
        const frames = (async function* () {
            for await (const png of readPngs(reader.proc.stdout)) yield { png, repeat: 1 };
        })();
        const chunk = await readChunk(frames, path.join(dir, name), 1, 1).finally(() => stop(reader));
        control.throwIfCancelled(job);
        if (!chunk) throw new Error('There is no readable picture at this position.');
        return chunk;
    };
    const fileOf = (chunk, folder) => path.join(chunk[folder], chunk.names[0]);

    try {
        const source = await probeSource(job.inputPath);
        const { frame, picture, view = {} } = options;
        const whole = outputSize(source, 1, 'source').picture;
        const shown = seen({ width: source.width, height: source.height, displayWidth: whole.width, displayHeight: whole.height }, view);
        const from = { width: shown.displayWidth, height: shown.displayHeight };
        const to = frame || outputSize(source, options.scale, options.resolution).picture;
        const placeIn = (size) => ({ source, view, fit: place(size, { displayWidth: from.width, displayHeight: from.height }, picture) });
        const steady = steadyFilters(view, options.studies, [{ in: options.number, out: options.number + 1 }], dir);
        const original = await readFrame(source, { view, steady }, 'original');
        let small = from;
        if (frame) { // the same part of the picture, at the size it has in the file
            const factor = from.width / placeIn(frame).fit.width;
            const even = (n) => Math.max(2, Math.round(n * factor / 2) * 2);
            small = { width: even(frame.width), height: even(frame.height) };
            original.segment = { ...placeIn(small), plain: true };
            await mixChunk(job, options.ffmpegPath, look, original, small, { processes: [] });
        }
        const before = await toJpeg(job, options.ffmpegPath, fileOf(original, frame ? 'outDir' : 'inDir'), path.join(dir, 'before.jpg'), small);

        const chunk = await readFrame(source, { ...options, steady }, 'cleaned');
        if (frame) chunk.segment = placeIn(frame);
        keepPlain(chunk, look);
        await upscaleChunk(job, options.ai, model, options.scale, chunk, {
            level: 0,
            onOutput: (data) => {
                const percent = String(data).match(/([\d.]+)%/);
                if (percent) onProgress(Math.round(Number(percent[1])));
            },
        });
        await mixChunk(job, options.ffmpegPath, look, chunk, to, { processes: [] });
        const after = await toJpeg(job, options.ffmpegPath, fileOf(chunk, 'outDir'), path.join(dir, 'after.jpg'), to, look.grain, frame ? barFilters(placeIn(frame).fit) : []);
        return { before, after, from: view.turn % 180 ? { width: (view.crop || source).height, height: (view.crop || source).width } : { width: (view.crop || source).width, height: (view.crop || source).height }, to };
    } finally {
        removeFolder(dir);
    }
}

module.exports = {
    checkAIAvailability, findUpscaler, processVideoWithAI, estimateTime, upscaleFrame, createEnlarger,
    sourceArgs, clockArgs, skipWrongTimes, hasSteadyClock, clockFix, toNumber, probeSource, probeColours, run, stop, lastLine, lastError, HARMLESS, DamageLog,
    parseGpus, gpuRank, pickFrameRate, isOnItsSide, describeSource, outputSize, placeFilter, barFilters, upscalerSettings, measureSpeed, MODELS, LOOKS, limits, TEMP_DIR,
};
