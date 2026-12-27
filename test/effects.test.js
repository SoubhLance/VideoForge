/**
 * Effects: what a study finds, the rules in the project, and every export path. The exported colours are compared with what
 * effects.js says for the same pixel, which is also what the player shows. All clips are generated.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, root, encodeLossless } = require('./helpers');
const E = require('../public/effects');
const P = require('../public/project');
const projectFile = require('../project-file');
const { placesOf } = require('../effect-study');

const file = (name) => path.join(root, name);
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '4', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
let server;
const media = {}; // name → { id, facts }
const does = ({ project, problem }) => { assert.equal(problem, null); assert.equal(P.validate(project), null); return project; };

// ─── Scenes ─────────────────────────────────────────────────────────
const wave = (x, y) => 0.5 + 0.25 * Math.sin(x / 3.1 + Math.sin(y / 5)) + 0.25 * Math.sin(y / 4.3 + x / 9);
const mix = (a, b, t) => a.map((v, k) => v + (b[k] - v) * t);
const SCENES = {
    /** Red cloth, marigolds and gold. There is no black and no white in it. */
    wedding: (x, y, t) => {
        const at = x + t * 9;
        if (y > 58) return mix([0.55, 0.30, 0.05], [0.92, 0.68, 0.18], wave(at, y));
        if (Math.abs(y - 14 - 6 * Math.abs(Math.sin(at / 15))) < 4 || at % 29 < 3) return mix([0.80, 0.36, 0.02], [1, 0.80, 0.10], wave(at * 3, y * 3));
        if (Math.hypot(x - 45, y - 38) < 9) return [0.72, 0.48, 0.33];
        return mix([0.42, 0.03, 0.05], [0.80, 0.10, 0.10], wave(at, y));
    },
    /** Hills that fade into the mist. The darkest thing is a grey tree. */
    mist: (x, y, t) => {
        const at = x + t * 9;
        if (Math.abs(at % 40 - 20) < 2 && y > 40) return [0.36, 0.39, 0.39];
        return y > 24 + 5 * Math.sin(at / 11) ? mix([0.55, 0.58, 0.58], [0.72, 0.75, 0.76], wave(at, y)) : [0.80, 0.82, 0.84];
    },
    /** A bit of everything, with real black and white. */
    street: (x, y, t) => {
        const at = x + t * 9;
        if (at % 31 < 6) return [0.02, 0.02, 0.03];
        if (at % 23 < 5) return [0.95, 0.94, 0.92];
        return y > 40 ? mix([0.15, 0.30, 0.10], [0.40, 0.55, 0.25], wave(at, y)) : mix([0.30, 0.45, 0.75], [0.70, 0.80, 0.92], wave(at, y));
    },
};
const fade = (c) => { const l = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]; return c.map((v, k) => [0.21, 0.16, 0.19][k] + (l + (v - l) * 0.58) * [0.59, 0.55, 0.52][k]); };
const [W, H] = [88, 72];
const picture = (colourAt) => { const data = new Uint8Array(W * H * 3); for (let y = 0, i = 0; y < H; y++) for (let x = 0; x < W; x++, i += 3) colourAt(x, y).forEach((v, k) => { data[i + k] = Math.round(255 * Math.max(0, Math.min(1, v))); }); return data; };
const shots = (scene, isFaded = false, count = 12) => Array.from({ length: count }, (_, n) => picture((x, y) => (isFaded ? fade(SCENES[scene](x, y, n)) : SCENES[scene](x, y, n))));
const meanOf = (frames, fx = {}) => { const sum = [0, 0, 0]; let count = 0; for (const frame of frames) for (let i = 0; i < frame.length; i += 21) { E.colourOf([frame[i], frame[i + 1], frame[i + 2]].map(v => v / 255), fx).forEach((v, k) => { sum[k] += v * 255; }); count++; } return sum.map(v => v / count); };
const away = (a, b) => Math.hypot(...a.map((v, k) => v - b[k]));

