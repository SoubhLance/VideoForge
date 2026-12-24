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
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const ffmpeg = require('fluent-ffmpeg');
const control = require('./job-control');
const paths = require('./paths');
const { EXE_NAME, missingModels } = require('./ai-tools');
const { LABELS, chooseEncoders, encoderOptions, testEncoder } = require('./encoders');

const TEMP_DIR = paths.tempDir;
const ATTEMPTS = 3;                // per frame
const CHUNK_PIXELS = 600e6;        // enlarged pixels per chunk, roughly 0.2 to 1 GB of PNG
const MAX_CHUNK_FRAMES = 240;
const limits = { gpuCheckMs: 60000, sampleMs: 15000 }; // changed by the tests

const MODELS = {
    // x4plus only gives correct pictures at 4x, so 2x is made by shrinking the 4x result
    real: { name: 'realesrgan-x4plus', modelScale: () => 4 },
    fast: { name: 'realesr-animevideov3', modelScale: scale => scale },
};

// ─── Processes ──────────────────────────────────────────────────────
/** Start a program that is stopped by cancel and quit. done never rejects. */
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

async function detectGpu(exePath) {
    const input = path.join(TEMP_DIR, '_gputest_in.png');
    const output = path.join(TEMP_DIR, '_gputest_out.png');
    fs.mkdirSync(TEMP_DIR, { recursive: true });
    fs.writeFileSync(input, TEST_IMAGE);

    const test = run({}, exePath, ['-i', input, '-o', output, '-v'], { cwd: path.dirname(exePath) });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; test.kill(); }, limits.gpuCheckMs);
    const code = await test.done;
    clearTimeout(timer);
    for (const file of [input, output]) fs.rmSync(file, { force: true });

    const problem = checkProblem(test, code, timedOut);
    // The names are printed before the test, so they count even if it was slow or failed
    const gpus = parseGpus(test.output);
    const gpu = [...gpus].sort((a, b) => gpuRank(b.name) - gpuRank(a.name))[0] || null;
    if (!gpu) return { gpu, gpus, warning: `No GPU for AI: ${problem || 'Real-ESRGAN ran, but listed no Vulkan GPU.'}` };
    return { gpu, gpus, warning: problem && `${gpu.name} was found, but its test had a problem: ${problem}` };
}

