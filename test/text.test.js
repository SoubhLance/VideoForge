/** Text: its rules in the project, the fonts, and real exports with pictures like the page draws them. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { startServer, root, encodeLossless } = require('./helpers');
const { lettersOf, pack } = require('./font-letters');
const about = require('../about');
const projectFile = require('../project-file');
const layerExport = require('../layer-export');
const textExport = require('../text-export');
const Fonts = require('../public/fonts');
const P = require('../public/project');

const FONT_DIR = path.join(__dirname, '../public/fonts/text');
const media = (more = {}) => ({ path: 'C:\\a.mp4', name: 'a.mp4', frames: 250, numbering: 'n', fps: '25/1', width: 320, height: 240, hasSound: true, sampleRate: 44100, channels: 2, layout: 'stereo', ...more });

/** A project with a text of 5 seconds at frame 10. */
function titled(words = 'Hello', project = P.create(media())) {
    const id = `i${project.nextId}`;
    return { id, project: P.addText(project, words, 10).project };
}
const itemOf = (project, id) => P.find(project, id).item;

// ─── Rules ──────────────────────────────────────────────────────────
test('a new text is in front, in the middle and 5 seconds long', () => {
    const { id, project } = titled();
    const [one] = P.placedLayers(project);
    assert.deepEqual([one.start, one.length, one.item.x, one.item.y, project.layers[0].type], [10, 125, 50, 50, 'text']);
    assert.equal(P.validate(project), null);
    assert.equal(P.exportProblem(project), null);
    assert.ok(P.isLayered(project) && !P.isUnedited(project));
    // Both ends can be pulled, and each is on its exact frame
    const longer = P.trim(P.trim(project, id, 'in', one.sourceAt(3)).project, id, 'out', one.sourceAt(200)).project;
    assert.deepEqual(P.placedLayers(longer).map(({ start, length }) => [start, length]), [[3, 197]]);
    const parts = P.split(project, id, one.frameOf(50)).project;
    assert.deepEqual(P.placedLayers(parts).map(({ start, length, item }) => [start, length, item.text]), [[10, 40, 'Hello'], [50, 85, 'Hello']]);
});

test('texts keep exact frames with an odd frame rate', () => {
    const project = P.create(media({ fps: '30000/1001', frames: 3000 }));
    for (let at = 0; at < 2000; at += 37) {
        const [{ start, length }] = P.placedLayers(P.addText(project, 'a', at).project);
        assert.deepEqual([start, length], [at, 150]);
    }
});

test('a text goes beside the selected one if there is room', () => {
    const { id, project } = titled();
    assert.equal(P.addText(project, 'b', 135, id).project.layers.length, 2);
    assert.equal(P.addText(project, 'b', 134, id).project.layers.length, 3);
    assert.equal(P.addText(project, 'b', 135, null).project.layers.length, 3);
});

test('looks change the style, never the words, the size or the place', () => {
    const { id, project } = titled();
    const placed = P.setLook(project, id, { x: 20, y: 70, size: 30, angle: 9, opacity: 60 }).project;
    for (const { style } of Object.values(P.STYLES)) {
        const next = P.setStyle(placed, id, style).project;
        assert.equal(P.validate(next), null);
        for (const key of ['text', 'align', 'x', 'y', 'size', 'angle', 'opacity', 'start', 'inFrame', 'outFrame']) assert.equal(itemOf(next, id)[key], itemOf(placed, id)[key]);
    }
    assert.deepEqual(Object.values(P.STYLES).map(({ name }) => name), ['Golden', 'Clean', 'Subtitle', 'Ticket', 'Sticker', 'Diary']);
});

test('what is not seen is not exported', () => {
    const { id, project } = titled();
    const seen = (next) => P.shownTexts(next).length;
    assert.equal(seen(project), 1);
    assert.equal(seen(P.setStyle(project, id, { text: ' \n ' }).project), 0);
    assert.equal(P.isUnedited(P.setStyle(project, id, { text: '' }).project), true);
    assert.equal(seen(P.setStyle(project, id, { fill: { ...itemOf(project, id).fill, hidden: true } }).project), 0);
    assert.equal(seen(P.setLayer(project, project.layers[0].id, { hidden: true }).project), 0);
});

