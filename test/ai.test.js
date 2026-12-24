/** GPU check and AI pipeline, with real FFmpeg and a stand-in for Real-ESRGAN. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, probe, root, breakEncoder } = require('./helpers');

let server, ai;
before(async () => {
    server = await startServer({ ai: true });
    await server.ready();
    ai = require('../ai-upscaler');
});
after(() => server.close());

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const make = (name, ...args) => {
    const file = path.join(root, name);
    ffmpeg(...args, file);
    return file;
};
const on = (name) => fs.writeFileSync(path.join(server.toolsDir, name), '');
const off = (name) => fs.rmSync(path.join(server.toolsDir, name), { force: true });
const X264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
const framesOf = (file) => Number(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]).toString().trim().replace(',', ''));

async function upscale(file, options = {}, state = 'done') {
    const { id } = server.app.importFile(file);
    await server.convert(id, { upscale: true, upscaleMode: '2x', aiModel: 'fast', ...options });
    const job = await server.waitFor(id, ['done', 'error'], 60000);
    assert.equal(job.status, state, job.error);
    assert.ok(!fs.existsSync(path.join(server.workDir, 'temp', id)), 'temp frames are gone');
    return { job, video: state === 'done' && probe(job.outputPath).streams.find(s => s.codec_type === 'video') };
}

// ─── GPU check ──────────────────────────────────────────────────────
async function recheck() {
    await server.api('/api/ai-check', {});
    assert.equal((await server.api('/api/ai-status')).checking, true); // replies while it runs
    return server.ready();
}

test('NVIDIA is chosen over the integrated GPU', async () => {
    const status = await server.ready();
    assert.equal(status.available, true);
    assert.deepEqual(status.gpu, { id: 1, name: 'NVIDIA GeForce Test' });
    assert.equal(status.warning, null);
    const best = (...names) => names.sort((a, b) => ai.gpuRank(b) - ai.gpuRank(a))[0];
    assert.equal(best('AMD Radeon(TM) Graphics', 'NVIDIA GeForce RTX 4060 Laptop GPU', 'AMD Radeon RX 7600'), 'NVIDIA GeForce RTX 4060 Laptop GPU');
    assert.equal(best('Intel(R) UHD Graphics 770', 'Intel(R) Arc(TM) A750 Graphics'), 'Intel(R) Arc(TM) A750 Graphics');
});

test('the real output of an RTX 4060 laptop is read correctly', () => {
    const output = '[0 Intel(R) UHD Graphics 770]  queueC=0[1]  queueG=0[1]  queueT=0[1]\r\n'
        + '[0 Intel(R) UHD Graphics 770]  bugsbn1=0\r\n[1 NVIDIA GeForce RTX 4060 Laptop GPU]  queueC=2[8]\r\n0.00%\r\n';
    assert.deepEqual(ai.parseGpus(output), [
        { id: 0, name: 'Intel(R) UHD Graphics 770' }, { id: 1, name: 'NVIDIA GeForce RTX 4060 Laptop GPU' }]);
});

test('a check that is too slow still uses the GPU names it printed', async () => {
    const normal = ai.limits.gpuCheckMs;
    assert.ok(normal >= 30000);
    ai.limits.gpuCheckMs = 1000;
    on('slow-gpu');
    const slow = await recheck();
    off('slow-gpu');
    assert.equal(slow.available, true);
    assert.equal(slow.gpu.name, 'NVIDIA GeForce Test');
    assert.match(slow.warning, /did not finish/);

    on('silent-hang');
    const silent = await recheck();
    off('silent-hang');
    ai.limits.gpuCheckMs = normal;
    assert.equal(silent.available, false);
    assert.match(silent.warning, /did not finish in 1 seconds/); // the reason, not "no GPU found"
});

test('a failed check shows the reason, and checking again fixes it', async () => {
    on('no-gpu');
    const failed = await recheck();
    off('no-gpu');
    assert.equal(failed.available, false);
    assert.match(failed.warning, /vkEnumeratePhysicalDevices failed -3/);
    const { id } = server.app.importFile(server.makeClip({ seconds: 1 }));
    await assert.rejects(server.convert(id, { upscale: true }), /vkEnumeratePhysicalDevices/);
    assert.equal((await recheck()).available, true);
});

// ─── No frame may be lost ───────────────────────────────────────────
test('a skipped frame and a GPU error are retried', async () => {
    const clip = make('second.mkv', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=1', ...X264);
    on('skip-once');
    assert.equal(framesOf((await upscale(clip)).job.outputPath), 25);

    const good = framesOf((await upscale(clip, { outputName: 'good' })).job.outputPath);
    on('gpu-fails-once'); // the pictures are written, but they are garbage
    const { job } = await upscale(clip, { outputName: 'retried' });
    assert.equal(framesOf(job.outputPath), good);
    const { stderr } = spawnSync('ffmpeg', ['-i', job.outputPath, '-i', path.join(server.exportDir, 'good.mp4'),
        '-lavfi', '[0:v][1:v]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
    assert.match(stderr, /average:inf/);
});

test('a frame that never works is a clear error, not a shorter video', async () => {
    on('skip-frame-5');
    const { job } = await upscale(server.makeClip({ seconds: 1 }), { outputName: 'broken' }, 'error');
    off('skip-frame-5');
    assert.match(job.error, /failed on frame 5 after 3 attempts/);
    assert.ok(!fs.existsSync(path.join(server.exportDir, 'broken.mp4')));
});

test('many chunks give every frame, in order', async () => {
    // 1920x1080 at 4x allows 18 frames per chunk
    const clip = make('chunks.mkv', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=25:d=1.6', '-vf', 'scale=out_color_matrix=bt709', ...X264);
    const before = server.spawned.length;
    const { job } = await upscale(clip, { aiModel: 'real', resolution: '1920x1080', quality: 'high' });
    assert.equal(framesOf(job.outputPath), 40);
    assert.equal(server.spawned.slice(before).filter(p => p.spawnargs.includes('realesrgan-x4plus')).length, 3);
    const { stderr } = spawnSync('ffmpeg', ['-i', job.outputPath, '-i', clip, '-lavfi', '[0:v][1:v]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
    assert.ok(Number(stderr.match(/min:([\d.]+)/)[1]) > 25, stderr.slice(-300)); // a wrong order would be far lower
});

test('cancelling a long AI export ends quickly and cleans up', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 60, size: '640x480' }));
    await server.convert(id, { upscale: true, aiModel: 'real', outputName: 'long' });
    for (;;) { // until the GPU works and FFmpeg waits with unread frames
        const job = await server.waitFor(id, ['converting', 'error']);
        assert.equal(job.status, 'converting', job.error);
        if (job.speed) break;
        await new Promise(r => setTimeout(r, 50));
    }
    const started = Date.now();
    assert.equal((await server.api(`/api/cancel/${id}`, {})).status, 'cancelled');
    assert.ok(Date.now() - started < 5000);
    assert.deepEqual(fs.readdirSync(path.join(server.workDir, 'temp')), []);
    assert.ok(!fs.readdirSync(server.exportDir).some(name => name.includes('.part')));
});

// ─── Sound ──────────────────────────────────────────────────────────
/** Seconds where the picture turns white and where the beep starts. */
function flashAndBeep(file) {
    const { stderr } = spawnSync('ffmpeg', ['-i', file, '-vf', 'blackdetect=d=0.1:pix_th=0.5', '-af', 'silencedetect=n=-30dB:d=0.1',
        '-f', 'null', '-'], { encoding: 'utf8' });
    return [Number(stderr.match(/black_end:([\d.]+)/)[1]), Number(stderr.match(/silence_end: ([\d.]+)/)[1])];
}

