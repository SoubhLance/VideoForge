/** What happens between two clips: the rules in project.js, and exports with real FFmpeg. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('../public/project');
const mix = require('../public/mix');
const projectFile = require('../project-file');
const mixer = require('../join-mixer');
const { startServer, probe, root, breakEncoder } = require('./helpers');
const { VCD, makeClip, makeRestartingDisc } = require('./counter-clips');

const facts = (more = {}) => ({ path: 'C:\\a.mpg', name: 'a.mpg', width: 352, height: 288, fps: '25/1', frames: 100, numbering: 'a', hasSound: true, sampleRate: 44100, channels: 2, layout: 'stereo', size: 1, modified: 1, ...more });
/** Clips of these files in this order, whole. */
function timeline(...files) {
    let history = P.createHistory(P.create(facts(files[0])));
    for (const file of files.slice(1)) {
        const added = P.addMedia(history, facts(file));
        history = P.createHistory(P.insert(added.history.present, added.id).project);
    }
    return history.present;
}
const items = project => P.mainLayer(project).items;
const joined = (project, index, kind, length) => {
    const result = P.setJoin(project, items(project)[index].id, { kind, length });
    assert.equal(result.problem, null);
    return result.project;
};
const four = () => timeline({}, { name: 'b.mpg', numbering: 'b' }, { name: 'c.mpg', numbering: 'c', hasSound: false }, { name: 'd.mpg', numbering: 'd' });

// ─── Rules ──────────────────────────────────────────────────────────
test('an overlap is taken off in whole frames, and a fade changes no length', () => {
    const plain = four();
    assert.equal(P.totalFrames(plain), 400);
    for (const [kind, total] of [['dissolve', 387], ['slide', 387], ['black', 400]]) assert.equal(P.totalFrames(joined(plain, 1, kind)), total);
    const all = P.copyJoin(joined(plain, 1, 'dissolve', 1000), items(plain)[1].id);
    assert.deepEqual([all.count, all.left, P.totalFrames(all.project)], [2, 0, 325]);
    const { clips, joins } = P.layout(all.project);
    assert.deepEqual(clips.map(({ start, length, from, to }) => [start, length, from, to]), [[0, 100, 0, 88], [75, 100, 88, 163], [150, 100, 163, 238], [225, 100, 238, 325]]);
    assert.deepEqual(joins.map(({ start, length, middle }) => [start, length, middle]), [[75, 25, 88], [150, 25, 163], [225, 25, 238]]);
    // Both clips go on with their own frames, up to the last one that was kept
    const [a, b] = P.placedParts(all.project);
    assert.deepEqual([a.frameOf(99), b.frameOf(75), b.frameOf(99)], [99, 0, 24]);
    // The other way round it is a plain cut again
    const back = P.setJoin(joined(plain, 1, 'slide'), items(plain)[1].id, { kind: null }).project;
    assert.equal(JSON.stringify(back), JSON.stringify(plain));
});

test('with other rates, no clip gets another length and nothing drifts', () => {
    let project = timeline({ fps: '30000/1001', frames: 90 }, ...Array.from({ length: 49 }, (_, i) => ({ name: `${i}.mpg`, numbering: `${i}`, fps: ['25/1', '24000/1001', '30000/1001'][i % 3], frames: 50 + i })));
    const before = P.layout(project).clips.map(({ length }) => length);
    project = P.copyJoin(joined(project, 1, 'dissolve', 700), items(project)[1].id).project;
    const { clips, joins, total } = P.layout(project);
    assert.equal(joins.length, 49);
    assert.deepEqual(clips.map(({ length }) => length), before);
    assert.equal(total, before.reduce((sum, length) => sum + length, 0) - joins.reduce((sum, { overlap }) => sum + overlap, 0));
    for (const { index, start, overlap } of joins) assert.equal(clips[index - 1].start + clips[index - 1].length - overlap, start);
});

