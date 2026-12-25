/**
 * Real exports of edited videos. The clips show their frame number and beep each second, so the
 * tests see which frames were kept and where the sound is. NVENC checks need an NVIDIA GPU.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, probe, root, breakEncoder } = require('./helpers');
const { VCD, DVD, makeClip, makeRestartingDisc, readFrames, readBeeps, pictureSums } = require('./counter-clips');
const { exportCut, keptDamage } = require('../cut-export');
const P = require('../public/project');

const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
const file = (name) => path.join(root, name);
let server, status;
const clips = {};

before(async () => {
    server = await startServer({ ai: true });
    status = await server.ready();
    const variable = ['-vf', "select='lt(n,200)+not(mod(n,2))'", '-fps_mode', 'vfr', ...H264]; // 30 fps, then 15
    [clips.vcd, clips.dvd, clips.fps50, clips.variable, clips.silent] = await Promise.all([
        makeRestartingDisc(file('restart.mpg'), 300, 500, [25, 1], VCD),
        makeRestartingDisc(file('restart.vob'), 375, 600, [30000, 1001], DVD),
        makeClip(file('fps50.mp4'), 0, 500, [50, 1], H264),
        makeClip(file('variable.mp4'), 0, 400, [30, 1], variable),
        makeClip(file('silent.mp4'), 0, 300, [25, 1], H264, { sound: false }),
    ]);
});
after(() => server.close());

/** Import a file and wait until it can be edited. beeps: in the export without cuts, which is the one of 2.0. */
async function open(source) {
    const { id } = server.app.importFile(source);
    await server.api(`/api/edit/${id}`, {});
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') {
            const video = info.direct ? source : path.join(server.workDir, 'previews', `${server.app.jobs.get(id).edit.map.key}.mp4`);
            const whole = info.hasSound ? await server.convert(id, { newJob: true, encoder: 'cpu', quality: 'low' }) : null;
            const beeps = whole && readBeeps((await server.waitFor(whole.id, ['done'], 60000)).outputPath);
            return { id, info, video, beeps, project: P.create({ ...info, name: path.basename(source), path: source }) };
        }
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

/** Keep only these parts, with the same edits the page makes. */
function keep(project, parts) {
    const { frames } = project.media[0];
    const cuts = [...new Set(parts.flat())].filter(frame => frame > 0 && frame < frames).sort((a, b) => a - b);
    for (const cut of cuts) {
        const item = P.mainLayer(project).items.find(({ inFrame, outFrame }) => inFrame < cut && cut < outFrame);
        project = P.split(project, item.id, cut).project;
    }
    for (const { id, inFrame } of P.mainLayer(project).items) {
        if (!parts.some(([from, to]) => inFrame >= from && inFrame < to)) project = P.remove(project, id).project;
    }
    return project;
}

async function exportProject({ id }, project, options = {}) {
    const started = await server.convert(id, { newJob: true, encoder: 'cpu', ...options, project });
    const job = await server.waitFor(started.id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail);
    assert.deepEqual(fs.readdirSync(path.join(server.workDir, 'temp')).filter(name => name.startsWith('cut-')), []);
    return job;
}

/** Frames, length and sound of an export against what the player shows. */
function check(job, { video, info, beeps: whole }, parts) {
    const shown = readFrames(video, info.fps);
    assert.equal(shown.length, info.frames);
    assert.ok(shown.every(n => n !== null));
    assert.deepEqual(readFrames(job.outputPath), parts.flatMap(([from, to]) => shown.slice(from, to)));

    const [num, den] = info.fps.split('/').map(Number);
    const seconds = (frames) => frames * (den || 1) / num;
    const { streams } = probe(job.outputPath);
    const total = seconds(parts.reduce((sum, [from, to]) => sum + to - from, 0));
    for (const stream of streams.filter(s => s.duration)) assert.ok(Math.abs(stream.duration - total) < 0.05, `${stream.codec_type} is ${stream.duration} of ${total} seconds`);
    if (!info.hasSound) return assert.equal(streams.length, 1);

    const beeps = readBeeps(job.outputPath);
    let start = 0;
    let count = 0;
    for (const [from, to] of parts) {
        for (const { at: before, second } of whole) {
            if (before < seconds(from) || before + 0.1 > seconds(to)) continue;
            count++;
            const at = seconds(start) + before - seconds(from);
            assert.ok(beeps.some(beep => beep.second === second && Math.abs(beep.at - at) < 0.03), `beep ${second} should be at ${at}: ${JSON.stringify(beeps)}`);
        }
        start += to - from;
    }
    assert.ok(beeps.length >= count && beeps.length <= count + parts.length);
}

