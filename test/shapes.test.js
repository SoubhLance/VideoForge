/** Shapes, drawings and blur boxes: their rules in the project, and what a blur box hides in real exports. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, root, encodeLossless } = require('./helpers');
const projectFile = require('../project-file');
const layerExport = require('../layer-export');
const { blurInto } = require('../blur');
const P = require('../public/project');

const media = (more = {}) => ({ path: 'C:\\a.mp4', name: 'a.mp4', frames: 250, numbering: 'n', fps: '25/1', width: 1920, height: 1080, hasSound: true, sampleRate: 44100, channels: 2, layout: 'stereo', ...more });
const itemOf = (project, id) => P.find(project, id).item;
function added(shape, looks = {}, place = 10, project = P.create(media())) {
    const id = `i${project.nextId}`;
    return { id, project: P.addShape(project, shape, looks, place).project };
}
const near = (a, b, more = 0.05) => assert.ok(Math.abs(a - b) <= more, `${a} is not ${b}`);

// ─── Rules ──────────────────────────────────────────────────────────
test('shapes have a layer with their name, and only the paints that a shape has', () => {
    for (const [shape, name] of Object.entries(P.SHAPES)) {
        const { id, project } = added(shape);
        assert.equal(P.validate(project), null);
        assert.equal(P.exportProblem(project), null);
        assert.deepEqual([project.layers[0].name, P.nameOf(itemOf(project, id), {}), P.placedLayers(project)[0].start, P.placedLayers(project)[0].length], [name, name, 10, 125]);
        assert.ok(P.isLayered(project));
        assert.deepEqual([P.shownDrawn(project).length, P.shownBlurs(project).length], shape === 'blur' ? [0, 1] : [1, 0]);
    }
    const { id, project } = added('box');
    assert.equal(itemOf(P.setStyle(project, id, { shape: 'circle' }).project, id).shape, 'circle');
    for (const wrong of [{ shape: 'star' }, { background: null }, { text: 'a' }, { outline: { color: 'red' } }, { strokes: [] }]) assert.ok(P.setStyle(project, id, wrong).problem, JSON.stringify(wrong));
    assert.equal(P.shownDrawn(P.setStyle(project, id, { outline: null }).project).length, 0); // nothing is seen of it
    const hidden = P.setLayer(added('blur').project, 'l5', { hidden: true }).project;
    assert.equal(P.shownBlurs(hidden).length, 0);
});

test('lines of the pen join one drawing, and what was drawn stays where it is', () => {
    const frame = { width: 1920, height: 1080 };
    const spots = (item) => item.strokes.map(points => Array.from({ length: points.length / 2 }, (_, i) => {
        const [x, y] = [(points[2 * i] / P.SPAN - 0.5) * item.w * 19.2, (points[2 * i + 1] / P.SPAN - 0.5) * item.h * 10.8];
        const [cos, sin] = [Math.cos(item.angle * Math.PI / 180), Math.sin(item.angle * Math.PI / 180)];
        return [item.x * 19.2 + x * cos - y * sin, item.y * 10.8 + x * sin + y * cos];
    }));
    const first = P.addStroke(P.create(media()), [10, 10, 20, 30], { place: 5 }).project;
    const { id } = first.layers[0].items[0];
    assert.deepEqual([first.layers[0].name, P.validate(first)], ['Drawing', null]);
    const turned = P.setLook(first, id, { angle: 30, w: 20 }).project;
    let project = turned;
    for (const points of [[50, 50, 80, 90], [5, 95], [40, 20, 41, 20, 60, 20]]) project = P.addStroke(project, points, { itemId: id }).project;
    const [old, now] = [spots(itemOf(turned, id)), spots(itemOf(project, id))];
    assert.deepEqual([project.layers.length, now.length, P.validate(project)], [2, 4, null]);
    for (const [i, point] of old[0].entries()) for (const axis of [0, 1]) near(point[axis], now[0][i][axis], 0.6);
    near(now[1][1][0], 0.8 * frame.width, 0.6);
    near(now[1][1][1], 0.9 * frame.height, 0.6);
    near(now[2][0][1], 0.95 * frame.height, 0.6);
    // A line that is quite straight still has a box
    assert.ok(itemOf(P.addStroke(P.create(media()), [10, 10, 20, 10]).project, 'i4').h >= 0.1);
    assert.ok(P.addStroke(project, [1], { itemId: id }).problem && P.addStroke(project, [NaN, 1], { itemId: id }).problem);
    assert.match(P.addStroke(project, Array(40002).fill(5), { itemId: id }).problem, /full/);
    assert.ok(P.setStyle(project, id, { outline: null }).problem);
});

test('project files keep shapes and drawings, and older files still open', () => {
    let { project } = added('blur');
    project = P.addShape(project, 'arrow', { angle: 20 }).project;
    project = P.addStroke(project, [10, 10, 20, 30]).project;
    const known = { ...project, media: project.media.map(one => ({ ...one, relative: '', size: 1, modified: 1 })) };
    const settings = { format: 'mp4', scale: 'off', model: 'recommended', look: 'sharp', encoder: 'gpu', resolution: 'source', quality: 'high', deinterlace: false, noise: false, sharpen: false };
    const data = (next) => JSON.parse(projectFile.toText({ project: next, settings, outputName: 'a' }));
    assert.deepEqual(projectFile.check(data(known), ['.mp4']).project.layers, project.layers);
    const change = (edit) => { const next = structuredClone(known); edit(next.layers); return () => projectFile.check(data(next), ['.mp4']); };
    assert.throws(change((layers) => { layers[0].items[0].strokes[0][0] = 20000; }), /not valid/);
    assert.throws(change((layers) => { layers[0].items[0].strokes[0].pop(); }), /not valid/);
    assert.throws(change((layers) => { layers[1].items[0].shape = 'constructor'; }), /not valid/);
    assert.throws(change((layers) => { layers[2].items[0].strokes = []; }), /does not know: strokes/);
    for (const version of [5, 6]) assert.equal(projectFile.check({ ...data({ ...known, layers: [P.mainLayer(known)], version }), version }, ['.mp4']).project.version, P.VERSION);
});

// ─── Where a blur box is ────────────────────────────────────────────
test('a blur box is rounded outwards, and has the same blocks at every size', () => {
    for (let i = 0; i < 300; i++) {
        const random = (from, to) => from + Math.abs(Math.sin(i * 7.3 + from * 3.1 + to)) * (to - from);
        const item = { x: random(-5, 105), y: random(-4, 104), w: random(0.5, 60), h: random(0.4, 70), angle: i % 3 ? 0 : random(-180, 179), strength: i % 101 };
        const large = P.placeBlur({ width: 1920, height: 1080 }, item);
        const small = P.placeBlur({ width: 480, height: 270 }, item);
        assert.equal(Boolean(large), Boolean(small));
        if (!large) continue;
        assert.deepEqual([large.columns, large.rows], [small.columns, small.rows]);
        for (const [{ left, top, width, height }, size] of [[large, 1920], [small, 480]]) {
            assert.ok([left, top, width, height].every(value => value % 2 === 0) && left >= 0 && top >= 0 && width > 0 && height > 0 && left + width <= size && top + height <= size * 9 / 16);
            if (item.angle) continue;
            const [x, y] = [size / 100, size * 9 / 1600];
            assert.ok(left <= Math.max(0, (item.x - item.w / 2) * x) + 1e-6 && left + width >= Math.min(size, (item.x + item.w / 2) * x) - 1e-6);
            assert.ok(top <= Math.max(0, (item.y - item.h / 2) * y) + 1e-6 && top + height >= Math.min(size * 9 / 16, (item.y + item.h / 2) * y) - 1e-6);
        }
    }
    assert.equal(P.placeBlur({ width: 1920, height: 1080 }, { x: -20, y: 50, w: 30, h: 30, angle: 0, strength: 75 }), null);
});

/** Where a point of the source is in the frame, in percent: worked out here again, only for a main clip that is cropped and turned. */
function spot(project, id, [u, v]) {
    const { item, media: file } = P.find(project, id);
    const crop = item.crop || { x: 0, y: 0, width: file.width, height: file.height };
    const point = P.turnRect({ x: u * file.width - crop.x, y: v * file.height - crop.y, width: 0, height: 0 }, crop, item.turn || 0);
    const size = item.turn % 180 ? [crop.height, crop.width] : [crop.width, crop.height];
    const frame = P.frameSize(project);
    const box = P.place(frame, P.seen(file, item), project.output.picture);
    return [(box.x + point.x / size[0] * box.width) / frame.width * 100, (box.y + point.y / size[1] * box.height) / frame.height * 100];
}
/** Does the box hide a part of the source, given by its corners? */
function hides(project, blur, clip, corners) {
    const { x, y, w, h, angle } = itemOf(project, blur);
    assert.equal(angle, 0);
    return corners.every((corner) => {
        const [a, b] = spot(project, clip, corner);
        return Math.abs(a - x) <= w / 2 + 0.06 && Math.abs(b - y) <= h / 2 + 0.06;
    });
}
const FACE = [[0.6, 0.2], [0.7, 0.2], [0.7, 0.4], [0.6, 0.4]];