test('strong real colours are no fault, and a faded wedding does not turn blue or green', () => {
    assert.equal(E.studyColours(shots('wedding'), W, H).found, 'healthy');
    assert.equal(E.studyColours(shots('street'), W, H).found, 'healthy');
    const old = shots('wedding', true);
    const study = E.studyColours(old, W, H);
    assert.equal(study.found, 'faded');
    const [real, faded, fixed] = [meanOf(shots('wedding')), meanOf(old), meanOf(old, { fix: { ...study, strength: 100 } })];
    assert.ok(away(fixed, real) < away(faded, real) * 0.8, `${fixed} is not nearer to ${real} than ${faded}`);
    assert.ok(fixed[0] > fixed[1] + 50 && fixed[1] > fixed[2], `red, then yellow: ${fixed}`);
    const street = E.studyColours(shots('street', true), W, H);
    const right = away(meanOf(shots('street', true), { fix: { ...street, strength: 100 } }), meanOf(shots('street')));
    assert.ok(right < away(meanOf(shots('street', true)), meanOf(shots('street'))), 'a normal faded scene gets better');
});

test('mist stays misty', () => {
    const real = shots('mist');
    const study = E.studyColours(real, W, H);
    assert.ok(away(meanOf(real, { fix: { ...study, strength: 70 } }), meanOf(real)) < 18, JSON.stringify(study));
});

test('black, single coloured and repeated pictures say nothing, and with too few others nothing is changed', () => {
    const black = picture(() => [0, 0, 0]);
    const blue = picture(() => [0.1, 0.2, 0.8]);
    const good = shots('street', true);
    const right = E.studyColours(good, W, H);
    assert.deepEqual(E.studyColours([black, blue, ...good, blue, black, good[0], good[0], good[0]], W, H), right);
    for (const frames of [[], [black, black, blue, blue], [good[0], good[0], good[0], good[0], black], [good[0], good[1]]]) {
        assert.deepEqual(E.studyColours(frames, W, H), { found: 'little', low: [0, 0, 0], gain: [1, 1, 1], colour: 1 });
    }
    const places = placesOf({ in: 100, out: 1100, num: 25, den: 1, damaged: [{ from: 10, to: 20 }] });
    assert.ok(places.length > 30 && places.every(frame => frame >= 100 && frame < 1100 && (frame < 250 || frame > 500)), 'damaged parts are left out');
});

test('the same colour always gives the same colour, zero changes nothing, and the table says what the formula says', () => {
    const fix = { low: [0.15, 0.1, 0.12], gain: [1.5, 1.4, 1.45], colour: 1.3, strength: 70 };
    for (const fx of [{ fix }, { light: [40, -30, 60] }, ...['warm', 'bw', 'sepia', 'tape'].map(kind => ({ look: [kind, 80] })), { fix, light: [12, 10, 15], look: ['warm', 60] }]) {
        const table = E.tableOf(fx);
        const out = new Uint8ClampedArray(3);
        for (let i = 0; i < 400; i++) {
            const colour = [i * 37 % 256, i * 91 % 256, i * 151 % 256];
            E.lookUp(table, ...colour, out, 0);
            const wanted = E.colourOf(colour.map(v => v / 255), fx).map(v => v * 255);
            assert.ok(wanted.every((v, k) => Math.abs(v - out[k]) < 5), `${JSON.stringify(fx)} ${colour}: ${out} ${wanted}`);
        }
    }
    const zero = [{ ...E.make('fix', { in: 0, out: 9 }), strength: 0 }, { ...E.make('light'), brightness: 0, contrast: 0, warmth: 0 }, { ...E.make('sharp'), strength: 0 }, { ...E.make('bw'), strength: 0 }];
    assert.equal(E.active(zero, []), null);
    assert.equal(E.active([{ ...E.make('bw'), on: false }], []), null);
});

