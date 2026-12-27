/** GPU check and AI pipeline, with real FFmpeg and a stand-in for Real-ESRGAN. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, skipWithoutNvidia, probe, root, breakEncoder, breakPacketTime } = require('./helpers');
const { makeClip, readFrames } = require('./counter-clips');
const P = require('../public/project');
const { packMoves } = require('../public/effects');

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
    await server.convert(id, { upscale: true, upscaleMode: '2x', aiModel: 'animation', ...options });
    const job = await server.waitFor(id, ['done', 'error']);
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

test('the GPU that is shown is a real one that works', async () => {
    const check = async (...names) => {
        fs.writeFileSync(path.join(server.toolsDir, 'gpus'), names.join('\n'));
        const { gpu, available, installed, warning } = await recheck();
        assert.equal(available, Boolean(gpu));
        assert.equal(installed, true);
        return [gpu?.name, gpu?.id, warning];
    };
    const [rtx, amd, intel] = ['NVIDIA GeForce RTX 3050 Laptop GPU', 'AMD Radeon RX 7600', 'Intel(R) UHD Graphics 770'];
    try {
        for (const name of [rtx, amd, intel]) assert.deepEqual(await check(name), [name, 0, null]);
        assert.deepEqual(await check(intel, rtx), [rtx, 1, null]);
        assert.deepEqual(await check(amd, intel), [amd, 0, null]);
        // The better one does not work, so the other one is used
        const [name, id, warning] = await check(intel, `!${rtx}`);
        assert.deepEqual([name, id], [intel, 0]);
        assert.match(warning, /RTX 3050 Laptop GPU did not work: .*vkCreateDevice failed -3/);
        assert.match((await check(`!${amd}`))[2], /^No GPU for AI: AMD Radeon RX 7600 did not work/);
        for (const software of ['llvmpipe (LLVM 17.0.6, 256 bits)', 'Microsoft Basic Render Driver']) assert.equal((await check(software))[0], undefined);
    } finally {
        off('gpus');
        await recheck();
    }
});

test('without a GPU, exports use the CPU', async () => {
    breakEncoder('h264_nvenc', 'hevc_nvenc');
    on('no-gpu');
    try {
        const status = await recheck();
        assert.deepEqual([status.available, status.encoders], [false, []]);
        const { id } = server.app.importFile(server.makeClip({ seconds: 1 }));
        await server.convert(id, { format: 'mp4', encoder: 'gpu', outputName: 'no gpu' });
        const job = await server.waitFor(id, ['done', 'error']);
        assert.deepEqual([job.status, job.encoder], ['done', 'CPU H.264']);
    } finally {
        breakEncoder();
        off('no-gpu');
        await recheck();
    }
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
    const { job } = await upscale(clip, { aiModel: 'best', resolution: '1920x1080', quality: 'high' });
    assert.equal(framesOf(job.outputPath), 40);
    assert.equal(server.spawned.slice(before).filter(p => p.spawnargs.includes('realesrgan-x4plus')).length, 3);
    const { stderr } = spawnSync('ffmpeg', ['-i', job.outputPath, '-i', clip, '-lavfi', '[0:v][1:v]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
    assert.ok(Number(stderr.match(/min:([\d.]+)/)[1]) > 25, stderr.slice(-300)); // a wrong order would be far lower
});

test('cancelling a long AI export ends quickly and cleans up', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 60, size: '640x480' }));
    await server.convert(id, { upscale: true, aiModel: 'best', outputName: 'long' });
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

test('after a GPU failure the job goes on with lower settings', async () => {
    const before = server.spawned.length;
    on('gpu-fails-once');
    await upscale(server.makeClip({ seconds: 1 }), { aiModel: 'recommended', outputName: 'lower' });
    const tiles = server.spawned.slice(before).map(p => p.spawnargs).filter(a => a.includes('realesr-general-x4v3'))
        .map(a => [a[a.indexOf('-t') + 1], a[a.indexOf('-j') + 1]]);
    assert.equal(tiles.length, 2);
    assert.equal(tiles[0][0], '400');
    assert.deepEqual(tiles[1], ['0', '1:2:2']);
});

test('fewer save threads when RAM is short', () => {
    const fullHd4x = 1920 * 1080 * 16;
    const threads = (freeGb) => ai.upscalerSettings(ai.MODELS.recommended, 0, fullHd4x, freeGb * 1e9, 24).threads;
    assert.deepEqual([8, 2, 0.5].map(threads), ['2:2:12', '2:2:4', '2:2:1']);
});

// ─── Models ─────────────────────────────────────────────────────────
test('the bundled model is the default, and a missing model is refused', async () => {
    const paths = require('../paths');
    const { id } = server.app.importFile(server.makeClip({ seconds: 1 }));
    const before = server.spawned.length;
    await server.convert(id, { upscale: true, outputName: 'default' });
    assert.equal((await server.waitFor(id, ['done', 'error'])).status, 'done');
    const args = server.spawned.slice(before).map(p => p.spawnargs).find(a => a.includes('-n'));
    assert.equal(args[args.indexOf('-n') + 1], 'realesr-general-x4v3');
    assert.equal(args[args.indexOf('-m') + 1], path.join(__dirname, '..', 'models'));

    const { modelDirs } = paths;
    paths.modelDirs = () => [];
    const status = await recheck();
    paths.modelDirs = modelDirs;
    assert.equal(status.available, true);
    assert.equal(status.models.recommended, null);
    assert.ok(status.models.animation && status.models.best);
    await assert.rejects(server.convert(id, { upscale: true }), /files of this AI model are missing/);
    assert.ok((await recheck()).models.recommended);
});

// ─── Damaged sources ────────────────────────────────────────────────
const mpeg = (name) => make(name, '-f', 'lavfi', '-i', 'testsrc2=s=352x288:r=25:d=6', '-f', 'lavfi', '-i', 'sine=d=6:r=44100',
    '-c:v', 'mpeg1video', '-b:v', '1150k', '-g', '12', '-c:a', 'mp2', '-f', 'vcd');
const secondsOf = (file, type) => Number(probe(file).streams.find(s => s.codec_type === type).duration);

test('damaged frames keep the length, and their time is reported', async () => {
    const clip = mpeg('damaged.mpg');
    const total = framesOf(clip);
    const data = fs.readFileSync(clip);
    // Overwrite about 0.4 seconds in the middle, but leave the headers of each 2324 byte pack
    const start = Math.floor(data.length / 2 / 2324) * 2324;
    for (let pack = start; pack < start + 0.4 / 6 * data.length; pack += 2324) data.fill(0x55, pack + 60, pack + 2000);
    fs.writeFileSync(clip, data);

    const { id } = server.app.importFile(clip);
    await server.convert(id, { upscale: true, aiModel: 'animation', outputName: 'damaged' });
    await server.waitFor(id, ['done', 'error']);
    const job = (await server.api('/api/jobs'))[id];
    assert.equal(job.status, 'done', job.error);
    assert.equal(framesOf(job.outputPath), total);
    assert.ok(Math.abs(secondsOf(job.outputPath, 'audio') - secondsOf(job.outputPath, 'video')) < 0.15);
    assert.equal(job.damaged.length, 1, JSON.stringify(job.damaged));
    assert.ok(Math.abs(job.damaged[0].from - 3) < 1 && Math.abs(job.damaged[0].to - 3.4) < 1, JSON.stringify(job.damaged));
});

test('packets with impossible times do not move the picture or the sound', async () => {
    const clip = mpeg('times.mpg');
    const total = framesOf(clip);
    const data = fs.readFileSync(clip);
    const breakTime = (...args) => breakPacketTime(data, ...args);
    breakTime(0xE0, 0.3, 4200);
    breakTime(0xE0, 0.5, 11);
    breakTime(0xE0, 0.7, 30);
    breakTime(0xC0, 0.4, 20000);
    breakTime(0xC0, 0.6, 14);
    fs.writeFileSync(clip, data);

    const { job } = await upscale(clip, { outputName: 'times' });
    assert.ok(Math.abs(framesOf(job.outputPath) - total) <= 1, `${framesOf(job.outputPath)} of ${total}`);
    assert.ok(Math.abs(secondsOf(job.outputPath, 'audio') - secondsOf(job.outputPath, 'video')) < 0.15);
});

test('a good source reports no damage', async () => {
    assert.deepEqual((await upscale(mpeg('fine.mpg'), { outputName: 'fine' })).job.damaged, []);
});

test('a file that ends too early is filled up to its full length', async () => {
    const clip = make('short.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=6', ...X264, '-g', '25', '-movflags', '+faststart');
    fs.truncateSync(clip, Math.floor(fs.statSync(clip).size / 2));
    const { job } = await upscale(clip, { outputName: 'filled' });
    assert.equal(framesOf(job.outputPath), 150);
    const last = job.damaged.at(-1);
    assert.ok(last.from > 1 && last.from < 5 && Math.abs(last.to - 6) < 0.1, JSON.stringify(job.damaged));
});

test('if reading stops in the middle, the job goes on after the damage', async () => {
    const { id } = server.app.importFile(mpeg('stops.mpg'));
    await server.convert(id, { upscale: true, aiModel: 'animation', outputName: 'stops' });
    const frames = path.join(server.workDir, 'temp', id, '0', 'in');
    const hasSome = () => fs.existsSync(frames) && fs.readdirSync(frames).length >= 5;
    while (!hasSome()) { // on a slow PC, the AI can be done with these frames before they are seen here
        const { status } = server.app.jobs.get(id);
        assert.ok(['queued', 'converting'].includes(status), `the export ended too early: ${status}`);
        await new Promise(r => setTimeout(r, 2));
    }
    server.spawned.findLast(p => p.spawnargs.includes('image2pipe') && p.spawnargs.includes('pipe:1')).kill('SIGKILL');
    const job = await server.waitFor(id, ['done', 'error']);
    assert.equal(job.status, 'done', job.error);
    assert.ok(Math.abs(framesOf(job.outputPath) - 150) <= 1);
    assert.ok(job.damaged.length === 1 && job.damaged[0].to - job.damaged[0].from < 1.1, JSON.stringify(job.damaged));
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

test('the page knows the size with square pixels', async () => {
    const dvd = make('square.mpg', '-f', 'lavfi', '-i', 'color=white:s=720x576:r=25:d=0.2,setsar=16/15', '-c:v', 'mpeg2video');
    const { id } = server.app.importFile(dvd);
    assert.deepEqual((await server.api(`/api/probe/${id}`)).video.square, { width: 768, height: 576 });
});

test('colors stay the same when SD becomes HD', async () => {
    const clip = make('red.mp4', '-f', 'lavfi', '-i', 'color=0xC03020:s=720x480:r=25:d=0.2', '-vf', 'scale=out_color_matrix=bt601', ...X264);
    const { job } = await upscale(clip, { outputName: 'red' });
    const [r, g, b] = ffmpeg('-i', job.outputPath, '-frames:v', '1', '-vf', 'scale=in_color_matrix=bt709,crop=2:2,format=rgb24', '-f', 'rawvideo', '-');
    for (const [value, wanted] of [[r, 0xC0], [g, 0x30], [b, 0x20]]) assert.ok(Math.abs(value - wanted) < 6, `${r},${g},${b}`);
});

test('deinterlace comes first, then light denoise, then the model', async () => {
    const before = server.spawned.length;
    await upscale(server.makeClip({ seconds: 1 }), { deinterlace: true, denoise: true, aiModel: 'best', outputName: 'order' });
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

    if (skipWithoutNvidia(t, await server.ready())) return;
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
    const options = { id, upscaleMode: '2x', aiModel: 'animation' };
    const estimate = await server.api('/api/ai-estimate', options);
    assert.ok(Math.abs(estimate.frames - 500) <= 1, estimate.frames);
    assert.ok(estimate.seconds > 5 && estimate.seconds < 300, JSON.stringify(estimate));
    assert.deepEqual(fs.readdirSync(path.join(server.workDir, 'temp')), []);

    const other = server.app.importFile(server.makeClip({ seconds: 20 })).id;
    await server.convert(other, { upscale: true, aiModel: 'animation' });
    assert.deepEqual(await server.api('/api/ai-estimate', options), { busy: true });
    await server.api(`/api/cancel/${other}`, {});
    await assert.rejects(server.api('/api/ai-estimate', { ...options, aiModel: 'x' }), /Invalid AI model/);
});

test('a damaged sound packet with another format does not add silence', async () => {
    const clip = mpeg('format.mpg');
    const data = fs.readFileSync(clip);
    // Mark one stereo packet as mono. Its length stays the same.
    let at = Math.floor(data.length / 2);
    while (!(data[at] === 0xFF && data[at + 1] === 0xFD && (data[at + 2] & 0x0C) === 0 && data[at + 2] >> 4 > 4)) at++;
    data[at + 3] ^= 0xC0;
    fs.writeFileSync(clip, data);
    const { job } = await upscale(clip, { outputName: 'format' });
    const packets = execFileSync('ffprobe', ['-v', 'error', '-count_packets', '-select_streams', 'a:0', '-show_entries', 'stream=nb_read_packets',
        '-of', 'csv=p=0', job.outputPath]).toString();
    assert.ok(Math.abs(parseInt(packets, 10) * 1024 / 44100 - 6) < 0.2, packets);
});

test('a recording that starts in the middle of a sound packet keeps its sound', async () => {
    const clip = mpeg('cut.mpg');
    const data = fs.readFileSync(clip);
    let at = 0;
    while (!(data[at] === 0xFF && data[at + 1] === 0xFD && (data[at + 2] & 0x0C) === 0 && data[at + 2] >> 4 > 4)) at++;
    data[at + 3] ^= 0xC0; // the first packet looks like mono
    fs.writeFileSync(clip, data);
    const { job } = await upscale(clip, { outputName: 'cut' });
    const { stderr } = spawnSync('ffmpeg', ['-i', job.outputPath, '-ss', '2', '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { encoding: 'utf8' });
    assert.ok(Number(stderr.match(/mean_volume: (-?[\d.]+)/)?.[1]) > -40, stderr);
});

// ─── Look ───────────────────────────────────────────────────────────
/** Brightness of the 24 blocks of every frame. In a counter clip they are dark or bright. */
function blocksOf(file) {
    const data = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-vf', 'scale=8:8:flags=area,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1e8 });
    return Array.from({ length: data.length / 64 }, (_, n) => [...data.subarray(n * 64, n * 64 + 64)]);
}
const spread = (blocks) => Math.max(...blocks) - Math.min(...blocks);
const numbers = (from, to) => Array.from({ length: to - from }, (_, i) => from + i);