test('a blur box moves along when its clip is cropped or turned, or the picture gets another shape', () => {
    const { id, project } = added('blur', { x: 65, y: 30, w: 10, h: 20 });
    assert.ok(hides(project, id, 'i3', FACE));
    const steps = [
        one => P.setCrop(one, 'i3', { crop: { x: 960, y: 0, width: 640, height: 540 } }),
        one => P.setCrop(one, 'i3', { crop: { x: 960, y: 0, width: 640, height: 540 }, turn: 90 }),
        one => P.setCrop(one, 'i3', { turn: 270 }), one => P.setCrop(one, 'i3', { turn: 180 }),
        one => P.pickOutput(one, { ratio: '9:16' }), one => P.pickOutput(one, { ratio: '9:16', picture: 'fill' }), one => P.pickOutput(one, { ratio: '1:1', picture: 'stretch' }),
    ];
    for (const [i, step] of steps.entries()) {
        const { project: next, check } = step(project);
        assert.ok(hides(next, id, 'i3', FACE), `step ${i}`);
        assert.ok(!check);
        assert.ok(itemOf(next, id).w * itemOf(next, id).h > 1, `step ${i}`);
    }
    // One after the other, also in a locked layer, and back again
    let now = P.setLayer(project, project.layers[0].id, { locked: true }).project;
    for (const step of steps) {
        now = step(now).project;
        assert.ok(hides(now, id, 'i3', FACE));
    }
    now = P.setCrop(P.pickOutput(now, { ratio: 'original', picture: 'fit' }).project, 'i3', {}).project;
    const { x, y, w, h } = itemOf(now, id);
    [[x, 65], [y, 30], [w, 10], [h, 20]].forEach(([a, b]) => near(a, b, 0.6));
});