// ─── The project ────────────────────────────────────────────────────
const FACTS = { kind: 'video', name: 'clip.mp4', path: '', frames: 1000, numbering: 'n1', fps: '25/1', width: 320, height: 240, hasSound: true };
const FOUND = { found: 'faded', low: [0.15, 0.1, 0.12], gain: [1.5, 1.4, 1.45], colour: 1.3 };
const still = (from, out) => ({ kind: 'steady', in: from, out, path: E.packMoves(Array.from({ length: out - from }, () => [0, 0, 0])), width: 320, height: 240, fps: 25 });

test('effects are steps, a second look takes the place of the first, and a split keeps the correction', () => {
    let project = does(P.addEffect(P.create(FACTS), 'i3', 'fix'));
    assert.deepEqual(P.missingStudies(project), [{ mediaId: 'm1', kind: 'fix', in: 0, out: 1000 }]);
    assert.match(P.exportProblem(project), /still looking/);
    assert.equal(P.isUntouched(project), false);
    assert.equal(P.isFramed(project), false, 'nothing changes until the study is done');
    let history = P.commit(P.createHistory(P.create(FACTS)), project);
    history = P.undo(P.everywhere(history, one => P.addStudy(one, 'm1', { kind: 'fix', in: 0, out: 1000, ...FOUND })));
    assert.equal(P.redo(history).present.studies.length, 1, 'undo during a study does not lose it');
    project = P.redo(history).present;
    assert.deepEqual([P.missingStudies(project), P.exportProblem(project), P.isFramed(project)], [[], null, true]);
    project = does(P.addEffect(does(P.addEffect(project, 'i3', 'warm')), 'i3', 'light'));
    project = does(P.addEffect(project, 'i3', 'sepia'));
    assert.deepEqual(project.layers[0].items[0].effects.map(({ kind }) => kind), ['fix', 'sepia', 'light']);
    const both = does(P.split(project, 'i3', 400));
    assert.deepEqual([P.missingStudies(both), P.keptParts(both).length], [[], 1], 'no new study, and still one part');
    const other = does(P.setEffect(both, 'i4', 'sepia', { strength: 20 }));
    assert.deepEqual(P.keptParts(other).map(({ fx }) => fx.look), [['sepia', 80], ['sepia', 20]]);
    assert.deepEqual(P.missingStudies(does(P.setEffect(both, 'i4', 'fix', {}, true))), [{ mediaId: 'm1', kind: 'fix', in: 400, out: 1000 }], 'Study again is for this part');
    assert.equal(P.setEffect(both, 'i4', 'sepia', { strength: 500 }).project.layers[0].items[1].effects[1].strength, 100);
    assert.equal(P.keptParts(does(P.setCrop(both, 'i4', { crop: { x: 0, y: 0, width: 160, height: 120 } })))[1].fx.look[0], 'sepia', 'a crop keeps the effects');
    const none = ['fix', 'sepia', 'light'].reduce((one, kind) => does(P.removeEffect(one, 'i3', kind)), project);
    assert.equal(P.isUntouched(none), true);
    assert.equal(P.tidy(none).studies, undefined);
});

test('all clips get the effects in one go, but not titles, sounds or locked layers', () => {
    let project = does(P.split(P.create(FACTS), 'i3', 400));
    project = does(P.addText(project, 'Title', 0));
    project = does(P.addEffect(does(P.addEffect(project, 'i3', 'fix')), 'i3', 'bw'));
    const { count, ...edit } = P.copyEffects(project, 'i3');
    project = does(edit);
    assert.equal(count, 1);
    assert.deepEqual(P.missingStudies(project), [{ mediaId: 'm1', kind: 'fix', in: 0, out: 400 }, { mediaId: 'm1', kind: 'fix', in: 400, out: 1000 }]);
    const text = project.layers.find(({ type }) => type === 'text').items[0].id;
    assert.match(P.addEffect(project, text, 'bw').problem, /video clips/);
    assert.match(P.addEffect(P.create({ ...FACTS, hdr: true }), 'i3', 'bw').problem, /HDR/);
});