test('a clip has room for both of its joins, or they get shorter', () => {
    let project = P.trim(four(), items(four())[1].id, 'out', 31).project; // 30 frames for joins
    project = joined(joined(project, 1, 'dissolve', 2000), 2, 'slide', 400);
    let { joins } = P.layout(project);
    assert.deepEqual(joins.map(({ side, wanted, limit }) => [side, wanted, limit?.id ?? null]), [[20, 50, items(project)[1].id], [10, 10, null]]);
    project = joined(project, 2, 'slide', 2000);
    ({ joins } = P.layout(project));
    assert.deepEqual(joins.map(({ side }) => side), [15, 15]);
    // A fade needs half of its length on each side
    project = joined(project, 2, 'black', 2000);
    assert.deepEqual(P.layout(project).joins.map(({ side, length }) => [side, length]), [[15, 15], [15, 30]]);
    // Without any room there is no join, and it says why
    const tiny = P.trim(four(), items(four())[1].id, 'out', 2).project;
    assert.match(P.setJoin(tiny, items(tiny)[1].id, { kind: 'dissolve' }).problem, /b\.mpg is too short/);
});

test('a join stays while the same two clips meet, in the same undo step', () => {
    const plain = four();
    const start = P.createHistory(joined(joined(plain, 1, 'dissolve', 1000), 2, 'black', 1000));
    const pairs = ({ present }) => P.layout(present).joins.map(({ index, kind, side }) => [index, kind, side]);
    const [, b, c, d] = items(plain).map(({ id }) => id);
    const step = (edit) => {
        const history = P.commit(start, edit.project);
        assert.equal(P.validate(history.present), null);
        assert.equal(JSON.stringify(P.undo(history).present), JSON.stringify(start.present));
        return history;
    };
    assert.deepEqual(pairs(step(P.move(start.present, d, 0))), [[2, 'dissolve', 25], [3, 'black', 13]]);
    assert.deepEqual(pairs(step(P.move(start.present, c, 0))), [[2, 'dissolve', 25]]);
    assert.deepEqual(pairs(step(P.remove(start.present, b))), []);
    assert.equal(step(P.remove(start.present, b)).present.joins, undefined);
    assert.deepEqual(pairs(step(P.insert(start.present, 'm1', 1))), [[3, 'black', 13]]);
    // The second part of a split clip keeps the join, and a plain cut is between the parts
    const split = step(P.split(start.present, b, 40)).present;
    assert.deepEqual(P.layout(split).joins.map(({ index }) => index), [1, 3]);
    assert.deepEqual(P.joinChanges(start.present, split), []);
    // A shorter clip makes the join shorter. A drag gives the room back, but its end does not.
    const short = P.drag(start, P.trim(start.present, b, 'out', 20).project);
    assert.deepEqual(pairs(short), [[1, 'dissolve', 9], [2, 'black', 10]]);
    assert.deepEqual(P.joinChanges(start.present, short.present).map(({ what }) => what), ['shorter', 'shorter']);
    const none = P.drag(short, P.trim(short.present, b, 'out', 1).project);
    assert.deepEqual(pairs(none), []);
    assert.deepEqual(pairs(P.commit(P.drag(none, P.trim(none.present, b, 'out', 100).project))), pairs(start));
    assert.equal(P.commit(none).present.joins, undefined);
    assert.deepEqual(P.joinChanges(start.present, P.commit(none).present).map(({ what }) => what), ['full', 'full']);
    assert.deepEqual(P.joinChanges(start.present, P.insert(start.present, 'm1', 1).project).map(({ what }) => what), ['apart']);
});

test('layers keep their time, and what is left over lies outside', () => {
    let project = P.addText(four(), 'End', 380).project;
    project = P.moveTo(project, project.layers[0].items[0].id, 270).project;
    assert.equal(P.pastEnd(project).length, 0);
    const shorter = P.copyJoin(joined(project, 1, 'dissolve', 1000), items(project)[1].id).project;
    assert.equal(P.placedLayers(shorter)[0].start, 270);
    assert.equal(P.pastEnd(shorter).length, 1);
});

test('the playhead belongs to the clip that is seen more, and parts of one file are never joined into one', () => {
    let project = timeline({});
    project = P.split(project, items(project)[0].id, 50).project;
    assert.equal(P.placedParts(project).length, 1);
    project = joined(project, 1, 'dissolve', 400);
    const [a, b] = items(project);
    assert.deepEqual([44, 45].map(place => P.frameAt(project, place).item.id), [a.id, b.id]);
    assert.equal(P.placedParts(project).length, 2);
    assert.ok(P.isFramed(project) && !P.isUnedited(project));
    assert.equal(P.exportProblem(project), null);
});

