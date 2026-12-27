/** Safety stop for programs that hang, and temporary files after success, failure, cancel and a crash. */
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, isRunning, root, hangWhen, readSlowly } = require('./helpers');
const { VCD, makeClip } = require('./counter-clips');
const control = require('../job-control');
const storage = require('../storage');
const cutSound = require('../cut-sound');
const P = require('../public/project');

const work = path.join(root, 'work');
const crashed = { // written before the server starts, as if an earlier one crashed
    sound: path.join(work, 'temp', 'cut-999999-0123abcd'),
    copy: path.join(work, 'previews', `${'a'.repeat(32)}.999999-0123abcd.part.mp4`),
};
const others = { // not left by a crash
    running: path.join(work, 'temp', `cut-${process.ppid}-0123abcd`),
    finished: path.join(work, 'previews', `${'b'.repeat(32)}.mp4`),
    user: path.join(work, 'previews', 'my film.999999.mp4'),
};
const limits = { ...control.limits };
let server, clip;

before(async () => {
    for (const dir of [crashed.sound, others.running]) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'sound.pcm'), 'x');
    }
    fs.mkdirSync(path.join(work, 'previews'), { recursive: true });
    for (const file of [crashed.copy, others.finished, others.user]) fs.writeFileSync(file, 'x');
    server = await startServer({ ai: true });
    await server.ready();
    clip = await makeClip(path.join(root, 'disc.mpg'), 0, 750, [25, 1], VCD);
});
afterEach(() => { hangWhen(); readSlowly(); Object.assign(control.limits, limits); });
after(() => server.close());

