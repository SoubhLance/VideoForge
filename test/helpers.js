/** Starts the real server in a temp folder and talks to it over HTTP. */
require('./guard'); // first, before anything of the app is loaded
const childProcess = require('child_process');
const { execFileSync } = childProcess;
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videoforge-real-'));
const exportDir = path.join(root, 'exports');
const workDir = path.join(root, 'work');
// Before any other file is loaded: some keep these folders in a constant, and tests clean them
require('../paths').configure({ exportDir, workDir });

// The bundled FFmpeg comes first, so the tests also run on a PC without FFmpeg
process.env.PATH = path.join(__dirname, '..', 'tools') + path.delimiter + process.env.PATH;

// Remember every process the server starts, and swap Real-ESRGAN for the fake one.
// This must happen before the server is loaded.
const spawned = [];
const realSpawn = childProcess.spawn;
let isLossless = false; // H.264 without any loss, to compare pictures exactly
const encodeLossless = (value) => { isLossless = value; };
let brokenEncoders = [];
let previewStart = null; // stands in for the FFmpeg of the preview
const breakPreview = (start) => { previewStart = start; };
let readSpeed = 0; // of FFmpeg when it reads the clips of an edited video, in times the speed of playing. 0: no limit
const readSlowly = (speed = 0) => { readSpeed = speed; };
let hangs = () => false; // programs that start, but never do anything. Or it returns a script that runs instead
const hangWhen = (check = () => false) => { hangs = check; };
const breakEncoder = (...names) => { brokenEncoders = names; };
childProcess.spawn = (command, args, options) => {
    if (readSpeed && args.some(arg => /picture\.txt$/.test(arg))) args = args.flatMap(arg => (arg === '-i' ? ['-readrate', `${readSpeed}`, arg] : [arg]));
    if (isLossless && args.includes('libx264')) args = args.map((arg, i) => (args[i - 1] === '-crf' ? '0' : arg));
    if (previewStart && args.at(-1) === 'pipe:1') return previewStart(realSpawn, options);
    const instead = hangs(path.basename(command), args);
    const child = instead ? realSpawn(process.execPath, ['-e', instead === true ? 'setInterval(() => {}, 1000)' : instead], options)
        : path.basename(command).startsWith('realesrgan')
        ? realSpawn(process.execPath, [path.join(__dirname, 'fake-realesrgan.js'), ...args], options)
        : realSpawn(command, args.some(arg => brokenEncoders.includes(arg)) ? ['-broken'] : args, options);
    spawned.push(child);
    return child;
};

function isRunning(pid) {
    try { return process.kill(pid, 0); } catch (e) { return false; }
}

function installFakeAI(dir) {
    const models = path.join(dir, 'models');
    fs.mkdirSync(models, { recursive: true });
    fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'realesrgan-ncnn-vulkan.exe' : 'realesrgan-ncnn-vulkan'), 'x');
    for (const model of ['realesr-animevideov3-x2', 'realesr-animevideov3-x4', 'realesrgan-x4plus']) {
        for (const ext of ['.param', '.bin']) fs.writeFileSync(path.join(models, model + ext), 'x');
    }
}

function probe(file) {
    return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
}

async function startServer({ token = null, ai = false } = {}) {
    process.env.PORTABLE_EXECUTABLE_DIR = root; // searched first for tools/
    const toolsDir = path.join(root, 'tools');
    if (ai) installFakeAI(toolsDir);
    const app = require('../server');
    const instance = await app.start(0, { token });
    instance.keepAliveTimeout = 0; // making a clip can block longer than the 5 seconds a connection may rest
    const auth = token ? { 'x-videoforge-token': token } : {};
    const base = `http://localhost:${instance.address().port}`;

    const api = async (url, body) => {
        const res = await fetch(base + url, body ? {
            method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        } : { headers: auth });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        return data;
    };

    return {
        app, base, api, exportDir, workDir, toolsDir, spawned, address: instance.address(),
        makeClip({ seconds, size = '320x240' }) {
            const file = path.join(root, `clip-${seconds}-${size}.avi`);
            if (!fs.existsSync(file)) {
                execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=25:d=${seconds}`,
                    '-f', 'lavfi', '-i', `sine=d=${seconds}:r=44100`, '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'mp3', file]);
            }
            return file;
        },
        async upload(file) {
            const form = new FormData();
            form.append('video', new Blob([fs.readFileSync(file)], { type: 'video/x-msvideo' }), path.basename(file));
            const res = await fetch(`${base}/api/upload`, { method: 'POST', headers: auth, body: form });
            return (await res.json()).id;
        },
        /** Wait for the startup checks. */
        async ready() {
            for (const end = Date.now() + 120000; Date.now() < end;) {
                const status = await api('/api/ai-status');
                if (!status.checking && status.encoders) return status;
                await new Promise(r => setTimeout(r, 50));
            }
            throw new Error('The startup checks did not end');
        },
        convert: (id, options) => api('/api/convert', { id, ...options }),
        /** The limit is only there to end a test that hangs, so it is long enough for a slow PC. */
        async waitFor(id, states, timeoutMs = 180000) {
            for (const end = Date.now() + timeoutMs; Date.now() < end;) {
                const job = app.jobs.get(id);
                if (states.includes(job.status)) return job;
                await new Promise(r => setTimeout(r, 20));
            }
            const { status, stage } = app.jobs.get(id);
            throw new Error(`Timed out: ${status}, ${stage}`);
        },
        async close() {
            await app.shutdown();
            fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        },
    };
}

/** Skips a test that needs an NVIDIA card, and says so. The workflow accepts no other reason. status: see ready() */
function skipWithoutNvidia(t, { encoders }) {
    if (encoders.includes('NVENC H.264')) return false;
    t.skip('needs an NVIDIA GPU');
    return true;
}

/** Change the time of one packet. It is stored as 33 bits of a 90 kHz clock in 5 bytes. */
function breakPacketTime(data, streamId, from, seconds) {
    for (let pos = Math.floor(data.length * from); ; pos++) {
        if (data.readUInt32BE(pos) !== 0x100 + streamId) continue;
        let at = pos + 6;
        while (data[at] === 0xFF) at++;                 // filling
        if ((data[at] & 0xC0) === 0x40) at += 2;        // buffer size
        if (![2, 3].includes(data[at] >> 4)) continue;  // no time in this one
        const time = seconds * 90000;
        data[at] = (data[at] & 0xF0) | (Math.floor(time / 2 ** 30) << 1) | 1;
        data.writeUInt16BE((((time >>> 15) & 0x7FFF) << 1) | 1, at + 1);
        data.writeUInt16BE(((time & 0x7FFF) << 1) | 1, at + 3);
        return;
    }
}

module.exports = { breakPacketTime, skipWithoutNvidia, startServer, probe, isRunning, root, breakEncoder, breakPreview, hangWhen, readSlowly, encodeLossless };