test('a text from outside is checked', () => {
    const { id, project } = titled();
    const { fill } = itemOf(project, id);
    const bad = [
        { text: 5 }, { text: 'a'.repeat(P.MAX_TEXT + 1) }, { font: 'arial' }, { font: '__proto__' }, { font: 'constructor' }, { align: 'top' }, { bold: 1 }, { fill: undefined }, { fill: 'red' },
        { fill: { ...fill, color: 'red' } }, { fill: { ...fill, color: 'url(x)' } }, { fill: { ...fill, opacity: 101 } }, { fill: { ...fill, opacity: NaN } }, { fill: { ...fill, more: 1 } }, { fill: { ...fill, to: '#12' } },
        { outline: { ...P.paint('outline'), width: 9999 } }, { shadow: { color: '#000000', hidden: false } }, { size: 0 }, { x: 1e9 }, { mediaId: 'm1' },
    ];
    for (const more of bad) {
        const changed = { ...project, layers: project.layers.map(layer => (layer.main ? layer : { ...layer, items: layer.items.map(item => ({ ...item, ...more })) })) };
        assert.ok(P.validate(changed), JSON.stringify(more));
        if (!['size', 'x'].includes(Object.keys(more)[0])) assert.ok(P.setStyle(project, id, more).problem, JSON.stringify(more));
    }
    // Words in the main video, or a text without its settings
    const main = P.mainLayer(project);
    assert.ok(P.validate({ ...project, layers: [{ ...main, items: [{ ...main.items[0], text: 'a' }] }] }));
});

test('a project file keeps texts, and refuses what it does not know', () => {
    const { project } = titled('<img src=x onerror=alert(1)>\nশুভ');
    const known = { ...project, media: project.media.map(one => ({ ...one, relative: '', size: 1, modified: 1 })) };
    const settings = { format: 'mp4', scale: 'off', model: 'recommended', look: 'sharp', encoder: 'gpu', resolution: 'source', quality: 'high', deinterlace: false, noise: false, sharpen: false };
    const data = (next) => JSON.parse(projectFile.toText({ project: next, settings, outputName: 'a' }));
    assert.deepEqual(projectFile.check(data(known), ['.mp4']).project.layers, project.layers);
    assert.equal(data(known).version, P.VERSION);
    const strange = structuredClone(known);
    strange.layers[0].items[0].style = 'color: red';
    assert.throws(() => projectFile.check(data(strange), ['.mp4']), /does not know: style/);
    const older = { ...data({ ...known, layers: [P.mainLayer(known)], version: 5 }), version: 5 };
    assert.equal(projectFile.check(older, ['.mp4']).project.version, P.VERSION);
});

// ─── Fonts ──────────────────────────────────────────────────────────
test('every font is there, with its licence, and has the letters of the table', async () => {
    const licences = await about.licenses('ffmpeg');
    const known = [];
    assert.equal(Object.keys(Fonts.FONTS).length, 17);
    for (const [key, { name, files, letters }] of Object.entries(Fonts.FONTS)) {
        const names = files.map(kind => `${key}${kind && `-${kind}`}.ttf`);
        known.push(...names, `${key}-OFL.txt`);
        const all = names.map(file => new Set(lettersOf(path.join(FONT_DIR, file))));
        const shared = [...all[0]].filter(code => all.every(set => set.has(code))).filter(code => key !== 'poppins' || code < 0x966 || code > 0x96f);
        assert.equal(pack(shared.sort((a, b) => a - b)), letters, name);
        assert.equal(Fonts.lettersOf(key).size, shared.length);
        assert.match(fs.readFileSync(path.join(FONT_DIR, `${key}-OFL.txt`), 'utf8'), /SIL OPEN FONT LICENSE Version 1\.1/i);
        assert.ok(licences.includes(`${name} (font)`), `${name} is not under Help`);
    }
    assert.deepEqual(fs.readdirSync(FONT_DIR).sort(), known.sort());
    const { files } = require('../package.json').build;
    assert.ok(files.includes('public/**/*') && files.includes('public/fonts/text/*-OFL.txt') && files.includes('text-export.js'));
});

// ─── Pictures ───────────────────────────────────────────────────────
const FRAME = { width: 320, height: 240 };
/** A picture of one colour, as the page would send it. */
function picture([r, g, b, a], { left = 100, top = 80, width = 60, height = 40 } = {}, frame = FRAME) {
    const pixels = Buffer.alloc(width * height * 4);
    for (let i = 0; i < pixels.length; i += 4) pixels.set([r, g, b, a], i);
    return { data: zlib.gzipSync(pixels), left, top, width, height, frameWidth: frame.width, frameHeight: frame.height };
}