test('a project file keeps effects and studies, and one of version 7 or with something unknown is handled', () => {
    let project = P.addStudy(does(P.addEffect(P.create(FACTS), 'i3', 'fix')), 'm1', { kind: 'fix', in: 0, out: 1000, ...FOUND });
    project = P.addStudy(does(P.addEffect(project, 'i3', 'steady')), 'm1', still(0, 1000));
    const settings = { format: 'mp4', scale: 'off', model: 'recommended', look: 'balanced', deinterlace: false, noise: false, sharpen: false, resolution: 'source', quality: 'high', encoder: 'gpu' };
    const content = (one) => ({ project: { ...one, media: one.media.map(entry => ({ ...entry, path: 'C:\\clip.mp4', relative: '', size: 1, modified: 1 })) }, settings, outputName: 'out' });
    const opened = (one, change = () => {}) => { const data = JSON.parse(projectFile.toText(content(one))); change(data); return projectFile.check(data, ['.mp4']).project; };
    const again = opened(project);
    assert.deepEqual([again.studies, again.layers], [project.studies, project.layers]);
    const old = opened(P.create(FACTS), (data) => { data.version = data.project.version = 7; });
    assert.equal(old.version, P.VERSION);
    assert.throws(() => opened(project, (data) => { data.project.layers[0].items[0].effects[0].kind = 'glitter'; }), /does not know the effect glitter/);
    assert.throws(() => opened(project, (data) => { data.project.studies[1].path = 'x'; }), /not valid/);
    assert.throws(() => opened(project, (data) => { data.project.version = P.VERSION + 1; }), /newer/);
    // The frames were counted in another way: the studies are done again
    const { project: counted } = P.renumber(project, 'm1', { ...FACTS, frames: 900, numbering: 'n2' });
    assert.equal(P.validate(counted), null);
    assert.deepEqual(P.missingStudies(counted).map(({ kind, out }) => [kind, out]), [['fix', 900], ['steady', 900]]);
});

test('Steady follows the frame numbers, hides every edge and leaves a new scene alone', () => {
    const moves = Array.from({ length: 200 }, (_, n) => (n === 90 ? [140, 60, 0] : [6 * Math.sin(n * 2.1), 5 * Math.cos(n * 1.7), 0.002 * Math.sin(n)]));
    const study = { ...still(50, 250), path: E.packMoves(moves) };
    assert.equal(E.problemOfStudy(study), null);
    for (const strength of [20, 50, 100]) {
        const { zoom, x, y, angle } = E.steady(study, strength);
        assert.ok(zoom >= 0.87 && zoom < 1);
        x.forEach((_, n) => {
            const [cos, sin] = [Math.cos(angle[n]), Math.abs(Math.sin(angle[n]))];
            assert.ok(zoom * (cos * 160 + sin * 120) + Math.abs(x[n]) <= 160.01 && zoom * (cos * 120 + sin * 160) + Math.abs(y[n]) <= 120.01, `frame ${n}`);
        });
    }
    assert.deepEqual(E.steadyAt(study, 50, 10), E.steadyAt(study, 50, 50), 'in front of the study, its first frame counts');
    assert.ok(E.zoomOf(study, 100) <= 15);
});

// ─── Exports ────────────────────────────────────────────────────────
const PATCHES = [8, 6]; // 40 x 40 pixels each
const patchColour = (i) => [30 + i * 67 % 200, 25 + i * 113 % 205, 35 + i * 29 % 190];
function makePatches(name, seconds, more = []) {
    const [columns, rows] = PATCHES;
    const data = Buffer.alloc(320 * 240 * 3);
    for (let y = 0, i = 0; y < 240; y++) for (let x = 0; x < 320; x++, i += 3) data.set(patchColour(Math.floor(y / (240 / rows)) * columns + Math.floor(x / (320 / columns))), i);
    fs.writeFileSync(file(`${name}.rgb`), data);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', '320x240', '-i', file(`${name}.rgb`), '-f', 'lavfi', '-i', `sine=d=${seconds}`, '-vf',
        ['loop=-1:1', 'fps=25', 'scale=out_color_matrix=bt601:out_range=tv:flags=accurate_rnd+full_chroma_int', ...more].join(','), '-t', `${seconds}`, ...X264, file(`${name}.mp4`)]);
}

