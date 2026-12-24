/**
 * Phase 1 guarantees, tested through the real server.js route handlers.
 * Express, FFmpeg and the other packages are replaced by small fakes, so no
 * install, GPU or video is needed. All files live in a system temp folder.
 *
 * Run: npm test
 */
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ─── Fakes ──────────────────────────────────────────────────────────
const routes = {};
const encodes = []; // every FFmpeg run, finished by hand with succeed() or fail()

const express = () => ({
    use() {}, listen() {},
    get(url, ...handlers) { routes[`GET ${url}`] ??= handlers.at(-1); },
    post(url, ...handlers) { routes[`POST ${url}`] = handlers.at(-1); },
});
express.json = express.static = () => () => {};

const multer = () => ({ single: () => () => {} });
multer.diskStorage = () => ({});
multer.MulterError = class extends Error {};

function ffmpeg() {
    const on = {};
    const cmd = new Proxy({}, {
        get: (_, method) => (...args) => {
            if (method === 'on') (on[args[0]] ??= []).push(args[1]);
            if (method === 'save') {
                fs.writeFileSync(args[0], 'encoded');
                encodes.push({
                    file: args[0],
                    succeed: () => on.end.forEach(fn => fn()),
                    fail: () => on.error.forEach(fn => fn(new Error('encode failed'))),
                });
            }
            return cmd;
        },
    });
    return cmd;
}
ffmpeg.setFfmpegPath = ffmpeg.setFfprobePath = () => {};
ffmpeg.ffprobe = (file, cb) => cb(new Error('not needed'));

const fakes = {
    express, multer, uuid: { v4: () => 'id' }, 'fluent-ffmpeg': ffmpeg,
    child_process: { spawn() { throw new Error('no GPU check in tests'); } },
};
const realLoad = Module._load;
Module._load = function (name, ...rest) {
    return fakes[name] || realLoad.call(this, name, ...rest);
};

// ─── Setup ──────────────────────────────────────────────────────────
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videoforge-test-'));
const oldOutputs = path.join(root, 'old-app', 'outputs');
const exportDir = path.join(root, 'Videos', 'VideoForge');
const workDir = path.join(root, 'work');
const uploadDir = path.join(workDir, 'uploads');
const tempDir = path.join(workDir, 'temp');

fs.mkdirSync(oldOutputs, { recursive: true });
process.chdir(path.dirname(oldOutputs)); // the old version used the current folder
const paths = require('../paths');
paths.configure({ exportDir, workDir });
const { jobs, cleanupOldFiles } = require('../server');
Module._load = realLoad;

const tick = () => new Promise(resolve => setImmediate(resolve));

function write(file, content = 'data') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
}

function makeOld(...targets) {
    const old = new Date(Date.now() - 5 * 60 * 60 * 1000);
    targets.forEach(t => fs.utimesSync(t, old, old));
}

function call(route, body = {}) {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; } };
    routes[route]({ body, params: {}, query: {} }, res);
    return { code: res.code, ...res.body };
}

function addJob(id, status = 'uploaded') {
    const inputPath = write(path.join(uploadDir, `${id}.avi`));
    const job = { originalName: 'clip.avi', inputPath, inputExt: '.avi', status, startTime: 0 };
    jobs.set(id, job);
    return job;
}

const convert = (id, extra) => call('POST /api/convert', { id, outputName: 'clip', ...extra });
const read = (name) => fs.readFileSync(path.join(exportDir, name), 'utf8');
const cleaners = { 'clear cache': () => call('POST /api/clear-cache'), 'cleanup timer': cleanupOldFiles };

beforeEach(async () => {
    while (encodes.length) { encodes.shift().fail(); await tick(); } // empty the queue
    jobs.clear();
    [exportDir, uploadDir, tempDir].forEach(d => {
        fs.rmSync(d, { recursive: true, force: true });
        fs.mkdirSync(d, { recursive: true });
    });
});
after(() => {
    process.chdir(os.tmpdir());
    fs.rmSync(root, { recursive: true, force: true });
});