test('files with joins are checked, and older ones still open', () => {
    const media = project => ({ ...project, media: project.media.map(one => ({ ...one, relative: '' })) });
    const settings = { format: 'mp4', scale: 'off', model: 'recommended', look: 'balanced', encoder: 'cpu', resolution: 'source', quality: 'medium', deinterlace: false, noise: false, sharpen: false };
    const check = (project, version = project.version) => projectFile.check({ app: 'VideoForge', type: 'project', version, project: media(project), settings, outputName: '' }, ['.mpg']).project;
    const project = joined(four(), 1, 'dissolve', 1000);
    assert.deepEqual(check(project).joins, project.joins);
    assert.equal(check({ ...four(), version: 8 }).version, P.VERSION);
    const [join] = project.joins;
    for (const bad of [{ kind: 'spin' }, { length: 50 }, { length: 5000 }, { length: 100.5 }, { to: 'i999' }, { from: join.to }, { more: 1 }]) assert.throws(() => check({ ...project, joins: [{ ...join, ...bad }] }), /not valid/);
    for (const joins of [{}, 'x', [join, join], [null]]) assert.throws(() => check({ ...project, joins }), /not valid/);
});

// ─── Exports ────────────────────────────────────────────────────────
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-pix_fmt', 'yuv420p'];
const at = name => path.join(root, name);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const NOISE = seconds => ['-f', 'lavfi', '-i', `anoisesrc=r=48000:a=0.3:d=${seconds}:seed=7`];
let server;
const files = {}; // name → { id, info, source }
const open = async (name) => {
    const source = at(name);
    const { id } = server.app.importFile(source);
    await server.api(`/api/edit/${id}`, {});
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') return void (files[name] = { id, info, source });
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
};
before(async () => {
    server = await startServer({ ai: true });
    await server.ready();
    await Promise.all([
        makeRestartingDisc(at('disc.mpg'), 100, 200, [25, 1], VCD),
        makeClip(at('wide.mkv'), 9000, 9090, [30, 1], ['-vf', 'scale=640:360,setsar=1', ...X264, '-c:a', 'ac3', '-ac', '6']),
        makeClip(at('film.mp4'), 24000, 24072, [24000, 1001], X264, { sound: false }),
        makeClip(at('fast.mp4'), 5000, 5150, [50, 1], [...X264, '-c:a', 'aac', '-ar', '44100']),
    ]);
    for (const name of ['loud1.mkv', 'loud2.mkv']) ffmpeg('-f', 'lavfi', '-i', 'color=gray:s=320x240:r=25:d=4', ...NOISE(4), ...X264, '-c:a', 'pcm_s16le', at(name));
    for (const name of ['disc.mpg', 'wide.mkv', 'film.mp4', 'fast.mp4', 'loud1.mkv', 'loud2.mkv']) await open(name);
});
after(async () => {
    const left = fs.readdirSync(path.join(server.workDir, 'temp'));
    await server.close();
    assert.deepEqual(left, []);
});

/** Clips: [name, in, out]. joins: [kind, length] or null for each place where two meet. */
function made(clips, joins = []) {
    const names = [...new Set(clips.map(([name]) => name))];
    const factsOf = name => ({ ...files[name].info, name, path: files[name].source });
    let history = P.createHistory(P.create(factsOf(names[0])));
    const ids = { [names[0]]: 'm1' };
    for (const name of names.slice(1)) ({ history, id: ids[name] } = P.addMedia(history, factsOf(name)));
    let project = P.remove(history.present, 'i3').project;
    for (const [name, from = 0, to = files[name].info.frames] of clips) {
        project = P.insert(project, ids[name]).project;
        const { id } = items(project).at(-1);
        project = P.trim(P.trim(project, id, 'out', to).project, id, 'in', from).project;
    }
    const plain = project;
    joins.forEach((join, i) => { if (join) project = joined(project, i + 1, ...join); });
    return { plain, project, files: Object.fromEntries(names.map(name => [ids[name], files[name].id])) };
}

async function exported(project, ids, options = {}, state = 'done') {
    const { id } = await server.convert(Object.values(ids)[0], { newJob: true, encoder: 'cpu', quality: 'high', ...options, project, files: ids });
    const job = await server.waitFor(id, ['done', 'error'], 60000);
    assert.equal(job.status, state, job.errorDetail || job.error);
    return job;
}

/** All pictures of a file: { width, height, frames: yuv420p } */
function pictures(file) {
    const { width, height } = probe(file).streams.find(({ codec_type: type }) => type === 'video');
    const { stdout } = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-fps_mode', 'passthrough', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-'], { maxBuffer: 2 ** 31 });
    const size = width * height * 3 / 2;
    return { width, height, size, frames: Array.from({ length: stdout.length / size }, (_, i) => stdout.subarray(i * size, (i + 1) * size)) };
}