async function open(name, ending = 'mp4') {
    const { id } = server.app.importFile(file(`${name}.${ending}`));
    await server.api(`/api/edit/${id}`, {});
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') { media[name] = { id, facts: { ...info, name, path: '' } }; return; }
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

before(async () => {
    server = await startServer({ ai: true });
    await server.ready();
    makePatches('patches', 1);
    makePatches('other', 1, ['negate']);
    const shake = "crop=320:240:'40+round(9*sin(n*1.9)+5*sin(n*0.7))':'40+round(8*cos(n*1.3))'";
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'mandelbrot=s=400x320:r=25:end_scale=0.3:start_scale=0.3', '-frames:v', '75', '-vf', `trim=end_frame=1,loop=74:1,${shake}`, ...X264, file('shaky.mp4')]);
    await Promise.all(['patches', 'other', 'shaky'].map(name => open(name)));
    encodeLossless(true);
});
after(async () => {
    encodeLossless(false);
    const left = fs.readdirSync(path.join(server.workDir, 'temp'));
    await server.close();
    assert.deepEqual(left, []);
});

const decode = (name, frame, filters = []) => spawnSync('ffmpeg', ['-v', 'error', '-i', name, '-vf', [`select='eq(n,${frame})'`, 'scale=in_color_matrix=bt601:flags=accurate_rnd+full_chroma_int', ...filters, 'format=rgb24'].join(','), '-frames:v', '1', '-f', 'rawvideo', '-'], { maxBuffer: 1e9 }).stdout;
const start = (project, options = {}, main = 'patches', files = {}) => server.convert(media[main].id, { newJob: true, encoder: 'cpu', format: 'mkv', quality: 'high', ...options, project, files: { m1: media[main].id, ...files } });
async function save(...args) {
    const { id } = await start(...args);
    const job = await server.waitFor(id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail || job.error);
    return job.outputPath;
}
const base = (name = 'patches') => does(P.trim(P.create({ ...media[name].facts }), 'i3', 'out', 10));
const withStudy = (project, id = 'm1') => P.missingStudies(project).reduce((one, { kind, in: from, out }) => P.addStudy(one, id, kind === 'fix' ? { kind, in: from, out, ...FOUND } : still(from, out)), project);

/** The middle of every patch in the export against effects.js. at: where the picture is in it. */
function assertColours(output, fx, what, { from = 'patches', frame = 5, at = { x: 0, y: 0, width: 320, height: 240 }, size = { width: 320, height: 240 }, limit = 4 } = {}) {
    const [before_, after_] = [decode(file(`${from}.mp4`), 3), decode(output, frame)];
    assert.equal(after_.length, size.width * size.height * 3, what);
    let worst = 0;
    for (let row = 0; row < PATCHES[1]; row++) for (let column = 0; column < PATCHES[0]; column++) {
        const [u, v] = [(column + 0.5) / PATCHES[0], (row + 0.5) / PATCHES[1]];
        const pixel = (data, width, x, y) => [...data.subarray(3 * (y * width + x), 3 * (y * width + x) + 3)];
        const old = pixel(before_, 320, Math.floor(u * 320), Math.floor(v * 240));
        const y = at.y + Math.floor(v * at.height);
        // The thin lines of the old tape are too fine for the colours of a video, which have half the size. So a few rows together
        const rows = E.linesOf(fx) ? Array.from({ length: 20 }, (_, i) => y - 10 + i) : [y];
        const mean = (colours) => [0, 1, 2].map(k => colours.reduce((sum, one) => sum + one[k], 0) / colours.length);
        const wanted = mean(rows.map(line => E.colourOf(old.map(value => value / 255), fx).map(value => 255 * value * E.lineAt((line - at.y + 0.5) / at.height, E.linesOf(fx)))));
        const got = mean(rows.map(line => pixel(after_, size.width, at.x + Math.floor(u * at.width), line)));
        worst = Math.max(worst, ...wanted.map((value, k) => Math.abs(value - got[k])));
    }
    assert.ok(worst <= limit, `${what}: a colour is ${worst.toFixed(1)} away`);
}

