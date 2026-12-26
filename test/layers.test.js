/**
 * Real exports with layers. Every clip shows its own frame numbers and beeps, so the tests see which
 * picture is at every place, and compare the main video with an export without any layer.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, root, encodeLossless } = require('./helpers');
const { VCD, makeClip, makeRestartingDisc, readFrames, readBeeps } = require('./counter-clips');
const layerExport = require('../layer-export');
const mix = require('../public/mix');
const P = require('../public/project');

const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p'];
const file = (name) => path.join(root, name);
let server;
const media = {}; // name → { id, facts, shown: the number of every frame }

async function openVideo(name, source) {
    const { id } = server.app.importFile(source);
    await server.api(`/api/edit/${id}`, {});
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') {
            const { map } = server.app.jobs.get(id).edit;
            const video = info.direct ? source : path.join(server.workDir, 'previews', `${map.key}.mp4`);
            media[name] = { id, source, facts: { ...info, name, path: source }, shown: readFrames(video, info.fps) };
            return;
        }
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

async function openSound(name, source) {
    const { id } = server.app.importFile(source);
    for (;;) {
        const info = await server.api(`/api/edit/${id}/sound`, {});
        if (info.state === 'ready') {
            media[name] = { id, source, facts: { ...info, kind: 'sound', name, path: source } };
            return;
        }
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

const noise = (name, seconds, seed) => {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `aevalsrc='0.999*sin(2*PI*${180 + 97 * seed}*t)|0.999*sin(2*PI*${240 + 61 * seed}*t)':s=44100:d=${seconds}`, '-c:a', 'pcm_s16le', file(name)]);
    return file(name);
};

before(async () => {
    server = await startServer({ ai: true });
    await server.ready();
    await Promise.all([
        makeRestartingDisc(file('disc.mpg'), 100, 200, [25, 1], VCD),
        makeRestartingDisc(file('other.mpg'), 100, 175, [25, 1], VCD),
        makeClip(file('fast.mp4'), 5000, 5200, [50, 1], [...X264, '-c:a', 'aac']),
        makeClip(file('film.mp4'), 24000, 24120, [24000, 1001], [...X264, '-c:a', 'aac'], { sound: false }),
        makeClip(file('variable.mp4'), 6000, 6200, [30, 1], ['-vf', "select='lt(mod(n,200),100)+not(mod(n,2))'", '-fps_mode', 'vfr', ...X264, '-c:a', 'aac']),
    ]);
    await Promise.all(['disc.mpg', 'other.mpg', 'fast.mp4', 'film.mp4', 'variable.mp4'].map(name => openVideo(name.split('.')[0], file(name))));
    for (let i = 0; i < 8; i++) await openSound(`tone${i}`, noise(`tone${i}.wav`, 3, i));
});
after(async () => {
    encodeLossless(false);
    const left = fs.readdirSync(path.join(server.workDir, 'temp'));
    await server.close();
    assert.deepEqual(left, []);
});

/** A project with one main clip. layers: [name, { start, in, out, layer: put it in the layer of this number, ...looks }], the last one is in front. */
function edit(main, layers = [], [from, to] = []) {
    let history = P.createHistory(P.create({ ...media[main].facts }));
    const ids = { [main]: 'm1' };
    for (const [name] of layers) if (!ids[name]) ({ history, id: ids[name] } = P.addMedia(history, { ...media[name].facts }));
    let project = history.present;
    const does = ({ project: next, problem }) => { assert.equal(problem, null); project = next; };
    if (to) does(P.trim(project, 'i3', 'out', to));
    if (from) does(P.trim(project, 'i3', 'in', from));
    const rows = [];
    for (const [name, { start = 0, in: first, out, layer, ...looks } = {}] of layers) {
        const id = `i${project.nextId}`;
        const row = layer === undefined ? null : rows[layer];
        does(P.addLayer(project, ids[name], row ? 1e6 : start, row));
        rows.push(P.find(project, id).layer.id);
        if (out !== undefined) project = P.trim(project, id, 'out', out).project;
        if (first) project = P.trim(project, id, 'in', first).project;
        if (P.placedLayers(project).find(({ item }) => item.id === id).start !== start) does(P.moveTo(project, id, start));
        if (Object.keys(looks).length) project = P.setLook(project, id, looks).project;
    }
    assert.equal(P.validate(project), null);
    return { project, files: Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, media[name].id])) };
}