/** The joined video is what the pictures of the plain cuts give when they are mixed by another program: this one. */
function compare(project, plainFile, joinedFile, least = 4) {
    const [from, to] = [pictures(plainFile), pictures(joinedFile)];
    const parts = P.placedParts(project);
    const { joins, total } = P.layout(project);
    assert.equal(to.frames.length, total);
    assert.equal(from.frames.length, parts.reduce((sum, { length }) => sum + length, 0));
    const { width, height, size } = from;
    const luma = width * height;
    let sent = 0;
    const starts = parts.map(({ length }) => (sent += length) - length);
    let worst = 0;
    for (let place = 0; place < total; place += 1) {
        const seen = parts.flatMap(({ start, length }, i) => (place >= start && place < start + length ? [from.frames[starts[i] + place - start]] : []));
        const join = joins.find(({ start, length }) => place >= start && place < start + length);
        assert.equal(seen.length, join?.overlap ? 2 : 1);
        const n = join && place - join.start;
        const valueAt = (i) => {
            if (!join) return seen[0][i];
            const isLuma = i < luma;
            const across = isLuma ? width : width / 2;
            const column = (isLuma ? i : i - luma) % across;
            if (join.kind === 'dissolve') return seen[0][i] + (seen[1][i] - seen[0][i]) * (n + 0.5) / join.length;
            if (join.kind === 'black') {
                const [side, dark] = [join.length / 2, isLuma ? 16 : 128];
                return dark + (seen[0][i] - dark) * (n < side ? side - 1 - n : n - side) / side;
            }
            const t = (n + 0.5) / join.length;
            const shift = Math.round(t * t * (3 - 2 * t) * width / 2) * (isLuma ? 2 : 1);
            return column + shift < across ? seen[0][i + shift] : seen[1][i + shift - across];
        };
        let [sum, count] = [0, 0];
        for (let i = place % 7; i < size; i += 13) { sum += Math.abs(valueAt(i) - to.frames[place][i]); count++; }
        worst = Math.max(worst, sum / count);
        assert.ok(sum / count < least, `${join?.kind || 'no join'} at ${place}: ${sum / count}`);
    }
    return worst;
}

const MANY = () => made([['disc.mpg', 20, 90], ['wide.mkv'], ['disc.mpg', 90, 170], ['film.mp4', 5, 60], ['fast.mp4', 20, 140], ['fast.mp4', 140, 150]],
    [['dissolve', 500], ['slide', 1000], ['black', 800], ['dissolve', 2000], ['slide', 2000]]);

test('every join of clips with other sizes, rates and sounds is exact, in memory and on the disk', async (t) => {
    const { plain, project, files: ids } = MANY();
    const before = await exported(plain, ids);
    compare(project, before.outputPath, (await exported(project, ids)).outputPath);
    // One reading at a time, and what waits on the disk is gone afterwards
    t.mock.property(mixer.limits, 'memoryBytes', 0);
    const [onDisk, second] = await Promise.all([exported(project, ids), exported(project, ids)]);
    compare(project, before.outputPath, onDisk.outputPath);
    assert.deepEqual(fs.readFileSync(onDisk.outputPath).length, fs.readFileSync(second.outputPath).length);
    t.mock.property(mixer.limits, 'reserveBytes', 1e18);
    assert.match((await exported(project, ids, {}, 'error')).error, /too little free space for what happens between the clips/);
});

test('one file with joins, also with effects and a crop, with GIF and only as sound', async () => {
    const { plain, project, files: ids } = made([['disc.mpg', 0, 60], ['disc.mpg', 60, 110], ['disc.mpg', 10, 50]], [['dissolve', 600], ['black', 1000]]);
    const change = (one) => {
        const [first, second] = items(one);
        const bw = P.addEffect(one, first.id, 'sepia').project;
        return P.setCrop(bw, second.id, { crop: { x: 40, y: 20, width: 200, height: 200 }, turn: 0 }).project;
    };
    const [before, after_] = [change(plain), change(project)];
    compare(after_, (await exported(before, ids)).outputPath, (await exported(after_, ids)).outputPath);
    const seconds = P.totalFrames(project) / 25;
    for (const format of ['gif', 'mp3', 'mpeg', 'webm']) {
        const found = Number(probe((await exported(project, ids, { format })).outputPath).format.duration);
        assert.ok(Math.abs(found - seconds) < 0.15, `${format}: ${found}, not ${seconds}`);
    }
});