test('every frame is mixed with itself: plain, cut and moved, rotated', async () => {
    const plain = await makeClip(path.join(root, 'look.mp4'), 0, 60, [25, 1], [...X264, '-crf', '12', '-c:a', 'aac']);
    const rotated = path.join(root, 'look-rotated.mp4');
    ffmpeg('-display_rotation', '90', '-i', plain, '-c', 'copy', rotated);

    const { id } = server.app.importFile(plain);
    await server.api(`/api/edit/${id}`, {});
    let info;
    do info = await server.api(`/api/edit/${id}`); while (['waiting', 'running'].includes(info.state));
    const project = P.create({ ...info, name: 'x', path: 'x' });
    const [item] = project.layers[0].items;
    project.layers[0].items = [[40, 55], [5, 30]].map(([inFrame, outFrame], i) => ({ ...item, id: `i${3 + i}`, inFrame, outFrame }));
    project.nextId = 5;

    const make = async (file, look, more = {}) => {
        const given = file === plain && more.project ? id : server.app.importFile(file).id;
        const started = await server.convert(given, { newJob: true, encoder: 'cpu', quality: 'high', upscale: true, upscaleMode: '2x', aiModel: 'best', look, ...more });
        const job = await server.waitFor(started.id, ['done', 'error']);
        assert.equal(job.status, 'done', job.errorDetail);
        return job.outputPath;
    };
    const cases = [[plain, {}, numbers(0, 60)], [plain, { project: P.normalize(project) }, [...numbers(40, 55), ...numbers(5, 30)]], [rotated, {}, numbers(0, 60)]];
    for (const [file, more, expected] of cases) {
        let output = await make(file, 'natural', more);
        const { width, height } = probe(output).streams[0];
        assert.deepEqual([width, height], file === rotated ? [576, 704] : [704, 576]);
        if (file === rotated) {
            const lying = path.join(root, 'look-lying.mkv');
            ffmpeg('-i', output, '-vf', 'transpose=clock', '-c:v', 'ffv1', '-an', lying);
            output = lying;
        }
        assert.deepEqual(readFrames(output), expected);
    }

    // With an AI that gives a negative, half and half is flat grey, but only if both are the same frame
    on('negate');
    try {
        for (const [file, more, expected] of cases) {
            const frames = blocksOf(await make(file, 'natural', more));
            assert.equal(frames.length, expected.length);
            const worst = Math.max(...frames.map(spread));
            assert.ok(worst < 12, `not flat: ${worst}`);
        }
        const balanced = blocksOf(await make(plain, 'balanced')).map(spread);
        assert.ok(balanced.every(value => value > 75 && value < 110), `${balanced}`);
        assert.ok(blocksOf(await make(plain, 'sharp')).map(spread).every(value => value > 190));

        const spreadOfPreview = async (look) => {
            const { key, error } = (await linesOf(await compareFrame(id, { aiModel: 'best', look }))).at(-1);
            assert.ok(key, error);
            const file = path.join(root, 'look.jpg');
            fs.writeFileSync(file, Buffer.from(await (await fetch(`${server.base}/api/compare/${id}/after?key=${encodeURIComponent(key)}`)).arrayBuffer()));
            assert.equal(probe(file).streams[0].width, 704);
            return spread(blocksOf(file)[0]);
        };
        assert.ok(await spreadOfPreview('natural') < 12);
        assert.ok(await spreadOfPreview('sharp') > 190);
    } finally {
        off('negate');
    }

    // Animation has no look, and a request without one is as before there were looks
    const pictures = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'md5', '-']).toString();
    const [first, ...others] = [await make(plain, 'natural', { aiModel: 'animation' }), await make(plain, 'sharp', { aiModel: 'animation' }), await make(plain, undefined, { aiModel: 'animation' })].map(pictures);
    for (const other of others) assert.equal(other, first);
    await assert.rejects(server.convert(id, { newJob: true, upscale: true, look: 'x' }), /Invalid look/);
});