async function save({ project, files }, options = {}) {
    const started = await server.convert(files.m1, { newJob: true, encoder: 'cpu', ...options, project, files });
    const job = await server.waitFor(started.id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail || job.error);
    return job.outputPath;
}

/** A part of every picture as plain bytes. */
const pixels = (name, crop) => spawnSync('ffmpeg', ['-v', 'error', '-i', name, '-map', '0:V:0', '-fps_mode', 'passthrough', '-vf', `${crop ? `crop=${crop},` : ''}format=yuv420p`, '-f', 'rawvideo', '-'], { maxBuffer: 2 ** 30 }).stdout;
const samples = (name) => { const { stdout } = spawnSync('ffmpeg', ['-v', 'error', '-i', name, '-map', '0:a:0', '-f', 's16le', '-'], { maxBuffer: 2 ** 30 }); return new Int16Array(stdout.buffer, stdout.byteOffset, stdout.length >> 1); };

test('a disc with 20 short layers keeps its picture, and is read once', async () => {
    encodeLossless(true);
    // On the right half, never at the first or the last frames
    const layers = Array.from({ length: 20 }, (_, i) => [['fast', 'film', 'variable'][i % 3], { start: 5 + i * 9, in: 10 + i, out: 22 + i, x: 60, y: 10, w: 30, ...(i > 14 ? { layer: i % 3 + 12 - i % 3 } : {}) }]);
    const clean = { format: 'mkv', deinterlace: true, upscale: true, upscaleMode: 'denoise' };
    const cut = [3, 197];
    const count = () => server.spawned.length;
    const plain = await save(edit('disc', [], cut), clean);
    const from = count();
    const layered = await save(edit('disc', layers, cut), clean);
    const reads = server.spawned.slice(from).filter(({ spawnargs }) => spawnargs.includes(media.disc.source) && spawnargs.some(arg => /picture\.txt$/.test(arg)));
    assert.equal(reads.length, 1);
    const left = '176:288:0:0';
    assert.ok(pixels(plain, left).equals(pixels(layered, left)));
    const [right, without] = [pixels(layered, '140:200:210:0'), pixels(plain, '140:200:210:0')];
    assert.ok(!right.equals(without));
    const size = 140 * 200 * 1.5; // frames without a layer are the same everywhere
    const same = Array.from({ length: right.length / size }, (_, i) => right.subarray(i * size, (i + 1) * size).equals(without.subarray(i * size, (i + 1) * size)));
    assert.deepEqual([same[0], same[4], same[6], same.length], [true, true, false, 194]);
    encodeLossless(false);
});

test('layers of every kind show the right frame at every place, with gaps', async () => {
    const boxes = { fast: { x: 0, y: 0 }, film: { x: 50, y: 0 }, variable: { x: 0, y: 50 }, other: { x: 50, y: 50 } };
    const layers = [
        ['fast', { start: 10, in: 21, out: 90 }], ['film', { start: 33, in: 7, out: 80 }], ['variable', { start: 60, in: 80, out: 190 }], ['other', { start: 20, in: 90, out: 130 }],
        ['fast', { start: 90, in: 100, out: 160, layer: 0 }], ['other', { start: 100, in: 60, out: 75, layer: 3 }], // before the other part in the file
    ].map(([name, how]) => [name, { ...how, ...boxes[name], w: 50 }]);
    const job = edit('disc', layers);
    const result = await save(job, { quality: 'high' });
    const total = P.totalFrames(job.project);
    const crops = { fast: '176:144:0:0', film: '176:144:176:0', variable: '176:144:0:144', other: '176:144:176:144' };
    for (const [name, crop] of Object.entries(crops)) {
        const shown = readFrames(result, null, crop);
        assert.equal(shown.length, total);
        let seen = 0;
        for (const one of P.placedLayers(job.project).filter(({ media: { name: own } }) => own === name)) {
            for (let place = one.start; place < Math.min(total, one.start + one.length); place++, seen++) {
                assert.equal(shown[place], media[name].shown[one.frameOf(place)], `${name} at ${place}`);
            }
        }
        assert.ok(seen > 40);
    }
});