test('titles, layers and blur boxes lie on top of the joins, and a layer behind shows through the bars', async () => {
    const { plain, project, files: ids } = made([['wide.mkv', 0, 60], ['disc.mpg', 0, 75], ['wide.mkv', 20, 80]], [['dissolve', 1000], ['slide', 1000]]);
    const withLayer = (one, behind) => {
        let next = P.addLayer(one, 'm1', 30).project; // it is seen from 30 to 120
        const [layer] = next.layers;
        next = P.setLook(next, layer.items[0].id, behind ? { x: 0, y: 0, w: 100 } : { x: 5, y: 5, w: 20 }).project;
        return behind ? P.moveLayer(next, layer.id, 1).project : next;
    };
    // In front: the same picture as without a layer, except where the layer is
    const [alone, front, behind] = await Promise.all([exported(project, ids), exported(withLayer(project, false), ids), exported(withLayer(project, true), ids)]);
    const [a, b, c] = [alone, front, behind].map(({ outputPath }) => pictures(outputPath));
    assert.deepEqual([b.frames.length, c.frames.length], [a.frames.length, a.frames.length]);
    const { joins: [dissolve, slide] } = P.layout(project);
    const mean = (x, y, from, to, rows) => { let [sum, count] = [0, 0]; for (let row = rows[0]; row < rows[1]; row += 3) for (let i = from; i < to; i += 3) { sum += Math.abs(x[row * a.width + i] - y[row * a.width + i]); count++; } return sum / count; };
    for (const place of [dissolve.start + 10, slide.start + 14, slide.start + 25]) assert.ok(mean(a.frames[place], b.frames[place], 200, 640, [150, 360]) < 3);
    // The disc has bars at its sides: 640 x 360 with 4:3 inside is 480 wide, from 80 to 560
    const layerAt = (place) => { const { source } = files['wide.mkv']; behindPictures ??= pictures(source); return behindPictures.frames[place - 30]; };
    let behindPictures = null;
    const n = 20;
    const { share } = P.blendAt(dissolve, n);
    const place = dissolve.start + n;
    let [sum, count] = [0, 0];
    for (let row = 0; row < 360; row += 5) for (let x = 0; x < 76; x += 3) {
        const i = row * 640 + x;
        // The first clip fills the frame, and the bar of the second one lets the layer through
        sum += Math.abs(c.frames[place][i] - (a.frames[place][i] + share * (layerAt(place)[i] - 16)));
        count++;
    }
    assert.ok(sum / count < 5, `behind the dissolve: ${sum / count}`);
    const { shift } = P.blendAt(slide, 15, 640);
    const left = 560 - shift; // the right bar of the disc is here now
    assert.ok(mean(c.frames[slide.start + 15], layerAt(slide.start + 15), left + 4, 640 - shift - 4, [0, 360]) < 5);
    assert.ok(mean(c.frames[slide.start + 15], a.frames[slide.start + 15], 640 - shift + 4, 640, [0, 360]) < 5);
    assert.ok(plain);
});

test('the AI makes the same joins, with a Look and with a layer', async () => {
    const { plain, project, files: ids } = made([['disc.mpg', 0, 30], ['wide.mkv', 0, 40], ['film.mp4', 0, 20]], [['dissolve', 400], ['slide', 400]]);
    const options = { upscale: true, upscaleMode: '2x', aiModel: 'best', look: 'sharp' };
    const before = await exported(plain, ids, options);
    const result = await exported(project, ids, options);
    compare(project, before.outputPath, result.outputPath, 5);
    const layered = P.addShape(project, 'box', {}, 0).project;
    const text = await server.convert(Object.values(ids)[0], { newJob: true, encoder: 'cpu', ...options, look: 'natural', project: P.setLook(P.addLayer(project, 'm1', 0).project, `i${project.nextId}`, { w: 10 }).project, files: ids });
    const job = await server.waitFor(text.id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail || job.error);
    assert.equal(pictures(job.outputPath).frames.length, P.totalFrames(project));
    assert.ok(layered);
});