// ─── One frame, before and after ────────────────────────────────────
const compareFrame = async (id, options = {}, signal) => {
    const res = await fetch(`${server.base}/api/compare`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
        body: JSON.stringify({ id, at: 1, upscaleMode: '2x', aiModel: 'animation', ...options }),
    });
    return res;
};
const linesOf = async (res) => (await res.text()).trim().split('\n').map(line => JSON.parse(line));
const upscalersStarted = () => server.spawned.filter(p => p.spawnargs.some(a => String(a).includes('fake-realesrgan')) && p.spawnargs.includes('-i')).length;

test('compare gives the same frame before and after, and makes it once', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 2 }));
    const lines = await linesOf(await compareFrame(id));
    const { key, from, to } = lines.at(-1);
    assert.deepEqual([from, to], [{ width: 320, height: 240 }, { width: 640, height: 480 }]);
    for (const [side, width] of [['before', 320], ['after', 640]]) {
        const res = await fetch(`${server.base}/api/compare/${id}/${side}?key=${encodeURIComponent(key)}`);
        const file = path.join(root, `${side}.jpg`);
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        assert.equal(probe(file).streams[0].width, width);
    }
    const { stderr } = spawnSync('ffmpeg', ['-i', path.join(root, 'before.jpg'), '-i', path.join(root, 'after.jpg'),
        '-lavfi', '[1:v]scale=320:240[b];[0:v][b]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
    assert.ok(Number(stderr.match(/average:([\d.]+|inf)/)[1].replace('inf', '99')) > 25, stderr);

    const count = upscalersStarted();
    assert.equal((await linesOf(await compareFrame(id))).at(-1).key, key);
    assert.equal(upscalersStarted(), count); // kept
    assert.notEqual((await linesOf(await compareFrame(id, { denoise: true }))).at(-1).key, key);
    assert.equal(upscalersStarted(), count + 1); // other settings
    assert.equal((await fetch(`${server.base}/api/compare/${id}/after?key=${encodeURIComponent(key)}`)).status, 404);
    assert.ok(!fs.existsSync(path.join(server.workDir, 'temp', `compare_${id}`)));
    for (const bad of [{ at: -1 }, { at: '1' }, { upscaleMode: '8x' }, { aiModel: 'x' }, { resolution: 'x' }]) assert.equal((await compareFrame(id, bad)).status, 400);
});