test('every colour effect is exported like the player shows it, at three strengths', async () => {
    const kinds = ['fix', 'light', 'warm', 'bw', 'sepia', 'tape', 'sharp'];
    const jobs = kinds.flatMap(kind => [25, 60, 100].map(strength => async () => {
        const values = kind === 'light' ? { brightness: strength / 2, contrast: -strength / 2, warmth: strength } : { strength };
        const project = withStudy(does(P.setEffect(does(P.addEffect(base(), 'i3', kind)), 'i3', kind, values)));
        const [{ fx }] = P.keptParts(project);
        assertColours(await save(project), fx, `${kind} ${strength}`);
    }));
    await Promise.all([0, 1, 2, 3].map(async () => { for (let job; (job = jobs.shift());) await job(); }));
});

test('a cropped clip, a join, a clip on top and the AI all keep the effects of each clip', async () => {
    const both = () => P.addMedia(P.createHistory(base()), { ...media.other.facts });
    const { id, history } = both();
    const files = { [id]: media.other.id };
    // Two files, each with its own look, and the second one is used twice
    let join = does(P.insert(does(P.insert(history.present, id)), id));
    const [, second, third] = P.mainLayer(join).items.map(item => item.id);
    for (const one of [second, third]) join = does(P.trim(join, one, 'out', 10));
    join = does(P.addEffect(does(P.addEffect(join, 'i3', 'sepia')), second, 'warm'));
    const output = await save(join, {}, 'patches', files);
    assertColours(output, { look: ['sepia', 80] }, 'join, first', { frame: 5 });
    assertColours(output, { look: ['warm', 60] }, 'join, second', { from: 'other', frame: 15 });
    assertColours(output, {}, 'join, third', { from: 'other', frame: 25 });

    const cropped = does(P.addEffect(does(P.setCrop(base(), 'i3', { crop: { x: 0, y: 0, width: 160, height: 120 }, turn: 90 })), 'i3', 'bw'));
    const small = decode(await save(cropped), 5);
    assert.equal(small.length, 120 * 160 * 3);
    for (let i = 0; i < small.length; i += 999 * 3) assert.ok(Math.abs(small[i] - small[i + 1]) <= 3 && Math.abs(small[i] - small[i + 2]) <= 3, 'grey');

    let layered = does(P.addLayer(history.present, id, 0));
    const top = P.placedLayers(layered)[0].item.id;
    layered = does(P.addEffect(does(P.setLook(layered, top, { x: 50, y: 50, w: 50 })), top, 'warm'));
    const over = await save(layered, {}, 'patches', files);
    assertColours(over, { look: ['warm', 60] }, 'on top', { from: 'other', at: { x: 160, y: 120, width: 160, height: 120 }, limit: 6 });
    assert.deepEqual([...decode(over, 5).subarray(0, 3)].map(v => Math.round(v / 8)), [...decode(file('patches.mp4'), 3).subarray(0, 3)].map(v => Math.round(v / 8)), 'the main video is not changed');

    const ai = { upscale: true, aiUpscale: true, upscaleMode: '2x', aiModel: 'animation', look: 'sharp' };
    const large = await save(does(P.addEffect(base(), 'i3', 'sepia')), ai);
    const colour = decode(large, 5).subarray(3 * (40 * 640 + 120), 3 * (40 * 640 + 120) + 3); // green in the original
    assert.ok(colour[0] > colour[1] + 5 && colour[1] > colour[2] + 5, `brown: ${[...colour]}`);
});