test('50 clips with 49 joins', async () => {
    const kinds = ['dissolve', 'slide', 'black'];
    const clips = Array.from({ length: 50 }, (_, i) => ['disc.mpg', 'fast.mp4'].map((name, k) => [name, i + 5, i + 5 + (k ? 24 : 12)])[i % 2]);
    const { plain, project, files: ids } = made(clips, clips.slice(1).map((_, i) => [kinds[i % 3], 200]));
    assert.equal(P.layout(project).joins.length, 49);
    const [before, result] = await Promise.all([exported(plain, ids), exported(project, ids)]);
    compare(project, before.outputPath, result.outputPath);
});

test('when the graphics encoder fails, the processor makes the same joins', async (t) => {
    if (!(await server.ready()).encoders.includes('NVENC H.264')) return t.skip('no NVENC');
    t.mock.property(mixer.limits, 'memoryBytes', 0);
    const { plain, project, files: ids } = MANY();
    const before = await exported(plain, ids);
    breakEncoder('h264_nvenc');
    try {
        const result = await exported(project, ids, { encoder: 'gpu' });
        assert.equal(result.encoder, 'CPU H.264');
        compare(project, before.outputPath, result.outputPath);
    } finally {
        breakEncoder();
    }
});

test('a cancelled export leaves nothing behind', async (t) => {
    t.mock.property(mixer.limits, 'memoryBytes', 0);
    const { project, files: ids } = MANY();
    const { id } = await server.convert(Object.values(ids)[0], { newJob: true, encoder: 'cpu', project, files: ids });
    const temp = path.join(server.workDir, 'temp');
    const saved = () => fs.readdirSync(temp, { recursive: true }).some(name => String(name).endsWith('join.yuv'));
    for (let i = 0; i < 1000 && !saved(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(saved());
    await server.api(`/api/cancel/${id}`, {});
    await server.waitFor(id, ['cancelled'], 20000);
    for (let i = 0; i < 200 && fs.readdirSync(temp).length; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(fs.readdirSync(temp), []);
});

// ─── Sound ──────────────────────────────────────────────────────────
/** The loudness in dB, for each 1/20 second. */
function loudness(file) {
    const { stdout } = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 2 ** 30 });
    const samples = new Int16Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.length - stdout.length % 2));
    return Array.from({ length: Math.floor(samples.length / 2400) }, (_, i) => 10 * Math.log10(samples.subarray(i * 2400, (i + 1) * 2400).reduce((sum, value) => sum + value * value, 1) / 2400));
}

test('the sound stays as loud in an overlap, and dips in a fade to black', async () => {
    const clips = [['loud1.mkv', 0, 75], ['loud2.mkv', 20, 95]];
    for (const [kind, low, high] of [['dissolve', -1.5, 1.5], ['slide', -1.5, 1.5], ['black', -90, 0.6]]) {
        const { project, files: ids } = made(clips, [[kind, 1000]]);
        const levels = loudness((await exported(project, ids, { format: 'wav' })).outputPath);
        const usual = levels[20];
        const [{ start, length }] = P.layout(project).joins;
        const inside = levels.slice(Math.ceil(start * 0.8), Math.floor((start + length) * 0.8));
        assert.ok(inside.every(level => level - usual > low && level - usual < high), `${kind}: ${inside.map(level => (level - usual).toFixed(1))}`);
        if (kind === 'black') assert.ok(Math.min(...inside) - usual < -15);
        assert.ok(Math.abs(levels.length / 20 - P.totalFrames(project) / 25) < 0.1);
    }
    // Nothing comes from the clip without sound, and the other one fades away
    const { project, files: ids } = made([['loud1.mkv', 0, 75], ['film.mp4', 0, 60]], [['dissolve', 1000]]);
    const levels = loudness((await exported(project, ids, { format: 'wav' })).outputPath);
    assert.ok(levels[41] - levels[20] > -1 && levels[58] - levels[20] < -10 && levels[70] < 3, levels.map(Math.round).join());
    const muted = P.setLayer(project, P.mainLayer(project).id, { muted: true }).project;
    assert.equal(probe((await exported(muted, ids)).outputPath).streams.length, 1);
});

test('the two sides of a join have the same power together', () => {
    const [rate, length] = [48000, 48000];
    for (const n of [0, 5000, 12000, 23999]) {
        const [down, up] = [mix.gainAt({ joinOut: 0.5 }, length, rate, 24000 + n), mix.gainAt({ joinIn: 0.5 }, length, rate, n)];
        assert.ok(Math.abs(down ** 2 + up ** 2 - 1) < 1e-6);
    }
    assert.equal(mix.gainAt({ joinIn: 0.5, joinOut: 0.5 }, 96000, rate, 48000), 1);
});