// ─── 1. Exports are never cleaned ───────────────────────────────────
for (const [name, clean] of Object.entries(cleaners)) {
    test(`${name} keeps exports but removes old work files`, () => {
        const exported = write(path.join(exportDir, 'holiday.mp4'));
        const upload = write(path.join(uploadDir, 'leftover.avi'));
        const frames = path.join(tempDir, 'leftover');
        write(path.join(frames, 'frames_input', 'frame_000001.jpg'));
        makeOld(exported, upload, frames);

        clean();

        assert.ok(fs.existsSync(exported));
        assert.ok(!fs.existsSync(upload));
        assert.ok(!fs.existsSync(frames));
    });
}

test('exports cannot be saved inside the work folders', () => {
    addJob('a');
    const inside = path.join(tempDir, 'mine');
    assert.equal(convert('a', { outputDir: inside }).code, 400);
    assert.equal(call('POST /api/set-output-path', { outputDir: inside }).code, 400);
    assert.ok(!fs.existsSync(inside));
});

// ─── 2. Running and queued jobs keep their files ────────────────────
for (const [name, clean] of Object.entries(cleaners)) {
    for (const status of ['converting', 'queued']) {
        test(`${name} keeps all files of a ${status} job`, () => {
            const job = addJob('busy', status);
            const frames = path.join(tempDir, 'busy');
            const frame = write(path.join(frames, 'frames_output', 'frame_000001.jpg'));
            const preview = write(path.join(tempDir, 'preview_busy.mp4'));
            makeOld(job.inputPath, frames, preview);

            clean();

            assert.ok(fs.existsSync(job.inputPath));
            assert.ok(fs.existsSync(frame));
            assert.ok(fs.existsSync(preview));
            assert.ok(jobs.has('busy'));
        });
    }
}

// ─── 3. Names never collide ─────────────────────────────────────────
test('jobs queued together with one name get _1, _2, _3', async () => {
    write(path.join(exportDir, 'clip.mp4'), 'first export');
    const names = ['a', 'b', 'c'].map(id => { addJob(id); return convert(id).outputFileName; });
    assert.deepEqual(names, ['clip_1.mp4', 'clip_2.mp4', 'clip_3.mp4']);
    await tick();
    assert.equal(encodes.length, 2); // two run, the third waits

    while (encodes.length) { encodes.shift().succeed(); await tick(); }

    assert.equal(read('clip.mp4'), 'first export');
    assert.deepEqual(fs.readdirSync(exportDir).sort(), ['clip.mp4', 'clip_1.mp4', 'clip_2.mp4', 'clip_3.mp4']);
});

test('a file that appears during the encode is not overwritten', async () => {
    const job = addJob('a');
    assert.equal(convert('a').outputFileName, 'clip.mp4');
    write(path.join(exportDir, 'clip.mp4'), 'from another program');
    await tick();
    encodes.shift().succeed();
    await tick();
    assert.equal(read('clip.mp4'), 'from another program');
    assert.equal(read('clip_1.mp4'), 'encoded');
    assert.equal(job.outputFileName, 'clip_1.mp4');
});

test('a failed export leaves existing files alone and no partial file', async () => {
    write(path.join(exportDir, 'clip.mp4'), 'first export');
    const job = addJob('a');
    convert('a');
    await tick();
    encodes.shift().fail();
    await tick();
    assert.equal(job.status, 'error');
    assert.deepEqual(fs.readdirSync(exportDir), ['clip.mp4']);
    assert.equal(read('clip.mp4'), 'first export');
});

// ─── 4. The old outputs folder is left alone ────────────────────────
test('files in the old outputs folder stay untouched', async () => {
    const old = write(path.join(oldOutputs, 'clip.mp4'), 'old export');
    makeOld(old);
    const before = fs.statSync(old).mtimeMs;

    Object.values(cleaners).forEach(clean => clean());
    addJob('a');
    convert('a');
    await tick();
    encodes.shift().succeed();
    await tick();

    assert.equal(fs.readFileSync(old, 'utf8'), 'old export');
    assert.equal(fs.statSync(old).mtimeMs, before);
    assert.deepEqual(fs.readdirSync(oldOutputs), ['clip.mp4']);
    assert.equal(read('clip.mp4'), 'encoded');
});