test('a blur box on several clips becomes large enough, and the user is asked to check it', () => {
    const { id, project } = added('blur', { x: 65, y: 30, w: 10, h: 20 }, 60);
    const cut = P.split(project, 'i3', 100).project;
    const second = P.mainLayer(cut).items[1].id;
    const { project: next, check } = P.setCrop(cut, second, { crop: { x: 960, y: 0, width: 960, height: 540 } });
    assert.equal(check, true);
    for (const clip of ['i3', second]) assert.ok(hides(next, id, clip, FACE), clip);
    // A clip that it does not lie on changes nothing
    const early = P.split(project, 'i3', 30).project;
    const same = P.setCrop(early, 'i3', { crop: { x: 960, y: 0, width: 960, height: 540 } });
    assert.ok(!same.check);
});

test('a blur box on a video on top follows that video', () => {
    const history = P.addMedia(P.createHistory(P.create(media())), media({ name: 'b', width: 1280, height: 720 }));
    let project = P.addLayer(history.history.present, history.id, 0).project;
    const top = project.layers[0].items[0].id;
    project = P.setLook(project, top, { x: 50, y: 10, w: 40 }).project;
    const blur = `i${project.nextId}`;
    project = P.addShape(project, 'blur', { x: 60, y: 20, w: 8, h: 10 }).project;
    const moved = P.setLook(project, top, { x: 20, y: 40 });
    near(itemOf(moved.project, blur).x, 30);
    near(itemOf(moved.project, blur).y, 50);
    const larger = itemOf(P.setLook(project, top, { w: 80 }).project, blur);
    near(larger.w, 16);
    const turned = itemOf(P.setLook(project, top, { angle: 30 }).project, blur);
    assert.deepEqual([turned.angle, Math.round(turned.w), Math.round(turned.h)], [30, 8, 10]);
    // What is seen of a clip on top stays where it is when it is cropped, and so does the box
    const cropped = itemOf(P.setCrop(project, top, { crop: { x: 0, y: 0, width: 640, height: 720 } }).project, blur);
    near(cropped.x, 60);
    near(cropped.w, 8);
    // The main video is under it too, but it is not what the box lies on
    assert.deepEqual(itemOf(P.setCrop(project, 'i3', { turn: 180 }).project, blur), itemOf(project, blur));
});

// ─── Real exports ───────────────────────────────────────────────────
const SIZE = { width: 320, height: 240 };
let server, main;
before(async () => {
    server = await startServer({});
    await server.ready();
    encodeLossless(true);
    const file = path.join(root, 'stripes.mp4'); // black and white lines, so everything sharp is seen at once
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', "nullsrc=s=320x240:r=30000/1001:d=2,format=yuv420p,geq=lum='if(mod(X+Y+N,4)-1.5,if(gt(mod(X+Y+N,4),1.5),220,30),30)':cb='if(mod(floor(X/2),2),60,190)':cr='if(mod(floor(Y/2),2),60,190)'", '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', file]);
    const { id } = server.app.importFile(file);
    await server.api(`/api/edit/${id}`, {});
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') { main = { id, info, file }; break; }
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
});
after(() => { encodeLossless(false); return server.close(); });