const cutFolders = () => fs.readdirSync(path.join(work, 'temp')).filter(name => name.startsWith('cut-') && path.join(work, 'temp', name) !== others.running);
const parts = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.includes('.part')) : []);
function assertClean() {
    assert.deepEqual([...cutFolders(), ...parts(server.exportDir), ...parts(path.join(work, 'previews'))], []);
    assert.deepEqual(server.spawned.filter(({ pid, exitCode, signalCode }) => pid && exitCode === null && signalCode === null && isRunning(pid)).map(({ spawnargs }) => spawnargs.join(' ')), []);
}
async function until(check) {
    for (const end = Date.now() + 20000; Date.now() < end;) {
        const value = await check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out');
}
async function open() {
    const { id } = server.app.importFile(clip);
    await server.api(`/api/edit/${id}`, {});
    const info = await until(async () => { const state = await server.api(`/api/edit/${id}`); return !['waiting', 'running'].includes(state.state) && state; });
    return { id, info };
}
async function cutOf({ info }, from = 100, to = 200) {
    let project = P.create({ ...info, name: 'disc.mpg', path: clip });
    project = P.trim(project, 'i3', 'in', from).project;
    return P.trim(project, 'i3', 'out', to).project;
}

function movedOf(info, parts) {
    const project = P.create({ ...info, name: 'disc.mpg', path: clip });
    const [item] = project.layers[0].items;
    project.layers[0].items = parts.map(([inFrame, outFrame], i) => ({ ...item, id: `i${3 + i}`, inFrame, outFrame }));
    project.nextId = 3 + parts.length;
    return P.normalize(project);
}

test('a start deletes what a crash left, and nothing else', () => {
    for (const file of Object.values(crashed)) assert.equal(fs.existsSync(file), false, file);
    for (const file of Object.values(others)) assert.equal(fs.existsSync(file), true, file);
    fs.rmSync(others.finished);
});

test('only a lack of progress stops a job', async () => {
    const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const slow = {};
    const watch = control.watchStall(slow, { what: 'export', limitMs: 300 });
    for (let i = 0; i < 12; i++) { await wait(60); watch.progress('frames', i); }
    assert.equal(slow.stalled, undefined);
    watch.end();

    const stuck = {};
    let killed = false;
    control.track(stuck, () => { killed = true; });
    const other = control.watchStall(stuck, { what: 'export', limitMs: 300 });
    for (let i = 0; i < 12; i++) { await wait(60); other.progress('frames', 7); } // the same number again is no progress
    other.end();
    assert.ok(killed);
    assert.throws(() => control.throwIfCancelled(stuck), control.StalledError);

    const reading = {};
    const patient = control.watchStall(reading, { what: 'export', limitMs: 200 });
    patient.allow(control.limits.bytesPerMs * 5000); // 5 more seconds
    await wait(500);
    patient.end();
    assert.equal(reading.stalled, undefined);
});

test('sleep and a changed clock are not time without progress', async () => {
    const realNow = Date.now;
    const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    let moved = 0;
    Date.now = () => realNow() + moved;
    try {
        const healthy = {};
        const watch = control.watchStall(healthy, { what: 'export', limitMs: 500 });
        for (let i = 0; i < 10; i++) {
            await wait(50);
            moved += 8 * 3600 * 1000; // slept for 8 hours
            await wait(50); // the programs need a moment after waking up
            watch.progress('frames', i);
        }
        watch.end();
        assert.equal(healthy.stalled, undefined);

        const stuck = {};
        const other = control.watchStall(stuck, { what: 'export', limitMs: 300 });
        await wait(100);
        moved -= 24 * 3600 * 1000; // the clock was set back, and the job really hangs
        await wait(900);
        other.end();
        assert.ok(stuck.stalled);
    } finally {
        Date.now = realNow;
    }
});

const isExport = (args) => args.some(arg => /[\\/]exports[\\/].*\.part/.test(String(arg)));
const HANGS = {
    'plain export': { plain: true, when: (name, args) => isExport(args) },
    'sound of a cut': { when: (name, args) => args.includes('nut') && args.includes('pcm_s16le') },
    'second step of the sound': { when: (name, args) => args.includes('nut') && args.includes('s16le') && args.at(-1) === 'pipe:1' },
    'picture of a cut': { when: (name, args) => isExport(args) },
    'reader of moved clips': { moved: true, when: (name, args) => args.includes('rawvideo') && args.at(-1) === 'pipe:1' },
    'encoder of moved clips': { moved: true, when: (name, args) => isExport(args) },
    'Real-ESRGAN': { ai: true, when: (name) => name.startsWith('realesrgan') },
    'frame reader of the AI': { ai: true, when: (name, args) => args.includes('image2pipe') && args.includes('-compression_level') },
    'encoder of the AI': { ai: true, when: (name, args) => isExport(args) },
};
for (const [what, { plain, moved, ai, when }] of Object.entries(HANGS)) {
    test(`a hang is stopped, cleaned up and explained: ${what}`, async () => {
        const opened = await open();
        const project = plain ? undefined : moved ? movedOf(opened.info, [[300, 320], [100, 120], [10, 30]]) : await cutOf(opened);
        const options = { encoder: 'cpu', project, newJob: true, ...(ai ? { upscale: true, upscaleMode: '2x', aiModel: 'animation' } : {}) };
        Object.assign(control.limits, { stallMs: ai ? 60000 : 800, aiStallMs: ai ? 1500 : 60000 }); // AI has its own limit
        hangWhen(when);
        const { id } = await server.convert(opened.id, options);
        const job = await server.waitFor(id, ['done', 'error'], 20000);
        assert.equal(job.status, 'error');
        assert.match(job.error, /made no progress for .* stopped .* deleted/);
        assertClean();

        hangWhen(); // the queue goes on
        Object.assign(control.limits, limits);
        const again = await server.convert(opened.id, options);
        assert.equal((await server.waitFor(again.id, ['done', 'error'])).status, 'done');
        assertClean();
    });
}

test('a long way to a moved clip is progress, not a hang', async () => {
    const { id, info } = await open();
    const project = movedOf(info, [[690, 700], [600, 610]]); // a disc is read from its start again
    readSlowly(10); // 2.4 seconds to the nearer one, longer than the limit
    for (const options of [{}, { upscale: true, upscaleMode: '2x', aiModel: 'animation' }]) {
        Object.assign(control.limits, { stallMs: 1300, aiStallMs: 1300 });
        const seen = new Set();
        const job = await server.convert(id, { encoder: 'cpu', project, newJob: true, ...options });
        const end = await until(async () => {
            const { status, stage } = server.app.jobs.get(job.id);
            seen.add(stage);
            return ['done', 'error'].includes(status) && server.app.jobs.get(job.id);
        });
        assert.equal(end.status, 'done', end.error);
        assert.ok([...seen].some(stage => /Reading to the next clip/.test(stage)), [...seen].join());
        Object.assign(control.limits, limits);
    }
    assertClean();
});

test('a hang while a file is prepared for editing is stopped as well', async () => {
    const copy = path.join(root, 'other.mpg');
    fs.copyFileSync(clip, copy);
    const { id } = server.app.importFile(copy);
    control.limits.stallMs = 800;
    hangWhen((name, args) => args.at(-1).endsWith('.part.mp4'));
    await server.api(`/api/edit/${id}`, {});
    const info = await until(async () => { const state = await server.api(`/api/edit/${id}`); return state.state === 'error' && state; });
    assert.match(info.error, /preview copy made no progress/);
    assertClean();
});

test('a reader that has ended with unread sound does not hold an export forever', async () => {
    // The second program has enough after its first bytes, while more of the first one waits in the pipe. On a slow PC this happens by itself.
    hangWhen((name, args) => (args.includes('-copyts') && args.includes('pipe:0')
        ? 'process.stdin.once("data", () => { process.stdin.pause(); setTimeout(() => process.stdout.write(Buffer.alloc(4000)), 700); }); setInterval(() => {}, 1000)'
        : 'process.stdout.write(Buffer.alloc(350000))'));
    const file = path.join(root, 'unread.pcm');
    const source = { sampleRate: 44100, channels: 2, layout: 'stereo', num: 25, den: 1 };
    const saved = cutSound.saveSound({}, 'ffmpeg', source, [{ input: [], start: 0, end: 1, ranges: [{ first: 0, length: 1000, at: 0 }] }], file);
    const limit = new Promise((resolve, reject) => { setTimeout(reject, 15000, new Error('it still waits')).unref(); });
    assert.equal(await Promise.race([saved, limit]), file);
    assert.equal(fs.statSync(file).size, 4000);
});

test('a job that does not end after a cancel or a safety stop is given up', async () => {
    control.limits.endMs = 200;
    const never = new Promise(() => {});
    await assert.rejects(control.finish({ cancelRequested: true }, never), control.CancelledError);
    const stalled = new control.StalledError('no progress');
    await assert.rejects(control.finish({ stalled }, never), stalled);
    assert.equal(await control.finish({}, new Promise(resolve => setTimeout(resolve, 500, 'done'))), 'done'); // a job that goes on has no limit
});

test('too little space for the sound is said before anything is written', async () => {
    const opened = await open();
    const project = await cutOf(opened);
    const { reserveBytes } = cutSound.limits;
    cutSound.limits.reserveBytes = 1e15;
    try {
        const { id } = await server.convert(opened.id, { project, newJob: true });
        const job = await server.waitFor(id, ['done', 'error']);
        assert.match(job.error, /too little free space for the sound/);
        assertClean();
    } finally {
        cutSound.limits.reserveBytes = reserveBytes;
    }
});

test('the sound is there during a cut export, safe from clearing the cache, and gone after cancel', async () => {
    const opened = await open();
    const { id } = await server.convert(opened.id, { project: await cutOf(opened, 10, 740), newJob: true, format: 'webm', quality: 'high', resolution: '1920x1080' });
    const [folder] = await until(() => cutFolders().length && parts(server.exportDir).length && cutFolders());
    const sound = path.join(work, 'temp', folder, 'sound.pcm');
    assert.equal(fs.statSync(sound).size, 730 / 25 * 44100 * 2 * 2);
    await server.api('/api/clear-cache', {});
    assert.ok(fs.existsSync(sound));
    await server.api(`/api/cancel/${id}`, {});
    assert.equal(server.app.jobs.get(id).status, 'cancelled');
    assertClean();
});

test('an owner tag names this process, and a dead one is recognised', () => {
    const { pid } = spawnSync(process.execPath, ['-e', '']);
    const dir = fs.mkdtempSync(path.join(root, 'tags-'));
    const old = path.join(dir, `cut-${pid}-0123abcd`);
    fs.mkdirSync(old);
    fs.mkdirSync(path.join(dir, `cut-${process.ppid}-0123abcd`));
    assert.match(storage.ownerTag(), new RegExp(`^${process.pid}-[0-9a-f]{8}$`));
    assert.equal(storage.removeLeftovers([dir, path.join(dir, 'missing')]), 1);
    assert.equal(fs.existsSync(old), false);
});
