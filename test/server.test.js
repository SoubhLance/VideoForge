/**
 * Lockdown, cancel, quit and AI rules, with the real server and FFmpeg.
 * Real-ESRGAN is replaced by fake-realesrgan.js, so no GPU is needed.
 */
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const paths = require('../paths');
const { startServer, probe, isRunning } = require('./helpers');
const { createGuard } = require('../security');

const token = 'test-token';
const bundled = path.join(__dirname, '..', 'tools', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
let server, longClip, shortClip;

before(async () => {
    server = await startServer({ token, ai: true });
    await server.ready();
    longClip = server.makeClip({ seconds: 20, size: '1280x720' });
    shortClip = server.makeClip({ seconds: 2 });
});
afterEach(async () => {
    for (const job of server.app.activeJobs()) job.cancelRequested || await cancel(idOf(job));
});
after(() => server.close());

const idOf = (job) => [...server.app.jobs].find(([, j]) => j === job)[0];
// FFprobe also runs during a job, so find a process by its output
const lastProcess = (output) => server.spawned.findLast(p => p.spawnargs.some(arg => arg.includes(output)));
const cancel = (id) => server.api(`/api/cancel/${id}`, {});
const state = async (id) => (await server.api('/api/jobs'))[id];
const partFiles = () => fs.existsSync(server.exportDir)
    ? fs.readdirSync(server.exportDir).filter(f => f.includes('.part')) : [];
const tempFiles = () => fs.readdirSync(path.join(server.workDir, 'temp')).filter(f => !f.startsWith('_gputest'));

async function until(check, what) {
    for (const end = Date.now() + 20000; Date.now() < end;) {
        const value = await check();
        if (value) return value;
        await new Promise(r => setTimeout(r, 20));
    }
    throw new Error(`Timed out waiting for ${what}`);
}

/** Start a slow export and wait until FFmpeg is really writing. */
async function startSlowExport(outputName) {
    const id = await server.upload(longClip);
    await server.convert(id, { format: 'webm', quality: 'high', outputName });
    return id;
}

// ─── Lockdown ───────────────────────────────────────────────────────
function request(headers, options = {}) {
    return new Promise((resolve, reject) => {
        const { port } = new URL(server.base);
        http.request({ host: '127.0.0.1', port, path: '/api/jobs', headers, ...options },
            res => { res.resume(); resolve(res); }).on('error', reject).end();
    });
}

test('the server only listens on this computer', () => {
    assert.equal(server.address.address, '127.0.0.1');
});

test('requests need the token, the right host and the right origin', async () => {
    const good = { 'x-videoforge-token': token };
    assert.equal((await request(good)).statusCode, 200);
    assert.equal((await request({})).statusCode, 403);
    assert.equal((await request({ 'x-videoforge-token': 'wrong' })).statusCode, 403);
    assert.equal((await request({}, { path: '/' })).statusCode, 403);
    assert.equal((await request({ ...good, Host: 'evil.example' })).statusCode, 403);
    assert.equal((await request({ ...good, Origin: 'https://evil.example' })).statusCode, 403);
    assert.equal((await request({ ...good, Origin: 'null' })).statusCode, 403);
    const res = await request(good, { path: '/' });
    assert.match(res.headers['content-security-policy'], /script-src 'self';/);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('browser mode refuses other websites without a token', () => {
    const guard = createGuard({ port: 3000, token: null });
    const status = (path, headers) => {
        let code = 200;
        const res = { status(c) { code = c; return this; }, json() {}, setHeader() {} };
        guard({ path, headers: { host: 'localhost:3000', ...headers } }, res, () => {});
        return code;
    };
    assert.equal(status('/api/jobs', { 'sec-fetch-site': 'same-origin' }), 200);
    assert.equal(status('/api/clear-cache', { origin: 'https://evil.example' }), 403);
    assert.equal(status('/api/stream/x', { 'sec-fetch-site': 'cross-site' }), 403);
    assert.equal(status('/api/stream/x', { 'sec-fetch-site': 'same-site' }), 403);
    assert.equal(status('/', { 'sec-fetch-site': 'cross-site' }), 200); // a normal link
});

test('the folder list is off in the desktop app', async () => {
    await assert.rejects(server.api('/api/browse-dirs'), /Not available/);
});

test('the real export path is reported', async () => {
    assert.equal((await server.api('/api/output-path')).path, server.exportDir);
});

// ─── Cancel: FFmpeg ─────────────────────────────────────────────────
test('cancel mid-encode stops FFmpeg, cleans up and allows exporting again', async () => {
    const id = await startSlowExport('cancel-me');
    const running = await until(async () => {
        const s = await state(id);
        return s.progress > 0 && s.speed && s;
    }, 'progress');
    assert.equal(running.fileName, path.basename(longClip));
    assert.equal(running.status, 'converting');
    assert.match(running.speed, /^[\d.]+x$/);
    assert.ok(running.eta >= 0 && running.elapsed >= 0);
    assert.equal(partFiles().length, 1);
    const { pid } = lastProcess('.part.webm');
    assert.ok(isRunning(pid));

    assert.equal((await cancel(id)).status, 'cancelled');

    assert.ok(!isRunning(pid));
    assert.deepEqual(partFiles(), []);
    assert.equal((await state(id)).stage, 'Cancelled');

    await server.convert(id, { format: 'wav', outputName: 'cancel-me' });
    const job = await server.waitFor(id, ['done', 'error']);
    assert.equal(job.status, 'done', job.error);
    await assert.rejects(cancel(id), /not running/);
});

test('cancel right after starting works too', async () => {
    const id = await startSlowExport('too-early');
    assert.equal((await cancel(id)).status, 'cancelled');
    assert.deepEqual(partFiles(), []);
});

test('cancelling frees the queue slot, and a queued job can be cancelled', async () => {
    const ids = [];
    for (const name of ['q1', 'q2', 'q3', 'q4']) ids.push(await startSlowExport(name));
    assert.deepEqual(ids.map(id => server.app.jobs.get(id).status), ['converting', 'converting', 'queued', 'queued']);

    assert.equal((await cancel(ids[2])).status, 'cancelled'); // was waiting
    assert.equal(server.app.jobs.get(ids[3]).status, 'queued');
    assert.equal((await cancel(ids[0])).status, 'cancelled'); // was running
    await server.waitFor(ids[3], ['converting']);
    assert.equal(server.app.jobs.get(ids[1]).status, 'converting');
    assert.equal(server.app.jobs.get(ids[2]).status, 'cancelled');
});

// ─── AI ─────────────────────────────────────────────────────────────
const toolFile = (name) => path.join(server.toolsDir, name);

test('cancel during AI upscaling stops it, removes the frames and frees the slot', async () => {
    const id = await server.upload(server.makeClip({ seconds: 6 })); // long enough to see a speed
    const waiting = await server.upload(shortClip);
    const options = { upscale: true, aiUpscale: true, upscaleMode: '2x' };
    await server.convert(id, { ...options, outputName: 'ai' });
    await server.convert(waiting, { ...options, outputName: 'ai-next' });
    const running = await until(async () => {
        const s = await state(id);
        return s.speed && s;
    }, 'AI progress');
    assert.match(running.speed, /fps$/);
    const { pid } = lastProcess(path.join(id, '0', 'out'));
    assert.ok(isRunning(pid));
    assert.ok(tempFiles().includes(id));

    assert.equal((await cancel(id)).status, 'cancelled');

    assert.ok(!isRunning(pid));
    assert.ok(!tempFiles().includes(id));
    assert.deepEqual(partFiles(), []);

    const next = await server.waitFor(waiting, ['done', 'error']);
    assert.equal(next.status, 'done', next.error);
    await server.convert(id, { ...options, outputName: 'ai' });
    const again = await server.waitFor(id, ['done', 'error']);
    assert.equal(again.status, 'done', again.error);
    assert.ok(Math.abs(probe(again.outputPath).format.duration - 6) < 0.2);
    assert.deepEqual(tempFiles(), []);
});

test('an AI failure is an error, not a plain resize', async () => {
    fs.writeFileSync(toolFile('fail'), '');
    const id = await server.upload(shortClip);
    await server.convert(id, { upscale: true, aiUpscale: true, upscaleMode: '4x', outputName: 'ai-fail' });
    const job = await server.waitFor(id, ['done', 'error']);
    fs.unlinkSync(toolFile('fail'));
    assert.equal(job.status, 'error');
    assert.match(job.error, /Real-ESRGAN failed on frame 1 after 3 attempts: out of memory/);
    assert.ok(!fs.existsSync(path.join(server.exportDir, 'ai-fail.mp4')));
    assert.deepEqual([...partFiles(), ...tempFiles()], []);
});

test('the FFmpeg in tools/ is used, not the one on PATH', { skip: !fs.existsSync(bundled) && 'run "node setup-tools.js" first' }, async () => {
    const id = await server.upload(shortClip);
    await server.convert(id, { format: 'mp4', outputName: 'bundled' });
    await server.waitFor(id, ['done', 'error']);
    const programs = server.spawned.map(p => p.spawnfile).filter(file => /ff(mpeg|probe)/.test(path.basename(file)));
    assert.deepEqual([...new Set(programs.map(file => path.dirname(file)))], [path.dirname(bundled)]);
    const licenses = await (await fetch(`${server.base}/api/licenses`, { headers: { 'x-videoforge-token': token } })).text();
    for (const text of ['Gyan Doshi', 'ffmpeg-9.0.2.tar.xz', 'TERMS AND CONDITIONS']) assert.ok(licenses.includes(text), text);
});

test('a failed export gives a plain reason and keeps the details', async () => {
    const clip = path.join(server.workDir, 'silent.mp4');
    spawnSync('ffmpeg', ['-y', '-i', shortClip, '-an', '-c', 'copy', clip]);
    const { id: silent } = server.app.importFile(clip);
    await server.convert(silent, { format: 'mp3', outputName: 'no sound' });
    const job = await server.waitFor(silent, ['done', 'error']);
    assert.equal(job.error, 'This file has no sound to export.');
    assert.match((await state(silent)).errorDetail, /ffmpeg|stream/i);

    const broken = path.join(server.workDir, 'broken.mp4');
    fs.writeFileSync(broken, 'not a video');
    const { id } = server.app.importFile(broken);
    await server.convert(id, { format: 'mp4', outputName: 'broken' });
    assert.equal((await server.waitFor(id, ['done', 'error'])).error, 'The source file is damaged and cannot be read.');
    assert.deepEqual(partFiles(), []);
});

test('the shown cache size is what clearing frees', async () => {
    const open = await server.upload(shortClip);
    await server.upload(longClip);
    const { bytes } = await server.api(`/api/cache?keep=${open}`);
    assert.ok(bytes >= fs.statSync(longClip).size);
    assert.equal((await server.api('/api/clear-cache', { keep: open })).freedBytes, bytes);
    assert.equal((await server.api(`/api/cache?keep=${open}`)).bytes, 0);
    assert.ok((await server.api('/api/cache')).bytes >= fs.statSync(shortClip).size); // the open file
});

test('without AI models, AI exports are refused and Denoise still works', async () => {
    const { modelDirs } = paths;
    paths.modelDirs = () => []; // the bundled model
    fs.renameSync(toolFile('models'), toolFile('hidden'));
    try {
        await server.api('/api/ai-check', {});
        const status = await server.ready();
        assert.equal(status.installed, false);
        assert.match(status.warning, /^AI not installed/);

        const id = await server.upload(shortClip);
        for (const upscaleMode of ['2x', '4x']) {
            await assert.rejects(server.convert(id, { upscale: true, upscaleMode }), /AI not installed/);
        }
        await server.convert(id, { upscale: true, upscaleMode: 'denoise', outputName: 'denoised' });
        assert.equal((await server.waitFor(id, ['done', 'error'])).status, 'done');
    } finally {
        paths.modelDirs = modelDirs;
        fs.renameSync(toolFile('hidden'), toolFile('models'));
        await server.api('/api/ai-check', {});
        await server.ready();
    }
});

// ─── Quit (last, because it stops the server) ───────────────────────
test('shutdown stops every process and leaves no partial files', async () => {
    const ids = [];
    for (const name of ['s1', 's2', 's3']) ids.push(await startSlowExport(name));
    const ai = await server.upload(shortClip);
    await server.convert(ai, { upscale: true, aiUpscale: true, upscaleMode: '2x', outputName: 's4' });
    await until(() => partFiles().length === 2 && tempFiles().includes(ai), 'running jobs');
    assert.equal(server.app.activeJobs().length, 4);

    await server.app.shutdown();

    assert.equal(server.app.activeJobs().length, 0);
    assert.deepEqual([...ids, ai].map(id => server.app.jobs.get(id).status), Array(4).fill('cancelled'));
    // Windows can give the number of an ended process to another program at once
    const alive = server.spawned.filter(p => p.exitCode === null && p.signalCode === null && isRunning(p.pid));
    assert.deepEqual(alive.map(p => p.spawnargs.join(' ')), []);
    assert.deepEqual([...partFiles(), ...tempFiles()], []);
});