for (const [name, fps, audioDelay] of [['PAL', '25', 0], ['NTSC', '30000/1001', 0], ['late sound', '25', 0.5]]) {
    test(`sound stays in sync: ${name}`, async () => {
        const at = 2;
        const clip = make(`sync-${name}.mkv`, '-f', 'lavfi', '-i', `color=black:s=128x96:r=${fps}:d=3,drawbox=color=white:t=fill:enable='gte(t,${at})'`,
            '-itsoffset', `${audioDelay}`, '-f', 'lavfi', '-i', `sine=f=1000:r=44100:d=${3 - audioDelay},volume='gte(t,${at - audioDelay})':eval=frame`, ...X264, '-c:a', 'pcm_s16le');
        const { job } = await upscale(clip, { outputName: `sync-${name}` });
        const [flash, beep] = flashAndBeep(job.outputPath);
        assert.ok(Math.abs(flash - at) < 0.05, `flash at ${flash}`);
        assert.ok(Math.abs(beep - at) < 0.06, `beep at ${beep}`);
        assert.equal(framesOf(job.outputPath), framesOf(clip));
    });
}

test('interlaced and variable frame rates', () => {
    const rate = (r, avg) => ai.pickFrameRate({ r_frame_rate: r, avg_frame_rate: avg });
    assert.equal(rate('25/1', '25/1'), '25/1');
    assert.equal(rate('60000/1001', '30000/1001'), '30000/1001'); // fields
    assert.equal(rate('30/1', '2960/100'), '30/1');
    assert.equal(rate('90000/1', '2997/100'), '2997/100');
    assert.equal(rate('0/0', '0/0'), '25');
});

