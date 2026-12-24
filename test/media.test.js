/**
 * Import in place, preview, encoder choice and picture shape,
 * with the real server and FFmpeg. NVENC checks need an NVIDIA GPU.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { startServer, probe, root, breakEncoder } = require('./helpers');
const { chooseEncoders } = require('../encoders');

let server, encoders;
before(async () => {
    server = await startServer();
    encoders = (await server.ready()).encoders;
});
after(() => server.close());

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const make = (name, ...args) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    ffmpeg(...args, file);
    return file;
};
async function exportFile(file, options) {
    const { id } = server.app.importFile(file);
    await server.convert(id, options);
    const job = await server.waitFor(id, ['done', 'error']);
    assert.equal(job.status, 'done', job.error);
    return { job, video: probe(job.outputPath).streams.find(s => s.codec_type === 'video') };
}

// ─── The source file is never touched ───────────────────────────────
const fingerprint = (file) => ({
    hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    modified: fs.statSync(file).mtimeMs,
    folder: fs.readdirSync(path.dirname(file)),
});

test('import, preview, export, cancel and cleanup leave the source untouched', async () => {
    const source = make('my videos/holiday.avi', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=20', '-c:v', 'mpeg4', '-q:v', '5');
    const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
    fs.utimesSync(source, longAgo, longAgo); // older than the cleanup limit
    const original = fingerprint(source);

    const { id, originalName, size } = server.app.importFile(source);
    assert.equal(originalName, 'holiday.avi');
    assert.equal(size, fs.statSync(source).size);
    assert.deepEqual(fs.readdirSync(path.join(server.workDir, 'uploads')), []); // no copy
    assert.equal((await server.api(`/api/probe/${id}`)).preview, 'clip');
    assert.equal((await fetch(`${server.base}/api/preview/${id}`)).status, 200);

    // Export into the source's own folder, with the source's own name and type
    const folder = path.dirname(source);
    await server.convert(id, { format: 'avi', quality: 'low', outputName: 'holiday', outputDir: folder });
    const job = await server.waitFor(id, ['done', 'error']);
    assert.equal(job.outputFileName, 'holiday_1.avi');
    fs.unlinkSync(job.outputPath);

    await server.convert(id, { format: 'webm', quality: 'high' });
    await server.waitFor(id, ['converting']);
    await server.api(`/api/cancel/${id}`, {});
    await server.convert(id, { format: 'mp4', quality: 'low', outputName: 'holiday' });
    await server.waitFor(id, ['done', 'error']);
    server.app.cleanupOldFiles();
    await server.api('/api/clear-cache', {});

    assert.deepEqual(fingerprint(source), original);
});

test('import refuses folders, missing files, other types and the work folder', () => {
    const inWork = path.join(server.workDir, 'uploads', 'mine.mp4');
    fs.writeFileSync(inWork, 'x');
    assert.throws(() => server.app.importFile(inWork), /temporary folder/);
    assert.throws(() => server.app.importFile(path.join(root, 'none.mp4')), /not found/);
    assert.throws(() => server.app.importFile(__filename), /Unsupported/);
    assert.throws(() => server.app.importFile('clip.mp4'), /Invalid/);
    const folder = path.join(root, 'folder.mp4');
    fs.mkdirSync(folder);
    assert.throws(() => server.app.importFile(folder), /not found/);
});

test('exporting a source that was moved gives a clear error', async () => {
    const file = make('gone.avi', '-f', 'lavfi', '-i', 'color=s=64x64:d=0.2');
    const { id } = server.app.importFile(file);
    fs.unlinkSync(file);
    await assert.rejects(server.convert(id, {}), /moved or deleted/);
});

// ─── Preview ────────────────────────────────────────────────────────
const TINY = ['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=2'];
const X264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
for (const [name, args, expected] of [
    ['a.mp4', X264, 'direct'],
    ['b.mkv', X264, 'direct'],
    ['c.mov', X264, 'direct'],
    ['d.webm', ['-c:v', 'libvpx'], 'direct'],
    ['e.mp4', ['-c:v', 'mpeg4'], 'clip'], // right container, wrong codec
    ['f.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p10le'], 'clip'],
    ['g.avi', X264, 'clip'],
    ['h.mpg', ['-r', '25', '-c:v', 'mpeg2video'], 'clip'],
]) {
    test(`preview of ${name} is ${expected}`, async () => {
        const { id } = server.app.importFile(make(name, ...TINY, ...args));
        assert.equal((await server.api(`/api/probe/${id}`)).preview, expected);
    });
}

test('direct preview serves parts of the original', async () => {
    const file = path.join(root, 'a.mp4');
    const { id } = server.app.importFile(file);
    await server.api(`/api/probe/${id}`);
    const res = await fetch(`${server.base}/api/stream/${id}`, { headers: { Range: 'bytes=10-19' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), fs.readFileSync(file).subarray(10, 20));
});

test('the preview clip is short, and made once for several requests', async () => {
    const file = make('long.avi', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=90', '-c:v', 'mpeg4');
    const { id } = server.app.importFile(file);
    const started = server.spawned.length;
    const responses = await Promise.all([1, 2, 3].map(() => fetch(`${server.base}/api/preview/${id}`)));
    const bodies = await Promise.all(responses.map(async r => Buffer.from(await r.arrayBuffer())));
    assert.ok(bodies[0].length > 0 && bodies.every(b => b.equals(bodies[0])));
    assert.equal(server.spawned.slice(started).filter(p => p.spawnargs.includes('-t')).length, 1);
    const clip = path.join(root, 'clip.mp4');
    fs.writeFileSync(clip, bodies[0]);
    assert.ok(Math.abs(probe(clip).format.duration - 30) < 0.5);
});

// ─── Encoder choice ─────────────────────────────────────────────────
test('H.264 up to 4096, HEVC above, CPU last', () => {
    const all = ['h264_nvenc', 'hevc_nvenc'];
    assert.deepEqual(chooseEncoders('mp4', 1920, all), ['h264_nvenc', 'libx264']);
    assert.deepEqual(chooseEncoders('mp4', 4096, all), ['h264_nvenc', 'libx264']);
    assert.deepEqual(chooseEncoders('mp4', 4098, all), ['hevc_nvenc', 'libx264']);
    assert.deepEqual(chooseEncoders('avi', 4098, all), ['libx264']); // AVI has no HEVC
    assert.deepEqual(chooseEncoders('mp4', 9000, all), ['libx264']);
    assert.deepEqual(chooseEncoders('mp4', 1920, []), ['libx264']);
});

test('exports report the encoder that was used', async (t) => {
    if (!encoders.length) return t.skip('no NVENC on this PC');
    const hd = await exportFile(make('hd.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:d=0.5', ...X264), {});
    assert.equal(hd.job.encoder, 'NVENC H.264');
    assert.equal(hd.video.codec_name, 'h264');
    const tall = await exportFile(make('tall.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=1080x4320:d=0.2', ...X264), {});
    assert.equal(tall.job.encoder, 'NVENC HEVC');
    assert.equal(tall.video.codec_name, 'hevc');
    // Too small for NVENC, so the first try really fails
    const tiny = await exportFile(make('tiny.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:d=0.5', ...X264), {});
    assert.equal(tiny.job.encoder, 'CPU H.264');
});

test('a failing GPU encode falls back to the CPU', async (t) => {
    if (!encoders.length) return t.skip('no NVENC on this PC');
    breakEncoder('h264_nvenc');
    const { job } = await exportFile(server.makeClip({ seconds: 2 }), {});
    breakEncoder(null);
    assert.equal(job.encoder, 'CPU H.264');
});

test('10-bit 4:4:4 sources export as normal 8-bit video', async () => {
    const file = make('deep.mkv', ...TINY, '-c:v', 'ffv1', '-pix_fmt', 'yuv444p10le');
    assert.equal((await exportFile(file, {})).video.pix_fmt, 'yuv420p');
});

// ─── Picture shape ──────────────────────────────────────────────────
const brightness = (file, x) =>
    ffmpeg('-i', file, '-frames:v', '1', '-vf', `crop=2:2:${x}:540,format=gray`, '-f', 'rawvideo', '-')[0];

for (const [name, sar, whiteFrom] of [['16:9', '64/45', 0], ['4:3', '16/15', 240]]) {
    test(`a ${name} PAL DVD keeps its shape at 1080p`, async () => {
        const dvd = make(`dvd-${whiteFrom}.mpg`, '-f', 'lavfi', '-i', `color=white:s=720x576:r=25:d=0.4,setsar=${sar}`, '-c:v', 'mpeg2video');
        const { job, video } = await exportFile(dvd, { resolution: '1920x1080' });
        assert.deepEqual([video.width, video.height, video.sample_aspect_ratio], [1920, 1080, '1:1']);
        assert.ok(brightness(job.outputPath, whiteFrom + 8) > 200);
        assert.ok(brightness(job.outputPath, 1910 - whiteFrom) > 200);
        if (whiteFrom) assert.ok(brightness(job.outputPath, whiteFrom - 8) < 40); // black bar
    });
}

test('GIFs of DVD video keep their shape', async () => {
    const { video } = await exportFile(path.join(root, 'dvd-0.mpg'), { format: 'gif' });
    assert.deepEqual([video.width, video.height], [480, 270]);
});
