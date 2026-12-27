/** Getting a file ready for editing: direct or copy, progress, cancel, the folder of the copies, and what is refused. */
const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, root } = require('./helpers');
const { VCD, makeClip, readFrames } = require('./counter-clips');
const { chooseRate, place } = require('../frame-map');
const previewCopy = require('../preview-copy');
const P = require('../public/project');

const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
const file = (name) => path.join(root, name);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const limits = { ...previewCopy.limits };
let server, previews, good, disc;

before(async () => {
    server = await startServer();
    await server.ready();
    previews = path.join(server.workDir, 'previews');
    [good, disc] = await Promise.all([makeClip(file('good.mp4'), 0, 500, [25, 1], H264), makeClip(file('disc.mpg'), 0, 500, [25, 1], VCD)]);
});
afterEach(() => Object.assign(previewCopy.limits, limits));
after(() => server.close());

async function settle(id) {
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (!['waiting', 'running'].includes(info.state)) return info;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}
async function open(source, body = {}) {
    const { id } = server.app.importFile(source);
    await server.api(`/api/edit/${id}`, body);
    return { id, info: await settle(id), map: server.app.jobs.get(id).edit.map };
}
const copies = () => fs.readdirSync(previews).filter(name => name.endsWith('.mp4'));
const projectOf = (info) => P.create({ ...info, name: 'x', path: 'x' });

// ─── Direct or copy ─────────────────────────────────────────────────
test('a file that is proven safe plays directly, everything else gets a copy', async () => {
    const make = (name, ...args) => { ffmpeg(...args, file(name)); return file(name); };
    const damaged = fs.readFileSync(good);
    for (let i = damaged.indexOf('mdat') + 60000; i < damaged.length * 0.6; i += 997) damaged[i] ^= 0x5A;
    fs.writeFileSync(file('damaged.mp4'), damaged);

    const cases = [
        [good, null],
        [make('good.mkv', '-i', good, '-c', 'copy'), null],
        [disc, /disc or MPEG/],
        [file('damaged.mp4'), /damaged/],
        [make('old.avi', '-i', good, '-c:v', 'mpeg4', '-c:a', 'mp3'), /cannot open/],
        [make('cut.mp4', '-ss', '3.3', '-i', good, '-c', 'copy'), /do not fit/],
        [make('late.mp4', '-i', good, '-itsoffset', '0.5', '-i', good, '-map', '1:v', '-map', '0:a', '-c', 'copy'), /do not fit/],
    ];
    for (const [source, reason] of cases) {
        const { info, map } = await open(source);
        assert.equal(info.state, 'ready', info.error);
        assert.equal(info.direct, !reason, `${source}: ${map.reason}`);
        if (!reason) continue;
        assert.match(map.reason, reason);
        assert.equal(readFrames(previewCopy.copyPath(previews, map)).length, info.frames);
    }
    const { info } = await open(file('damaged.mp4'));
    assert.ok(info.damaged.length > 0);
});

test('the page gets the original or the copy, and can force a copy', async () => {
    const direct = await open(good);
    const get = async (id, headers) => fetch(`${server.base}/api/edit/${id}/video`, { headers });
    assert.deepEqual(Buffer.from(await (await get(direct.id)).arrayBuffer()), fs.readFileSync(good));
    assert.equal((await get(direct.id, { Range: 'bytes=10-19' })).status, 206);

    await server.api(`/api/edit/${direct.id}`, { forceCopy: true });
    const info = await settle(direct.id);
    assert.equal(info.direct, false);
    assert.equal(info.frames, direct.info.frames);
    assert.equal((await get(direct.id)).headers.get('content-type'), 'video/mp4');
    assert.equal((await open(good)).info.direct, false); // remembered for this file
    assert.equal((await fetch(`${server.base}/api/edit/unknown/video`)).status, 404);
});