test('two texts as one list look like one after the other', () => {
    const frame = { ...FRAME, matrix: 'bt601', range: 'tv' };
    const lists = [picture([255, 0, 0, 120], { left: 101, top: 81, width: 61, height: 41 }), picture([0, 200, 255, 200], { left: 130, top: 90 }), picture([255, 255, 255, 255], { left: 140, top: 100, width: 10, height: 10 })].map(one => textExport.listOf(one, frame));
    const [apart, together] = [0, 1].map(() => Buffer.from(Array.from({ length: 320 * 240 * 1.5 }, (_, i) => 16 + i * 7 % 220)));
    const before = Buffer.from(together);
    for (const list of lists) textExport.blend(apart, list);
    textExport.blend(together, lists.reduce(textExport.merge));
    assert.ok(apart.every((value, i) => Math.abs(value - together[i]) <= 1));
    assert.equal(together[105 * 320 + 145], 235); // white, without a trace of what is under it
    assert.equal(together[0], before[0]);
    assert.ok(!together.equals(before));
});

test('a wrong picture is refused', () => {
    const good = picture([1, 2, 3, 4]);
    const numbers = ({ data, ...rest }) => Object.fromEntries(Object.entries(rest).map(([key, value]) => [key, `${value}`]));
    assert.ok(textExport.readPicture(good.data, numbers(good)));
    for (const more of [{ width: '61' }, { width: '59' }, { left: '-1' }, { left: '300' }, { frameWidth: '99999' }, { width: '1e3' }, { height: '0' }, { top: ['1', '2'] }]) {
        assert.throws(() => textExport.readPicture(good.data, { ...numbers(good), ...more }), /not (valid|complete)/, JSON.stringify(more));
    }
    assert.throws(() => textExport.readPicture(Buffer.from('no gzip'), numbers(good)), /not complete/);
});

// ─── Real exports ───────────────────────────────────────────────────
let server, main, top;

async function open(size, color) {
    const file = path.join(root, `${color}-${size}.mp4`);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=${color}:s=${size}:r=25:d=2`, '-f', 'lavfi', '-i', 'sine=d=2', '-c:a', 'aac', '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv420p', file]);
    const { id } = server.app.importFile(file);
    await server.api(`/api/edit/${id}`, {});
    return { id, info: await server.waitFor2(id), file };
}

before(async () => {
    server = await startServer({});
    await server.ready();
    encodeLossless(true);
    server.waitFor2 = async (id) => {
        for (;;) {
            const info = await server.api(`/api/edit/${id}`);
            if (info.state === 'ready') return info;
            assert.ok(['waiting', 'running'].includes(info.state), info.error);
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    };
    [main, top] = [await open('320x240', 'gray'), await open('160x120', 'blue')];
});
after(() => { encodeLossless(false); return server.close(); });

async function send({ data, ...numbers }) {
    const res = await fetch(`${server.base}/api/texts?${new URLSearchParams(numbers)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data });
    const answer = await res.json();
    assert.ok(res.ok, answer.error);
    return answer.id;
}

/** pictures: { clip id: picture }. Returns the brightness at each of the points in every frame: [[...], ...]. */
async function exported(project, pictures, points, more = {}) {
    const body = { id: main.id, newJob: true, encoder: 'cpu', project, files: { m1: main.id, ...more.files }, ...more.body };
    const first = await server.api('/api/convert', body);
    assert.deepEqual(first.draw?.ids.sort(), Object.keys(pictures).sort());
    const texts = {};
    for (const [id, one] of Object.entries(pictures)) texts[id] = await send(one);
    const { id } = await server.api('/api/convert', { ...body, texts });
    const job = await server.waitFor(id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail);
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', path.join(server.exportDir, job.outputFileName), '-vf', 'extractplanes=y', '-f', 'rawvideo', '-'], { maxBuffer: 1e9 });
    const { width, height } = first.draw.frame;
    assert.equal(raw.length % (width * height), 0);
    return Array.from({ length: raw.length / (width * height) }, (_, i) => points.map(([x, y]) => raw[(i * height + y) * width + x]));
}