test('more layers at once than can be read give the same picture', async () => {
    encodeLossless(true);
    const layers = Array.from({ length: 7 }, (_, i) => [['fast', 'other', 'variable'][i % 3], { start: 4 * i, in: i, out: 70, x: 10 * i, y: 9 * i, w: 30, angle: 13 * i, round: 10 * i, opacity: 100 - 9 * i }]);
    const job = edit('film', layers);
    const usual = await save(job);
    const { live } = layerExport.limits;
    layerExport.limits.live = 2;
    const few = await save(job).finally(() => { layerExport.limits.live = live; });
    assert.ok(pixels(usual).equals(pixels(few)));
    encodeLossless(false);
});

test('eight loud sounds never clip, and one sound stays as it is', async () => {
    const wav = { format: 'wav' };
    const alone = samples(await save(edit('fast', [], [50, 200]), wav));
    // A silent video on top changes no sound, and neither does a layer that is muted
    const quiet = edit('fast', [['disc', { x: 0, y: 0 }], ['tone1']], [50, 200]);
    const muted = P.setLayer(quiet.project, quiet.project.layers.find(({ type }) => type === 'sound').id, { muted: true }).project;
    assert.deepEqual(samples(await save({ ...quiet, project: muted }, wav)), alone);

    const main = edit('film', [['tone0', { start: 24 }]]);
    const one = samples(await save(main, wav));
    const own = samples(media.tone0.source);
    const at = one.findIndex(value => value !== 0) >> 1;
    assert.ok(Math.abs(at - Math.round(24 * 1001 / 24000 * 44100)) <= 1);
    assert.deepEqual(one.subarray(at * 2, at * 2 + 200000), own.subarray(2, 2 + 200000)); // the first sample is 0

    const all = samples(await save(edit('film', Array.from({ length: 8 }, (_, i) => [`tone${i}`, { start: 24 }])), wav));
    const sum = new Float64Array(120000);
    for (let i = 0; i < 8; i++) samples(media[`tone${i}`].source).subarray(0, sum.length).forEach((value, k) => { sum[k] += value; });
    const start = Math.round(24 * 1001 / 24000 * 44100) * 2;
    let flat = 0;
    let error = 0;
    for (let k = 40000; k < sum.length; k++) {
        if (Math.abs(all[start + k]) >= 32767 && Math.abs(all[start + k + 2]) >= 32767) flat++;
        if (Math.abs(sum[k]) > 100000) error = Math.max(error, Math.abs(all[start + k] / sum[k])); // turned down, never above the limit
    }
    assert.equal(flat, 0);
    assert.ok(error < 0.33 && error > 0.1, `${error}`);
});

test('volume and fades are where they belong, and beeps are in time', async () => {
    const wav = { format: 'wav' };
    const tone = samples(await save(edit('film', [['tone0', { start: 0, volume: 50, fadeIn: 1, fadeOut: 0.5 }]]), wav));
    const loudest = (from, to) => tone.subarray(Math.round(from * 44100) * 2, Math.round(to * 44100) * 2).reduce((most, value) => Math.max(most, Math.abs(value)), 0) / 32767;
    for (const [from, to, wanted] of [[0.48, 0.52, 0.26], [1.5, 1.6, 0.5], [2.7, 2.75, 0.3], [3.1, 3.2, 0]]) assert.ok(Math.abs(loudest(from, to) - wanted) < 0.02, `${from}: ${loudest(from, to)}`);
    const beeps = readBeeps(await save(edit('film', [['fast', { start: 30, in: 50, out: 200, volume: 100 }]]), wav));
    assert.ok(beeps.length >= 3);
    for (const { at, second } of beeps) assert.ok(Math.abs(at - ((30 * 1001 / 24000 + second - 100 - 1) % 40 + 40) % 40) < 0.004, `${second} at ${at}`);
});

test('a hidden main video is black, and a layer behind it is only seen in the bars', async () => {
    encodeLossless(true);
    const job = edit('disc', [['fast', { x: 0, y: 0, w: 50 }]]);
    const main = job.project.layers.find(layer => layer.main);
    const hidden = await save({ ...job, project: P.setLayer(job.project, main.id, { hidden: true }).project });
    assert.ok(pixels(hidden, '100:100:250:150').subarray(0, 10000).every(value => value === 16));
    assert.equal(readFrames(hidden).length, media.disc.facts.frames);

    const wide = (project) => P.pickOutput(project, { ratio: '16:9' }).project;
    const without = edit('disc');
    const plain = await save({ ...without, project: wide(without.project) });
    const back = edit('disc', [['fast', { x: 0, y: 0, w: 100 }]]);
    const behind = await save({ ...back, project: wide(P.moveLayer(back.project, back.project.layers[0].id, 1).project) });
    const { width, height } = P.frameSize(wide(without.project));
    const { x, width: own } = P.place({ width, height }, back.project.media[0]);
    assert.ok(x > 20);
    const middle = `${own}:${height}:${x}:0`;
    assert.ok(pixels(plain, middle).equals(pixels(behind, middle)));
    assert.ok(!pixels(plain, `${x}:${height}:0:0`).equals(pixels(behind, `${x}:${height}:0:0`)));
    const all = edit('disc', [['fast', { x: 0, y: 0, w: 100 }]]); // without bars, nobody can see it
    const covered = P.trim(P.moveLayer(all.project, all.project.layers[0].id, 1).project, 'i3', 'out', 200).project;
    assert.ok(pixels(await save({ ...all, project: covered })).equals(pixels(await save(edit('disc', [], [0, 200])))));
    encodeLossless(false);
});