test('the timeline gets the picture of a frame, and the sound', async () => {
    for (const source of [good, disc]) { // the original and a copy
        const { id, info } = await open(source);
        const picture = async (frame) => {
            const res = await fetch(`${server.base}/api/edit/${id}/picture/${frame}`);
            if (res.status !== 200) return res.status;
            fs.writeFileSync(file('small.jpg'), Buffer.from(await res.arrayBuffer()));
            ffmpeg('-i', file('small.jpg'), '-vf', 'scale=352:288', file('small.png'));
            return readFrames(file('small.png'))[0];
        };
        const last = info.frames - 1;
        for (const frame of [0, 1, 137, 251, last]) assert.equal(await picture(frame), frame);
        for (const frame of [-1, last + 1, '1.5', 'x']) assert.equal(await picture(frame), 404);
        const near = await picture('251?nearest=1');
        assert.ok(near <= 251 && near >= 0, `${near}`);

        const wave = new Uint8Array(await (await fetch(`${server.base}/api/edit/${id}/wave`)).arrayBuffer());
        assert.ok(Math.abs(wave.length - 2000) < 20, `${wave.length}`);
        const loudest = (from, to) => Math.max(...wave.subarray(from * 100, to * 100));
        for (const second of [1, 7, 18]) { // a beep at each whole second, and silence after it
            assert.ok(loudest(second, second + 0.1) > 40);
            assert.ok(loudest(second + 0.3, second + 0.8) < 5);
        }
    }
});

test('the rate keeps every picture', () => {
    const times = (steps) => steps.reduce((all, step) => [...all, all.at(-1) + step], [0]);
    const repeat = (n, pattern) => Array.from({ length: n }, (_, i) => pattern[i % pattern.length]);
    assert.equal(chooseRate(times(repeat(300, [3000])), '1/90000', '30/1').fps, '30/1');
    assert.equal(chooseRate(times(repeat(300, [3003])), '1/90000', '30000/1001').fps, '30000/1001');
    assert.equal(chooseRate(times(repeat(300, [33, 33, 34])), '1/1000', '1000/1').fps, '30');
    const mixed = times([...repeat(200, [3000]), ...repeat(400, [1500])]);
    assert.equal(chooseRate(mixed, '1/90000', '45/1').fps, '60');
    assert.ok(place(mixed, '1/90000', '30').lost > 100);
});