const read = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-'], { maxBuffer: 1e9 });
async function exported(project) {
    const { id } = await server.api('/api/convert', { id: main.id, newJob: true, encoder: 'cpu', project, files: { m1: main.id } });
    const job = await server.waitFor(id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail);
    return read(path.join(server.exportDir, job.outputFileName));
}
/** The largest step from one pixel to the next inside a box, in all planes of a frame. */
function sharpness(data, n, { width, height }, box) {
    const [size, bytes] = [width * height, width * height * 1.5];
    let most = 0;
    for (const [at, line, part] of [[0, width, 1], [size, width / 2, 2], [size * 5 / 4, width / 2, 2]]) {
        for (let y = box.top / part; y < (box.top + box.height) / part; y++) {
            for (let x = box.left / part; x + 1 < (box.left + box.width) / part; x++) {
                if (box.covers && !(box.covers(x * part, y * part) && box.covers((x + 1) * part, y * part))) continue;
                most = Math.max(most, Math.abs(data[n * bytes + at + y * line + x] - data[n * bytes + at + y * line + x + 1]));
            }
        }
    }
    return most;
}

test('nothing sharp is ever seen in a blur box, from its first to its last frame', async () => {
    const make = (looks) => {
        let project = P.create({ ...main.info, name: 'a', path: main.file });
        const id = `i${project.nextId}`;
        project = P.addShape(project, 'blur', looks, 7).project;
        const { sourceAt } = P.placedLayers(project)[0];
        return { id, project: P.trim(project, id, 'out', sourceAt(31)).project };
    };
    const plain = read(main.file);
    for (const [name, looks] of [['box', { x: 41.3, y: 52.7, w: 33.1, h: 41.9 }], ['turned', { x: 60, y: 45, w: 30, h: 40, angle: 25 }], ['at the edge', { x: 98, y: 3, w: 30, h: 30 }], ['whole frame', { x: 50, y: 50, w: 100, h: 100 }]]) {
        const { id, project } = make(looks);
        const cut = P.split(project, 'i3', 15).project;
        const moved = P.move(cut, P.mainLayer(cut).items[1].id, 0).project;
        const results = [];
        for (const [way, one, pipes] of [['filters', project], ['moved clips', moved], ['in pipes', project, true]]) {
            const before = layerExport.limits.titles;
            if (pipes) layerExport.limits.titles = 0;
            const data = await exported(one);
            layerExport.limits.titles = before;
            const { w, h, ...rest } = itemOf(one, id);
            // covers() is two pixels larger than the box on every side, so this is the box itself
            const box = rest.angle ? { ...P.placeBlur(SIZE, { ...rest, w, h }), covers: P.placeBlur(SIZE, { ...rest, w: w - 1.25, h: h - 4 / 2.4 }).covers } : P.placeBlur(SIZE, { ...rest, w, h });
            assert.equal(data.length, plain.length);
            for (let n = 0; n < data.length / 115200; n++) {
                const most = sharpness(data, n, SIZE, box);
                if (n >= 7 && n < 31) assert.ok(most < 24, `${name}, ${way}: frame ${n} has steps of ${most}`);
                else assert.ok(most > 100, `${name}, ${way}: frame ${n} is blurred`);
            }
            results.push(data);
        }
        const [filters, , pipes] = results;
        let worst = 0;
        // The colours at the rim of a turned box are mixed by FFmpeg, and they are outside of the box itself
        for (let i = 0; i < pipes.length; i++) if (!looks.angle || i % 115200 < 76800) worst = Math.max(worst, Math.abs(pipes[i] - filters[i]));
        assert.ok(worst <= 6, `${name}: the two ways differ by ${worst}`);
        // Outside of the box, and at all other times, nothing changes
        const box = P.placeBlur(SIZE, itemOf(project, id));
        for (const data of [filters, pipes]) {
            assert.ok(data.subarray(0, 7 * 115200).equals(plain.subarray(0, 7 * 115200)) && data.subarray(31 * 115200).equals(plain.subarray(31 * 115200)), name);
            for (let y = 0; y < 240; y++) for (let x = 0; x < 320; x++) {
                const isInside = x >= box.left && x < box.left + box.width && y >= box.top && y < box.top + box.height && (!box.covers || box.covers(x, y));
                const i = 20 * 115200 + y * 320 + x;
                if (!isInside && data[i] !== plain[i]) assert.fail(`${name}: ${x}, ${y} was changed`);
            }
        }
    }
});

test('a blur box hides what is below it, and nothing above it', () => {
    const data = Buffer.from(Array.from({ length: 115200 }, (_, i) => (i % 2 ? 200 : 40)));
    blurInto(data, SIZE, P.placeBlur(SIZE, { x: 50, y: 50, w: 50, h: 50, angle: 0, strength: 100 }));
    assert.equal(data[120 * 320 + 160], 120);
    assert.deepEqual([data[0], data[1]], [40, 200]);
});