test('compare shows the effects of the clip, before and after', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 2 }));
    const steady = { kind: 'steady', on: true, strength: 100, in: 0, out: 50 };
    const effects = [{ kind: 'bw', on: true, strength: 100 }, steady];
    const studies = [{ kind: 'steady', in: 0, out: 50, path: packMoves(Array.from({ length: 50 }, (_, i) => [i === 25 ? 8 : 0, 0, 0])), width: 320, height: 240, fps: 25 }];
    const seen = { joinSize: '640x480', effects, studies, frame: 25 };
    const pictures = [];
    for (const options of [{ joinSize: '640x480' }, seen, { ...seen, effects: effects.slice(0, 1) }]) {
        const { key, error } = (await linesOf(await compareFrame(id, { ...options, at: 1.02 }))).at(-1);
        assert.ok(key, error);
        pictures.push(await Promise.all(['before', 'after'].map(async (side) => {
            const file = path.join(root, `effect-${side}.jpg`);
            fs.writeFileSync(file, Buffer.from(await (await fetch(`${server.base}/api/compare/${id}/${side}?key=${encodeURIComponent(key)}`)).arrayBuffer()));
            return spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { maxBuffer: 1e8 }).stdout;
        })));
    }
    const colour = data => data.reduce((sum, _, i) => sum + (i % 3 ? 0 : Math.abs(data[i] - data[i + 1]) + Math.abs(data[i + 1] - data[i + 2])), 0) / data.length;
    for (const side of [0, 1]) {
        assert.ok(colour(pictures[0][side]) > 10);
        assert.ok(colour(pictures[1][side]) < 1, `${colour(pictures[1][side])}`);
        assert.ok(!pictures[1][side].equals(pictures[2][side]), 'Steady changes the picture');
    }
    for (const bad of [{ effects: [{ kind: 'x' }] }, { effects: null }, { studies: [{}] }, { frame: -1 }, { joinSize: null }]) assert.equal((await compareFrame(id, { ...seen, ...bad })).status, 400);
});

test('compare waits for an AI export, and can be cancelled while it waits', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 20 }));
    const { id: exportId } = await server.convert(id, { newJob: true, upscale: true, upscaleMode: '2x', aiModel: 'animation' });
    await server.waitFor(exportId, ['converting']);

    const cancelled = new AbortController();
    const first = await compareFrame(id, {}, cancelled.signal);
    const { value } = await first.body.getReader().read();
    assert.deepEqual(JSON.parse(new TextDecoder().decode(value)), { state: 'waiting' });
    cancelled.abort();

    const second = compareFrame(id, { at: 2 }).then(linesOf);
    await new Promise(r => setTimeout(r, 300));
    assert.equal(server.app.jobs.get(exportId).status, 'converting'); // the export goes first
    await server.api(`/api/cancel/${exportId}`, {});
    const lines = await second;
    assert.deepEqual(lines[0], { state: 'waiting' });
    assert.ok(lines.at(-1).key.startsWith('2.000')); // and the cancelled one did not run
});