// ─── Next to other work ─────────────────────────────────────────────
test('playing and converting do not wait, there is progress, and it can be cancelled', async () => {
    const long = file('long.mpg');
    ffmpeg('-stream_loop', '19', '-i', disc, '-c', 'copy', '-f', 'vcd', long);
    const { id } = server.app.importFile(long);
    await server.api(`/api/edit/${id}`, {});
    assert.equal((await fetch(`${server.base}/api/preview/${id}`)).status, 200);
    await server.convert(id, { format: 'mp3' });
    const seen = new Set();
    while (server.app.jobs.get(id).status !== 'done') {
        assert.ok(['queued', 'converting'].includes(server.app.jobs.get(id).status), server.app.jobs.get(id).error);
        seen.add((await server.api(`/api/edit/${id}`)).state);
        await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.ok(seen.has('running'));
    await assert.rejects(server.convert(id, { project: projectOf({ width: 352, height: 288, fps: '25/1', frames: 500, numbering: '1' }) }), /not ready for editing/);

    const { id: other } = server.app.importFile(good); // waits behind it
    fs.utimesSync(good, new Date(), new Date()); // not in the cache
    await server.api(`/api/edit/${other}`, {});
    assert.equal((await server.api(`/api/edit/${other}/cancel`, {})).state, 'cancelled');

    let progress = 0;
    while (!progress) {
        const info = await server.api(`/api/edit/${id}`);
        assert.equal(info.state, 'running');
        progress = info.progress;
    }
    assert.equal((await server.api(`/api/edit/${id}/cancel`, {})).state, 'cancelled');
    assert.deepEqual(fs.readdirSync(previews).filter(name => name.includes('.part')), []);
    assert.equal((await open(long)).info.state, 'ready'); // and started again
});

// ─── The folder of the copies ───────────────────────────────────────
test('the oldest copies go first, and nothing else in the folder is touched', async () => {
    const mine = path.join(previews, 'my film.mp4');
    fs.writeFileSync(mine, 'x');
    const old = ['1', '2', '3'].map((letter, i) => {
        const name = path.join(previews, `${letter.repeat(32)}.mp4`);
        fs.writeFileSync(name, Buffer.alloc(1e6));
        fs.utimesSync(name, new Date(2020, i, 1), new Date(2020, i, 1));
        return name;
    });
    const size = () => previewCopy.listFiles(previews).reduce((sum, entry) => sum + entry.size, 0);
    previewCopy.limits.totalBytes = size() + 0.5e6;
    previewCopy.makeRoom(previews, 1.2e6, []);
    assert.deepEqual(old.map(name => fs.existsSync(name)), [false, true, true]);
    previewCopy.limits.totalBytes = size();
    previewCopy.makeRoom(previews, 0.5e6, ['2'.repeat(32)]); // in use
    assert.deepEqual(old.map(name => fs.existsSync(name)), [false, true, false]);
    assert.ok(fs.existsSync(mine));

    previewCopy.limits.totalBytes = 100;
    assert.throws(() => previewCopy.makeRoom(previews, 1e6, []), /too long for the preview copies/);
    Object.assign(previewCopy.limits, { totalBytes: 1e15, reserveBytes: 1e15 });
    assert.throws(() => previewCopy.makeRoom(previews, 1e6, []), /Not enough free space/);
    assert.ok(fs.existsSync(mine));
    fs.rmSync(mine);
});

test('clearing the cache deletes copies, but not the one that is open', async () => {
    const { id } = await open(disc);
    assert.ok(copies().length);
    await server.api('/api/clear-cache', { keep: id });
    assert.equal(copies().length, 1);
    await server.api('/api/clear-cache', {});
    assert.equal(copies().length, 0);
    assert.equal((await server.api('/api/cache')).bytes, 0);
});

// ─── What is refused ────────────────────────────────────────────────
test('files that cannot be edited say why, and can still be converted', async () => {
    const sound = file('song.mp3');
    ffmpeg('-f', 'lavfi', '-i', 'sine=d=2', sound);
    const { id, info } = await open(sound);
    assert.equal(info.state, 'error');
    assert.match(info.error, /Only files with a picture/);
    await server.convert(id, { format: 'wav' });
    assert.equal((await server.waitFor(id, ['done', 'error'])).status, 'done');
});

test('a project that does not fit the video is refused', async () => {
    const { id, info } = await open(good);
    const project = projectOf(info);
    const cut = P.trim(project, 'i3', 'in', 100).project;
    const media = (more) => ({ ...cut, media: [{ ...cut.media[0], ...more }] });
    await assert.rejects(server.convert(id, { project: { ...cut, version: 11 } }), /newer VideoForge/);
    await assert.rejects(server.convert(id, { project: 'x' }), /not a project/);
    await assert.rejects(server.convert(id, { project: media({ frames: 501 }) }), /counted in another way/);
    await assert.rejects(server.convert(id, { project: media({ numbering: '1/other' }) }), /counted in another way/);
    await assert.rejects(server.convert(id, { project: P.remove(cut, 'i3').project }), /empty/);
    assert.equal(server.app.jobs.get(id).status, 'uploaded');
});

test('a waiting export keeps its own cut, and a changed file is not cut', async () => {
    const source = file('changing.mp4');
    fs.copyFileSync(good, source);
    const { id, info } = await open(source);
    const project = P.trim(projectOf(info), 'i3', 'in', 450).project;
    const started = server.convert(id, { project, newJob: true, encoder: 'cpu' });
    project.layers[0].items[0].inFrame = 0; // the user goes on editing
    const job = await server.waitFor((await started).id, ['done', 'error']);
    assert.deepEqual(readFrames(job.outputPath), Array.from({ length: 50 }, (_, i) => 450 + i));

    fs.utimesSync(source, new Date(2020, 1, 1), new Date(2020, 1, 1));
    const { id: second } = await server.convert(id, { project: P.trim(projectOf(info), 'i3', 'in', 450).project, newJob: true });
    assert.match((await server.waitFor(second, ['done', 'error'])).error, /changed after it was edited/);
});