const CASES = {
    vcd: ['a 25 fps disc whose clock restarts', [[20, 90], [120, 121], [290, 320], [430, 500]]],
    dvd: ['a 29.97 fps disc whose clock restarts', [[0, 40], [333, 395], [500, 580]]],
    fps50: ['50 fps', [[11, 77], [200, 301], [450, 500]]],
    variable: ['a variable frame rate', [[30, 100], [190, 230], [300, 390]]],
    silent: ['no sound', [[11, 77], [100, 101], [250, 300]]],
};
for (const [name, [title, parts]] of Object.entries(CASES)) {
    test(`a cut export shows the same frames as the player: ${title}`, async () => {
        const opened = await open(clips[name]);
        const job = await exportProject(opened, keep(opened.project, parts), { format: 'mp4' });
        check(job, opened, parts);
    });
}

test('both discs get a copy, because their clock restarts', async () => {
    for (const name of ['vcd', 'dvd']) assert.equal((await open(clips[name])).info.direct, false);
    assert.equal((await open(clips.fps50)).info.direct, true);
});

test('every format can be cut', async () => {
    const opened = await open(clips.vcd);
    const parts = [[20, 60], [290, 320]];
    const project = keep(opened.project, parts);
    for (const format of ['avi', 'mkv', 'mov', 'webm', 'flv', '3gp', 'mpeg']) {
        const job = await exportProject(opened, project, { format, quality: 'low' });
        const shown = readFrames(opened.video);
        assert.deepEqual(readFrames(job.outputPath), parts.flatMap(([from, to]) => shown.slice(from, to)), format);
        assert.equal(probe(job.outputPath).streams.length, 2, format);
    }
    for (const format of ['mp3', 'wav', 'aac', 'flac', 'gif']) {
        const job = await exportProject(opened, project, { format });
        const seconds = Number(execFileSync('ffmpeg', ['-v', 'error', '-i', job.outputPath, '-progress', 'pipe:1', '-f', 'null', '-'], { encoding: 'utf8' }).match(/out_time_us=(\d+)\s[^]*?progress=end/)[1]) / 1e6;
        assert.ok(Math.abs(seconds - 2.8) < 0.15, `${format} is ${seconds} seconds`);
    }
});

test('the GPU exports the same frames', async (t) => {
    if (!status.encoders.includes('NVENC H.264')) return t.skip('needs NVENC');
    const opened = await open(clips.dvd);
    const job = await exportProject(opened, keep(opened.project, CASES.dvd[1]), { encoder: 'gpu' });
    assert.equal(job.encoder, 'NVENC H.264');
    check(job, opened, CASES.dvd[1]);
});

test('the CPU takes over if the GPU fails in a cut export', async (t) => {
    if (!status.encoders.includes('NVENC H.264')) return t.skip('needs NVENC');
    breakEncoder('h264_nvenc');
    try {
        const opened = await open(clips.vcd);
        const job = await exportProject(opened, keep(opened.project, CASES.vcd[1]), { encoder: 'gpu' });
        assert.equal(job.encoder, 'CPU H.264');
        check(job, opened, CASES.vcd[1]);
    } finally {
        breakEncoder();
    }
});

test('AI only gets the kept frames, with every filter', async () => {
    const opened = await open(clips.dvd);
    const parts = [[100, 110], [370, 380], [500, 501]];
    for (const filters of [{}, { deinterlace: true }, { denoise: true }, { deinterlace: true, denoise: true }]) {
        const job = await exportProject(opened, keep(opened.project, parts), { upscale: true, upscaleMode: '2x', aiModel: 'animation', ...filters });
        check(job, opened, parts);
        assert.equal(probe(job.outputPath).streams[0].height, 576);
    }
});

test('AI with both filters sees nothing of a removed part', async () => {
    const parts = [[20, 32], [60, 61], [100, 112]];
    const sums = [];
    for (const twin of makeTwins(parts)) {
        const opened = await open(twin);
        const job = await exportProject(opened, keep(opened.project, parts), { upscale: true, upscaleMode: '2x', aiModel: 'animation', deinterlace: true, denoise: true });
        sums.push(pictureSums(job.outputPath));
    }
    assert.equal(sums[0].length, 25);
    assert.deepEqual(sums[0], sums[1]);
});

test('the AI estimate uses the kept frames, or the counted ones', async () => {
    const opened = await open(clips.dvd);
    const ask = (more) => server.api('/api/ai-estimate', { id: opened.id, upscaleMode: '2x', aiModel: 'animation', ...more });
    assert.equal((await ask({ project: keep(opened.project, [[100, 150], [400, 420]]) })).frames, 70);
    assert.equal((await ask({ project: opened.project })).frames, opened.info.frames);
    assert.equal((await ask({})).frames, opened.info.frames); // FFprobe says about 8 seconds for this disc
});