test('the AI enlarges only what is too small, and the main picture stays the same', async () => {
    encodeLossless(true);
    const ai = { upscale: true, aiUpscale: true, upscaleMode: '2x', aiModel: 'animation', look: 'sharp' };
    const cut = [0, 60];
    const plain = await save(edit('disc', [], cut), ai);
    const from = server.spawned.length;
    const layers = [['fast', { start: 5, in: 0, out: 60, x: 50, y: 0, w: 30 }], ['film', { start: 10, in: 0, out: 40, x: 40, y: 0, w: 60 }]];
    const job = edit('disc', layers, cut);
    const layered = await save(job, ai);
    const programs = server.spawned.slice(from).filter(({ spawnargs }) => spawnargs.some(arg => /fake-realesrgan/.test(arg)));
    const folders = programs.map(({ spawnargs }) => spawnargs[spawnargs.indexOf('-i') + 1]);
    assert.ok(folders.some(dir => /layer\d/.test(dir)));
    assert.equal(new Set(folders.filter(dir => /layer\d/.test(dir)).map(dir => dir.match(/layer\d/)[0])).size, 1); // the small one has enough pixels
    const [frameWidth, frameHeight] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', layered], { encoding: 'utf8' }).split(',').map(Number);
    const left = `250:${frameHeight}:0:0`;
    assert.ok(pixels(plain, left).equals(pixels(layered, left)));
    const film = P.placedLayers(job.project).find(({ media: { name } }) => name === 'film');
    const { width, height, x } = P.placeLayer({ width: frameWidth, height: frameHeight }, film.media, film.item);
    const shown = readFrames(layered, null, `${width}:${height}:${x}:0`);
    for (const place of [12, 30, 45]) assert.equal(shown[place], media.film.shown[film.frameOf(place)]);
    encodeLossless(false);
});

test('what is after the end of the video stays in the project and is not exported', async () => {
    const job = edit('film', [['fast', { start: 100, x: 0, y: 0, w: 50 }], ['tone0', { start: 110 }]]);
    assert.equal(P.pastEnd(job.project).length, 2);
    const result = await save(job);
    assert.equal(readFrames(result).length, 120);
    const away = P.trim(job.project, 'i3', 'out', 60).project; // now all of them are outside
    assert.equal(P.isLayered(away), false);
    assert.equal(readFrames(await save({ ...job, project: away })).length, 60);
});

test('the mix is the same however it is divided, and quiet places are not changed', () => {
    const [channels, rate] = [2, 48000];
    const tracks = Array.from({ length: 8 }, (_, k) => Int16Array.from({ length: 2 * rate }, (_, i) => (i > 40000 && i < 60000 ? 32767 : 400) * Math.sin((i >> 1) * (0.02 + k * 0.013))));
    const run = (block) => {
        const limiter = mix.createLimiter({ channels, rate });
        const out = [];
        for (let from = 0; from < rate; from += block) {
            const sum = new Float32Array(Math.min(block, rate - from) * channels);
            for (const track of tracks) mix.add(sum, track.subarray(from * channels, from * channels + sum.length), { channels, rate });
            out.push(...mix.toSamples(limiter.push(sum)));
        }
        out.push(...mix.toSamples(limiter.end()));
        return out.slice(limiter.delay * channels);
    };
    const whole = run(rate);
    assert.deepEqual(run(1000), whole);
    const sums = Array.from({ length: 38000 }, (_, i) => tracks.reduce((sum, track) => sum + track[i], 0));
    assert.deepEqual(whole.slice(0, 38000), sums);
});