// ─── Shape, size, order and encoder ─────────────────────────────────
test('DVD video is upscaled with the right shape', async () => {
    const dvd = make('dvd.mpg', '-f', 'lavfi', '-i', 'color=white:s=720x576:r=25:d=0.2,setsar=16/15', '-c:v', 'mpeg2video');
    const source = await upscale(dvd, { outputName: 'dvd-source' });
    assert.deepEqual([source.video.width, source.video.height, source.video.sample_aspect_ratio], [1536, 1152, '1:1']);
    const hd = await upscale(dvd, { outputName: 'dvd-hd', resolution: '1920x1080' });
    assert.deepEqual([hd.video.width, hd.video.height], [1920, 1080]);
    const gray = (x) => ffmpeg('-i', hd.job.outputPath, '-frames:v', '1', '-vf', `crop=2:2:${x}:540,format=gray`, '-f', 'rawvideo', '-')[0];
    assert.ok(gray(232) < 40 && gray(248) > 200); // black bar, then picture
});

test('colors stay the same when SD becomes HD', async () => {
    const clip = make('red.mp4', '-f', 'lavfi', '-i', 'color=0xC03020:s=720x480:r=25:d=0.2', '-vf', 'scale=out_color_matrix=bt601', ...X264);
    const { job } = await upscale(clip, { outputName: 'red' });
    const [r, g, b] = ffmpeg('-i', job.outputPath, '-frames:v', '1', '-vf', 'scale=in_color_matrix=bt709,crop=2:2,format=rgb24', '-f', 'rawvideo', '-');
    for (const [value, wanted] of [[r, 0xC0], [g, 0x30], [b, 0x20]]) assert.ok(Math.abs(value - wanted) < 6, `${r},${g},${b}`);
});

test('deinterlace comes first, then light denoise, then the model', async () => {
    const before = server.spawned.length;
    await upscale(server.makeClip({ seconds: 1 }), { deinterlace: true, denoise: true, aiModel: 'real', outputName: 'order' });
    const args = server.spawned.slice(before).map(p => p.spawnargs.join(' '));
    const reader = args.find(a => a.includes('image2pipe pipe:1'));
    assert.ok(reader.indexOf('yadif') > 0 && reader.indexOf('yadif') < reader.indexOf('hqdn3d'));
    const model = args.find(a => a.includes('-n realesrgan-x4plus'));
    assert.match(model, /-s 4 -g 1/); // 2x is made from the 4x result
    assert.equal(probe(path.join(server.exportDir, 'order.mp4')).streams[0].width, 640);
});

test('the encoder choice works for AI and normal exports', async (t) => {
    const clip = server.makeClip({ seconds: 1 });
    assert.equal((await upscale(clip, { encoder: 'cpu' })).job.encoder, 'CPU H.264');
    const { id } = server.app.importFile(clip);
    await server.convert(id, { encoder: 'cpu' });
    assert.equal((await server.waitFor(id, ['done', 'error'])).encoder, 'CPU H.264');
    await assert.rejects(server.convert(id, { encoder: 'x' }), /Invalid encoder/);

    if (!(await server.ready()).encoders.length) return t.skip('no NVENC on this PC');
    assert.equal((await upscale(clip, { encoder: 'gpu' })).job.encoder, 'NVENC H.264');
    breakEncoder('h264_nvenc');
    const fallback = await upscale(clip, { encoder: 'gpu' });
    breakEncoder(null);
    assert.equal(fallback.job.encoder, 'CPU H.264');
});

for (const format of ['webm', 'avi', 'mpeg', '3gp', 'flv', 'mkv', 'mov']) {
    test(`AI export to ${format}`, async () => {
        const { job } = await upscale(server.makeClip({ seconds: 1 }), { format, outputName: `ai-${format}` });
        const { streams, format: info } = probe(job.outputPath);
        assert.deepEqual(streams.map(s => s.codec_type).sort(), ['audio', 'video']);
        assert.ok(info.duration >= 1 && info.duration < 1.25, info.duration); // AVI and FLV round the sound up
    });
}

test('GIF is refused, and audio formats ignore the AI switch', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 1 }));
    await assert.rejects(server.convert(id, { format: 'gif', upscale: true }), /GIF/);
    await server.convert(id, { format: 'mp3', upscale: true });
    assert.equal((await server.waitFor(id, ['done', 'error'])).status, 'done');
});

// ─── Time estimate ──────────────────────────────────────────────────
test('the estimate times real frames, leaves nothing behind and waits for no one', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 20 }));
    const options = { id, upscaleMode: '2x', aiModel: 'fast' };
    const estimate = await server.api('/api/ai-estimate', options);
    assert.ok(Math.abs(estimate.frames - 500) <= 1, estimate.frames);
    assert.ok(estimate.seconds > 5 && estimate.seconds < 300, JSON.stringify(estimate));
    assert.deepEqual(fs.readdirSync(path.join(server.workDir, 'temp')), []);

    const other = server.app.importFile(server.makeClip({ seconds: 20 })).id;
    await server.convert(other, { upscale: true, aiModel: 'fast' });
    assert.deepEqual(await server.api('/api/ai-estimate', options), { busy: true });
    await server.api(`/api/cancel/${other}`, {});
    await assert.rejects(server.api('/api/ai-estimate', { ...options, aiModel: 'x' }), /Invalid AI model/);
});