// ─── Filters at a cut ───────────────────────────────────────────────
/** Two videos with the same kept frames and different removed ones. */
function makeTwins(parts) {
    const kept = parts.map(([from, to]) => `between(n,${from},${to - 1})`).join('+');
    return ['negate', 'hue=h=120:s=3,vflip'].map((change, i) => {
        const target = file(`twin${i}.mkv`);
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=352x288:r=50:d=6,noise=alls=20:allf=t:all_seed=7,tinterlace=mode=interleave_top,format=yuv420p',
            '-vf', `split[a][b];[b]${change},format=yuv420p[c];[a][c]overlay=enable='not(${kept})',setfield=tff,format=yuv420p`, '-c:v', 'ffv1', target]);
        return target;
    });
}

const FILTERS = [{ deinterlace: true }, { upscale: true, upscaleMode: 'denoise' }, { deinterlace: true, upscale: true, upscaleMode: 'denoise', resolution: '854x480' }];
test('deinterlacing and noise reduction show nothing of a removed part', async () => {
    const parts = [[20, 45], [60, 61], [90, 91], [100, 130]];
    const twins = await Promise.all(makeTwins(parts).map(open));
    for (const options of FILTERS) {
        const sums = [];
        for (const opened of twins) sums.push(pictureSums((await exportProject(opened, keep(opened.project, parts), options)).outputPath));
        assert.equal(sums[0].length, 57);
        assert.deepEqual(sums[0], sums[1], JSON.stringify(options));
    }
});

test('filters keep every frame in its place, also with many parts', async () => {
    const opened = await open(clips.vcd);
    const shown = readFrames(opened.video);
    const parts = Array.from({ length: 45 }, (_, i) => [i * 11, i * 11 + 1 + (i * 3) % 9]);
    for (const list of [parts, [[0, 200]], [[3, 498]]]) {
        for (const options of [{}, ...FILTERS]) {
            const job = await exportProject(opened, keep(opened.project, list), { ...options, resolution: 'source', quality: 'high' });
            assert.deepEqual(readFrames(job.outputPath), list.flatMap(([from, to]) => shown.slice(from, to)), JSON.stringify(options));
        }
    }
});

test('what a part looks like does not depend on the part before it', async () => {
    const opened = await open(file('twin0.mkv'));
    const { map } = server.app.jobs.get(opened.id).edit;
    const settings = { vcodec: 'libx264', acodec: 'aac', crf: 0, preset: 'ultrafast', extraArgs: [] }; // lossless
    const sums = async (parts, perClip) => {
        const partPath = file('part.mkv');
        await exportCut({ inputPath: file('twin0.mkv'), inputExt: '.mkv' }, map, parts.map(([from, to]) => ({ in: from, out: to })),
            { ffmpegPath: 'ffmpeg', format: 'mkv', settings, encoders: ['libx264'], filters: { perClip, after: [] }, dir: file('part'), partPath });
        return pictureSums(partPath);
    };
    for (const perClip of [['yadif=0:-1:0'], ['hqdn3d=4:3:6:4.5'], ['yadif=0:-1:0', 'hqdn3d=2:1.5:3:3']]) {
        const alone = await sums([[90, 140]], perClip);
        assert.equal(alone.length, 50);
        assert.deepEqual((await sums([[20, 45], [90, 140]], perClip)).slice(-50), alone);
        assert.deepEqual((await sums([[60, 61], [5, 30], [90, 140]], perClip)).slice(-50), alone);
    }
});

test('a split with nothing removed changes no picture', async () => {
    const opened = await open(file('twin0.mkv'));
    for (const options of FILTERS) {
        const sums = async (project) => pictureSums((await exportProject(opened, project, options)).outputPath);
        const splitAt = (project, frames) => frames.reduce((all, frame) => P.split(all, P.mainLayer(all).items.at(-1).id, frame).project, project);
        assert.deepEqual(await sums(splitAt(opened.project, [40, 41, 90])), await sums(null)); // the same export as in 2.0
        const trimmed = P.trim(opened.project, 'i3', 'in', 10).project;
        assert.deepEqual(await sums(splitAt(trimmed, [40, 41, 90])), await sums(trimmed));
    }
});

test('damage is reported at its place in the result', () => {
    const map = { source: { num: 25, den: 1 }, damaged: [{ from: 1, to: 2 }, { from: 10, to: 14 }, { from: 30, to: 30 }] };
    assert.deepEqual(keptDamage(map, [{ in: 0, out: 25 }, { in: 300, out: 500 }, { in: 700, out: 800 }]), [{ from: 1, to: 3 }, { from: 11, to: 11 }]);
});