test('every text starts and ends on its frame, also when they lie on each other', async () => {
    let project = P.create({ ...main.info, name: 'a', path: main.file });
    const ids = [];
    for (const [from, to] of [[5, 30], [12, 20], [20, 41]]) {
        const id = `i${project.nextId}`;
        project = P.addText(project, 'a', from).project;
        const { sourceAt } = P.placedLayers(project).find(({ item }) => item.id === id);
        project = P.trim(project, id, 'out', sourceAt(to)).project;
        ids.push(id);
    }
    const [a, b, c] = ids;
    const [clip] = P.mainLayer(project).items;
    const cut = P.split(project, clip.id, 15).project;
    const moved = P.move(cut, P.mainLayer(cut).items[1].id, 0).project;
    const joined = P.pickOutput(project, { ratio: '1:1', picture: 'stretch' }).project;
    // Through one FFmpeg, through one for each clip, with another size of the frame, and without the help of the encoder
    for (const [name, one, pipes] of [['one clip', project], ['moved clips', moved], ['another ratio', joined], ['in pipes', project, true]]) {
        const before = layerExport.limits.titles;
        if (pipes) layerExport.limits.titles = 0;
        const { draw } = await server.api('/api/convert', { id: main.id, newJob: true, encoder: 'cpu', project: one, files: { m1: main.id } });
        const size = draw.frame;
        const right = size.width - 60;
        const found = await exported(one, {
            [a]: picture([255, 255, 255, 255], { left: 11, top: 11 }, size), [b]: picture([0, 0, 0, 255], { left: 40, top: 10 }, size), [c]: picture([255, 255, 255, 255], { left: right, top: 150 }, size),
        }, [[20, 20], [60, 20], [right + 20, 170], [10, 20], [11, 11], [70, 50], [71, 51]]);
        layerExport.limits.titles = before;
        const grey = found[0][3];
        assert.equal(found.length, 50, name);
        for (const [n, values] of found.entries()) {
            const isA = n >= 5 && n < 30;
            const isB = n >= 12 && n < 20;
            const white = isA ? 235 : grey;
            assert.deepEqual(values, [white, isB ? 16 : white, n >= 20 && n < 41 ? 235 : grey, grey, white, white, grey], `${name}, frame ${n}`);
        }
    }
});

test('a video between two texts stays between them, and one behind the main video is covered', async () => {
    const pair = P.addMedia(P.createHistory(P.create({ ...main.info, name: 'a', path: main.file })), { ...top.info, name: 'b', path: top.file });
    let project = pair.history.present;
    const under = `i${project.nextId}`;
    project = P.addText(project, 'under', 0).project;
    const video = `i${project.nextId}`;
    project = P.setLook(P.addLayer(project, pair.id, 0).project, video, { x: 25, y: 25, w: 50 }).project; // 80 to 240, 60 to 180
    project = P.trim(project, video, 'out', 25).project;
    const over = `i${project.nextId}`;
    project = P.addText(project, 'over', 0).project;
    const behind = `i${project.nextId}`;
    project = P.addText(project, 'behind', 0).project;
    project = P.moveLayer(project, project.layers[0].id, 9).project;
    const found = await exported(project, {
        [under]: picture([255, 255, 255, 255], { left: 60, top: 70, width: 60, height: 60 }), [over]: picture([255, 255, 255, 255], { left: 150, top: 100, width: 20, height: 20 }), [behind]: picture([0, 0, 0, 255]),
    }, [[70, 80], [100, 80], [160, 110], [110, 100], [300, 200]], { files: { [pair.id]: top.id } });
    const [grey, blue] = [found[0][4], found[0][1]];
    assert.ok(blue < 60);
    assert.deepEqual(found[10], [235, blue, 235, blue, grey]);
    assert.deepEqual(found[40], [235, 235, 235, 235, grey]); // the video has ended
});

test('nothing is exported until every text is drawn in the right size', async () => {
    const { id, project } = titled('a', P.create({ ...main.info, name: 'a', path: main.file }));
    const body = { id: main.id, newJob: true, encoder: 'cpu', project };
    assert.deepEqual((await server.api('/api/convert', body)).draw, { frame: FRAME, ids: [id] });
    const small = await send(picture([1, 1, 1, 1], { left: 0, top: 0 }, { width: 160, height: 120 }));
    for (const texts of [{}, { [id]: 'none' }, { [id]: small }, { [id]: 5 }]) assert.ok((await server.api('/api/convert', { ...body, texts })).draw);
    assert.deepEqual((await server.api('/api/convert', { ...body, resolution: '1280x720' })).draw.frame, { width: 1280, height: 720 });
    // Without texts, nothing is asked
    const plain = await server.api('/api/convert', { ...body, format: 'mp3', project });
    assert.equal((await server.waitFor(plain.id, ['done', 'error'])).status, 'done');
    const empty = await server.api('/api/convert', { ...body, project: P.setStyle(project, id, { text: '' }).project });
    assert.equal((await server.waitFor(empty.id, ['done', 'error'])).status, 'done');
});