function checkProblem(test, code, timedOut) {
    if (test.startError) return `Real-ESRGAN could not start (${test.startError.message}).`;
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

async function checkAIAvailability() {
    const exePath = paths.toolDirs().map(findExe).find(Boolean) || null;
    const missing = exePath ? missingModels(path.dirname(exePath)) : [];
    if (!exePath || missing.length > 0) {
        return {
            available: false, installed: false, path: null, gpu: null, gpus: [],
            warning: exePath
                ? `AI not installed: model files are missing (${missing.join(', ')}).`
                : 'AI not installed: Real-ESRGAN was not found.',
        };
    }
    const result = await detectGpu(exePath).catch(err => ({ gpu: null, gpus: [], warning: `No GPU for AI: ${err.message}` }));
    return { available: Boolean(result.gpu), installed: true, path: exePath, ...result };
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

function describeSource(metadata) {
    const video = metadata.streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    if (!video) throw new Error('This file has no video to upscale.');
    let { width, height } = video;
    let shape = (width / height) * (toNumber(video.sample_aspect_ratio) || 1);
    const rotation = Number(video.side_data_list?.find(d => d.rotation !== undefined)?.rotation || 0);
    if (Math.abs(rotation) % 180 === 90) { // FFmpeg turns the picture while reading
        [width, height] = [height, width];
        shape = 1 / shape;
    }
    const matrix = { bt709: 'bt709', bt2020nc: 'bt2020', smpte170m: 'bt601', bt470bg: 'bt601' }[video.color_space]
        || (height >= 720 ? 'bt709' : 'bt601');
    const fps = pickFrameRate(video);
    const duration = Number(metadata.format.duration) || Number(video.duration) || 0;
    return {
        width, height, shape, matrix, fps, duration,
        frames: Math.round(duration * toNumber(fps)),
        hasAudio: metadata.streams.some(s => s.codec_type === 'audio'),
    };
}

function probeSource(inputPath) {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(inputPath, (err, metadata) => {
            if (err) return reject(new Error(`Could not read the video: ${err.message}`));
            try { resolve(describeSource(metadata)); } catch (e) { reject(e); }
        });
    });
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

// ─── Read frames ────────────────────────────────────────────────────
const sourceArgs = (job) => [...(job.inputExt === '.dat' ? ['-f', 'mpeg'] : []), '-i', job.inputPath];

function startReader(job, ffmpegPath, source, { deinterlace, denoise }, { seek = 0, frames = 0 } = {}) {
    const filters = [
        deinterlace && 'yadif=0:-1:0',
        denoise && 'hqdn3d=2:1.5:3:3',
        // Fills gaps by repeating a frame, so the picture never runs ahead of the sound
        `fps=${source.fps}:start_time=0`,
        `scale=in_color_matrix=${source.matrix}:flags=lanczos+accurate_rnd+full_chroma_int`,
        'format=rgb24',
    ].filter(Boolean);
    return run(job, ffmpegPath, ['-v', 'error', '-nostdin', ...(seek ? ['-ss', `${seek}`] : []), ...sourceArgs(job),
        '-map', '0:V:0', '-vf', filters.join(','), ...(frames ? ['-frames:v', `${frames}`] : []),
        '-c:v', 'png', '-compression_level', '1', '-f', 'image2pipe', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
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

function startUpscaler(job, ai, modelName, modelScale, inDir, outDir) {
    return run(job, ai.path, ['-i', inDir, '-o', outDir, '-n', modelName, '-s', `${modelScale}`,
        '-g', `${ai.gpu.id}`, '-f', 'png', '-j', '1:2:2'], { cwd: path.dirname(ai.path), stdio: ['ignore', 'ignore', 'pipe'] });
}

/** Upscale all frames in chunk.inDir. Retries bad frames, and throws if one stays bad. */
async function upscaleChunk(job, ai, modelName, modelScale, chunk) {
    let todo = chunk.names;
    let reason = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
        const upscaler = startUpscaler(job, ai, modelName, modelScale, chunk.inDir, chunk.outDir);
        const code = await upscaler.done;
        control.throwIfCancelled(job);

        // After a Vulkan error the program still writes pictures, but they are garbage
        const gpuFailed = /^vk\w+ failed.*$/m.test(upscaler.output);
        const bad = todo.filter(name => gpuFailed
            || !isGoodFrame(path.join(chunk.outDir, name), chunk.width * modelScale, chunk.height * modelScale));
        for (const name of todo) fs.rmSync(path.join(bad.includes(name) ? chunk.outDir : chunk.inDir, name), { force: true });
        if (bad.length === 0) return;

        todo = bad;
        reason = upscaler.startError?.message || (upscaler.output.match(/^.*failed.*$/m) || [])[0] || lastLine(upscaler.output) || `exit code ${code}`;
        console.warn(`[AI] ${bad.length} frame(s) failed, attempt ${attempt} of ${ATTEMPTS}: ${reason}`);
    }
    throw new Error(`Real-ESRGAN failed on frame ${Number.parseInt(todo[0], 10)} after ${ATTEMPTS} attempts: ${reason}`);
}

// ─── Encode ─────────────────────────────────────────────────────────
/** The first encoder that works at this size. Tested now, not hours into the job. */
async function pickEncoder({ ffmpegPath, format, settings, gpuEncoders }, { width, height }) {
    if (settings.vcodec !== 'libx264') return settings.vcodec;
    for (const name of chooseEncoders(format, Math.max(width, height), gpuEncoders)) {
        if (name === 'libx264' || await testEncoder(ffmpegPath, name, `${width}x${height}`)) return name;
    }
}

function startWriter(job, options, source, encoder, { picture, frame }) {
    const { ffmpegPath, format, settings, partPath } = options;
    const filters = [
        `scale=${picture.width}:${picture.height}:flags=lanczos+accurate_rnd:out_color_matrix=bt709:out_range=tv`,
        'format=yuv420p', 'setsar=1',
        `pad=${frame.width}:${frame.height}:(ow-iw)/2:(oh-ih)/2`,
        'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
    ];
    const audio = source.hasAudio ? [
        '-map', '1:a:0', '-c:a', settings.acodec, ...(format === '3gp' ? [] : ['-b:a', settings.audioBitrate]),
        '-af', 'aresample=async=1:first_pts=0', // keeps a late start and gaps in the sound
    ] : [];
    const writer = run(job, ffmpegPath, ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:1',
        '-f', 'image2pipe', '-c:v', 'png', '-framerate', source.fps, '-i', 'pipe:0', ...sourceArgs(job),
        '-map', '0:v:0', '-vf', filters.join(','), '-c:v', encoder, ...encoderOptions(encoder, format, settings),
        ...audio, ...settings.extraArgs, partPath], { stdio: ['pipe', 'pipe', 'pipe'] });

    writer.written = 0; // frames FFmpeg says it encoded
    writer.proc.stdout.on('data', (data) => {
        for (const [, n] of String(data).matchAll(/^frame=\s*(\d+)/gm)) writer.written = Number(n);
    });
    writer.proc.stdin.on('error', () => {}); // reported by its exit code
    writer.failed = writer.done.then((code) => {
        throw new Error(`Encoding failed: ${writer.startError?.message || lastLine(writer.output) || `exit code ${code}`}`);
    });
    writer.failed.catch(() => {});
    return writer;
}

/** Send a finished chunk to the encoder and delete its files. */
async function writeChunk(writer, chunk) {
    for (const name of chunk.names) {
        const file = path.join(chunk.outDir, name);
        const data = await fs.promises.readFile(file);
        if (!writer.proc.stdin.write(data)) {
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

function chunkFrames(source, modelScale) {
    const pixels = source.width * source.height * modelScale * modelScale;
    return Math.min(MAX_CHUNK_FRAMES, Math.max(4, Math.floor(CHUNK_PIXELS / pixels)));
}

/** Save the next frames to disk. Returns null at the end of the video. */
async function readChunk(pngs, dir, firstFrame, count) {
    const chunk = { dir, inDir: path.join(dir, 'in'), outDir: path.join(dir, 'out'), names: [] };
    while (chunk.names.length < count) {
        const { value: png, done } = await pngs.next();
        if (done) break;
        if (chunk.names.length === 0) {
            for (const d of [chunk.inDir, chunk.outDir]) fs.mkdirSync(d, { recursive: true });
            chunk.width = png.readUInt32BE(16);
            chunk.height = png.readUInt32BE(20);
        }
        const name = `${String(firstFrame + chunk.names.length).padStart(8, '0')}.png`;
        await fs.promises.writeFile(path.join(chunk.inDir, name), png);
        chunk.names.push(name);
    }
    return chunk.names.length > 0 ? chunk : null;
}

/** Real-ESRGAN prints no frame numbers, so count its files for the progress. */
function watchProgress(job, state, total) {
    const timer = setInterval(async () => {
        const current = state.chunk ? await fs.promises.readdir(state.chunk.outDir).catch(() => []) : [];
        const done = state.finished + (state.chunk ? Math.min(current.length, state.chunk.names.length) : 0);
        if (done === 0 || state.stopped) return;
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

// ─── The whole job ──────────────────────────────────────────────────
/**
 * options: { ai, ffmpegPath, gpuEncoders, format, settings, resolution, scale (2 or 4),
 *            model ('real' or 'fast'), deinterlace, denoise, partPath }
 */
async function processVideoWithAI(job, options) {
    const model = MODELS[options.model];
    const modelScale = model.modelScale(options.scale);
    const dir = path.join(TEMP_DIR, job.id); // not the file name: two sources may share one
    const processes = [];
    let stopWatching = () => {};

    try {
        job.stage = 'Reading the video';
        const source = await probeSource(job.inputPath);
        const size = outputSize(source, options.scale, options.resolution);
        const encoder = await pickEncoder(options, size.frame);
        control.throwIfCancelled(job);
        job.encoder = LABELS[encoder];

        const reader = startReader(job, options.ffmpegPath, source, options);
        const writer = startWriter(job, options, source, encoder, size);
        processes.push(reader, writer);

        const perChunk = chunkFrames(source, modelScale);
        const pngs = readPngs(reader.proc.stdout);
        const read = (index) => {
            const chunk = readChunk(pngs, path.join(dir, `${index}`), index * perChunk + 1, perChunk);
            chunk.catch(() => {}); // handled when awaited below
            return chunk;
        };

        // While the GPU works on one chunk, the next is read and the previous is encoded
        const state = { finished: 0, chunk: null };
        stopWatching = watchProgress(job, state, source.frames);
        let next = read(0);
        let writing = Promise.resolve();
        for (let index = 1; ; index++) {
            const chunk = await next;
            control.throwIfCancelled(job);
            if (!chunk) break;
            next = read(index);
            state.chunk = chunk;
            await upscaleChunk(job, options.ai, model.name, modelScale, chunk);
            state.chunk = null;
            state.finished += chunk.names.length;
            await writing;
            writing = writeChunk(writer, chunk);
            writing.catch(() => {}); // handled by the next await
        }

        const code = await reader.done;
        if (code !== 0) throw new Error(`Reading the video failed: ${lastLine(reader.output) || `exit code ${code}`}`);
        if (state.finished === 0) throw new Error('No frames could be read from this video.');
        stopWatching();
        job.stage = 'Finishing the video';
        job.speed = job.eta = null;
        await writing;
        await finishWriter(writer, state.finished, encoder);
    } catch (err) {
        throw job.cancelRequested ? new control.CancelledError() : err;
    } finally {
        stopWatching();
        await Promise.all(processes.map(stop));
        removeFolder(dir);
    }
}

// ─── Time estimate ──────────────────────────────────────────────────
/** Upscale a few frames for real and work out how long the whole video takes. */
async function estimateTime(target, options) {
    const job = { inputPath: target.inputPath, inputExt: target.inputExt };
    const model = MODELS[options.model];
    const modelScale = model.modelScale(options.scale);
    const dir = path.join(TEMP_DIR, `estimate_${target.id}`);
    try {
        const source = await probeSource(job.inputPath);
        const seek = Math.floor(source.duration / 3); // the start is often black
        const reader = startReader(job, options.ffmpegPath, source, options, { seek, frames: 24 });
        const sample = await readChunk(readPngs(reader.proc.stdout), dir, 1, 24).finally(() => stop(reader));
        if (!sample) throw new Error('No frames could be read from this video.');

        const started = Date.now();
        const upscaler = startUpscaler(job, options.ai, model.name, modelScale, sample.inDir, sample.outDir);
        const times = () => fs.readdirSync(sample.outDir).map(name => fs.statSync(path.join(sample.outDir, name)).mtimeMs).sort((a, b) => a - b);
        // Slow models: a few frames are enough
        const timer = setInterval(() => {
            if (Date.now() - started > limits.sampleMs && times().length >= 5) upscaler.kill();
        }, 500);
        await upscaler.done;
        clearInterval(timer);

        const done = times();
        if (done.length === 0) throw new Error(`Real-ESRGAN could not upscale a test frame: ${lastLine(upscaler.output)}`);
        // Two frames are worked on at once and finish in pairs, so measure over whole pairs
        if (done.length > 2 && done.length % 2 === 0) done.pop();
        const first = (done[0] - started) / 1000;
        const perFrame = done.length > 1 ? (done.at(-1) - done[0]) / 1000 / (done.length - 1) : first;
        const chunks = Math.ceil(source.frames / chunkFrames(source, modelScale));
        const seconds = Math.round(source.frames * perFrame + chunks * Math.max(0, first - perFrame));
        return { seconds, frames: source.frames, secondsPerFrame: Number(perFrame.toFixed(3)) };
    } finally {
        removeFolder(dir);
    }
}

module.exports = {
    checkAIAvailability, processVideoWithAI, estimateTime,
    parseGpus, gpuRank, pickFrameRate, describeSource, outputSize, limits, TEMP_DIR,
};