test('a queued export keeps the effects that it was started with, and a missing study stops it', async () => {
    const project = withStudy(does(P.addEffect(base(), 'i3', 'fix')));
    const first = start(project);
    project.layers[0].items[0].effects[0].strength = 0; // the user goes on
    const job = await server.waitFor((await first).id, ['done', 'error'], 60000);
    assertColours(job.outputPath, { fix: { ...FOUND, strength: 70 } }, 'queued');
    await assert.rejects(start(does(P.addEffect(base(), 'i3', 'fix'))), /still looking/);
    const unknown = does(P.addEffect(base(), 'i3', 'bw'));
    unknown.layers[0].items[0].effects[0].kind = 'glitter';
    await assert.rejects(start(unknown), /does not know the effect glitter/);
});

/** The last line of a study, and how many said how far it is. */
async function study(name, body) {
    const res = await fetch(`${server.base}/api/edit/${media[name].id}/study`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const lines = (await res.text()).trim().split('\n').map(line => JSON.parse(line));
    return { ...lines.at(-1), steps: lines.length - 1 };
}

test('Steady calms a shaky clip, also when it is cut and its parts change places', async () => {
    const { study: found, steps } = await study('shaky', { kind: 'steady', in: 5, out: 70 });
    assert.equal(E.problemOfStudy(found), null);
    assert.ok(steps > 0);
    let project = does(P.trim(does(P.trim(P.create({ ...media.shaky.facts }), 'i3', 'in', 5)), 'i3', 'out', 70));
    project = does(P.setEffect(does(P.addEffect(project, 'i3', 'steady')), 'i3', 'steady', { strength: 100 }));
    project = P.addStudy(project, 'm1', found);
    project = does(P.split(does(P.split(project, 'i3', 25)), 'i4', 40));
    project = does(P.remove(project, 'i4')); // 5 to 25 and 40 to 70
    const shakeOf = (name, filters = []) => {
        const { stdout } = spawnSync('ffmpeg', ['-v', 'error', '-i', name, '-vf', [...filters, 'crop=200:140', 'format=gray'].join(','), '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], { maxBuffer: 1e9 });
        const size = 200 * 140;
        let sum = 0;
        for (let i = size; i < stdout.length; i++) sum += Math.abs(stdout[i] - stdout[i - size]);
        return { frames: stdout.length / size, change: sum / (stdout.length - size) };
    };
    const shaky = shakeOf(file('shaky.mp4'), ["select='between(n,5,24)+between(n,40,69)'"]);
    const calm = shakeOf(await save(project, {}, 'shaky'));
    assert.deepEqual([shaky.frames, calm.frames], [50, 50]);
    assert.ok(calm.change < shaky.change * 0.35, `${calm.change} of ${shaky.change}`);
    const moved = shakeOf(await save(does(P.move(project, 'i5', 0)), {}, 'shaky'));
    assert.ok(moved.frames === 50 && moved.change < shaky.change * 0.35, `moved: ${moved.change}`);
});

test('a study can be stopped, and its programs end', async () => {
    const started = server.spawned.length;
    const stop = new AbortController();
    const res = await fetch(`${server.base}/api/edit/${media.shaky.id}/study`, { method: 'POST', signal: stop.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'fix', in: 0, out: 75 }) });
    assert.equal(res.status, 200);
    stop.abort();
    const own = () => server.spawned.slice(started);
    for (const end = Date.now() + 5000; Date.now() < end && own().some(({ exitCode, signalCode }) => exitCode === null && signalCode === null);) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(own().every(({ exitCode, signalCode }) => exitCode !== null || signalCode !== null));
    assert.ok(own().length < 48, `${own().length} programs`);
    const { study: still_ } = await study('patches', { kind: 'fix', in: 0, out: 25 });
    assert.equal(still_.found, 'little', 'one picture that never moves');
    const wrong = await fetch(`${server.base}/api/edit/${media.shaky.id}/study`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'fix', in: 10, out: 5 }) });
    assert.equal(wrong.status, 400);
});
