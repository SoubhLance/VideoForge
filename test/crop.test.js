/**
 * Cropped and turned clips. Each clip has black borders around four colours: red is up and left, green up
 * and right, blue down and left, yellow down and right. So a wrong crop shows black, and a wrong turn other corners.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, probe, root } = require('./helpers');
const { contentOf, commonBorders } = require('../crop');
const P = require('../public/project');

const file = (name) => path.join(root, name);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const COLOURS = { red: 'red', green: 'lime', blue: 'blue', yellow: 'yellow' };
let server;
const media = {}; // name → { id, facts, crop: without the borders }

/** w, h: of the file as people see it. [left, top, right, bottom]: borders. The first second is almost dark. */
function makeClip(name, [w, h], [left, top, right, bottom], { input = [], filters = [], output }) {
    const [cw, ch] = [w - left - right, h - top - bottom];
    const box = (x, y, colour) => `drawbox=x=${left + x * cw / 2}:y=${top + y * ch / 2}:w=${cw / 2}:h=${ch / 2}:c=${COLOURS[colour]}:t=fill:enable='gte(t,1)'`;
    const spot = `drawbox=x=${w / 2}:y=${h / 2}:w=40:h=40:c=white:t=fill:enable='lt(t,1)'`;
    ffmpeg('-f', 'lavfi', '-i', `color=black:s=${w}x${h}:r=25:d=4`, '-f', 'lavfi', '-i', 'sine=d=4:r=44100', '-vf',
        ['format=yuv444p', spot, box(0, 0, 'red'), box(1, 0, 'green'), box(0, 1, 'blue'), box(1, 1, 'yellow'), ...filters, 'format=yuv420p'].join(','), ...output, file(name));
    if (input.length) {
        fs.renameSync(file(name), file(`lying-${name}`));
        ffmpeg(...input, '-i', file(`lying-${name}`), '-c', 'copy', file(name));
    }
    media[name.split('.')[0]] = { crop: { x: left, y: top, width: cw, height: ch } };
}

async function open(name, ending) {
    const { id } = server.app.importFile(file(`${name}.${ending}`));
    await server.api(`/api/edit/${id}`, {});
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') return Object.assign(media[name], { id, facts: { ...info, name, path: file(name) } });
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '8', '-c:a', 'aac'];
before(async () => {
    server = await startServer({ ai: true });
    await server.ready();
    makeClip('wide.mp4', [640, 360], [80, 40, 48, 24], { output: X264 });
    makeClip('disc.mpg', [352, 288], [16, 32, 24, 40], { output: ['-target', 'pal-vcd'] });
    makeClip('phone.mp4', [360, 640], [24, 64, 40, 80], { filters: ['transpose=clock'], input: ['-display_rotation', '90'], output: X264 });
    await Promise.all([open('wide', 'mp4'), open('disc', 'mpg'), open('phone', 'mp4')]);
});
after(async () => {
    const left = fs.readdirSync(path.join(server.workDir, 'temp'));
    await server.close();
    assert.deepEqual(left, []);
});

const does = ({ project, problem }) => { assert.equal(problem, null); return project; };
/** clips: [name, turn, isCropped], one after the other. Dark parts are trimmed away. */
function edit(clips, output = {}) {
    let history = P.createHistory(P.create({ ...media[clips[0][0]].facts }));
    const ids = { [clips[0][0]]: 'm1' };
    for (const [name] of clips) if (!ids[name]) ({ history, id: ids[name] } = P.addMedia(history, { ...media[name].facts }));
    let project = history.present;
    for (const [name] of clips.slice(1)) project = does(P.insert(project, ids[name]));
    P.mainLayer(project).items.map(({ id }) => id).forEach((id, i) => {
        const [name, turn = 0, isCropped = true] = clips[i];
        project = does(P.trim(project, id, 'in', 30));
        project = does(P.trim(project, id, 'out', 50));
        if (isCropped || turn) project = does(P.setCrop(project, id, { crop: isCropped ? media[name].crop : null, turn }));
    });
    project = P.pickOutput(project, output).project;
    assert.equal(P.validate(project), null);
    return { project, files: Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, media[name].id])) };
}

async function save({ project, files }, options = {}) {
    const started = await server.convert(files.m1, { newJob: true, encoder: 'cpu', format: 'mkv', quality: 'high', ...options, project, files });
    const job = await server.waitFor(started.id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail || job.error);
    return job.outputPath;
}

/** Colour names of a grid of 8 x 8 parts of one frame. */
function gridOf(source, frame = 0, crop = null) {
    const input = Buffer.isBuffer(source) ? ['-f', 'image2pipe', '-i', 'pipe:0'] : ['-noautorotate', '-i', source];
    const { stdout } = spawnSync('ffmpeg', ['-v', 'error', ...input, '-vf', `select='eq(n,${frame})',${crop ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},` : ''}scale=8:8:flags=area,format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', '-'], { input: Buffer.isBuffer(source) ? source : undefined });
    assert.equal(stdout.length, 192);
    const names = { 'true,false,false': 'red', 'false,true,false': 'green', 'false,false,true': 'blue', 'true,true,false': 'yellow', 'false,false,false': 'black' };
    return Array.from({ length: 64 }, (_, i) => names[[...stdout.subarray(i * 3, i * 3 + 3)].map(value => value > 170)] || 'mixed');
}
const TURNED = { 0: ['red', 'green', 'blue', 'yellow'], 90: ['blue', 'red', 'yellow', 'green'], 180: ['yellow', 'blue', 'green', 'red'], 270: ['green', 'yellow', 'red', 'blue'] };
/** Nothing black is left, and every colour has its quarter. */
function assertClean(source, turn, what, frame, crop) {
    const quarters = TURNED[turn];
    assert.deepEqual(gridOf(source, frame, crop), Array.from({ length: 64 }, (_, i) => quarters[2 * (i >= 32) + (i % 8 >= 4)]), what);
}
const sizeOf = (output) => { const { width, height, sample_aspect_ratio: sar } = probe(output).streams.find(({ codec_type: type }) => type === 'video'); assert.ok(['1:1', '0:1', undefined].includes(sar)); return { width, height }; };

test('a cropped clip is exported without its borders, turned, from every kind of file', async () => {
    await Promise.all(Object.keys(media).map(async (name) => {
        for (const turn of [0, 90, 180, 270]) {
            const one = edit([[name, turn]]);
            const output = await save(one);
            const seen = P.seen(media[name].facts, { crop: media[name].crop, turn });
            assert.deepEqual(sizeOf(output), { width: seen.displayWidth, height: seen.displayHeight });
            assertClean(output, turn, `${name} ${turn}`, 10);
            assert.equal(probe(output).streams.length, 2);
        }
    }));
    // Turned only: the borders are still there
    assert.ok(gridOf(await save(edit([['wide', 90, false]]))).includes('black'));
});

test('every ratio and picture, and clips of one file or of several, each with its own crop', async () => {
    for (const [ratio, picture] of [['1:1', 'fit'], ['9:16', 'fill'], ['2.35:1', 'stretch'], ['16:9', 'fit']]) {
        const one = edit([['disc', 90]], { ratio, picture });
        const output = await save(one);
        const size = P.frameSize(one.project);
        assert.deepEqual(sizeOf(output), size);
        const at = P.place(size, P.shapes(one.project)[0], picture);
        if (picture === 'fill') assert.ok(!gridOf(output, 10).includes('black'), ratio);
        else assertClean(output, 90, `${ratio} ${picture}`, 10, at);
    }
    const joined = edit([['wide', 0], ['phone', 90], ['wide', 180], ['disc', 270]]);
    const output = await save(joined);
    const size = P.frameSize(joined.project);
    assert.deepEqual([size, sizeOf(output)], [{ width: 512, height: 296 }, { width: 512, height: 296 }]);
    for (const [i, part] of P.placedParts(joined.project).entries()) {
        const source = joined.project.media.find(({ id }) => id === part.mediaId);
        assertClean(output, part.turn || 0, `part ${i}`, part.start + 10, P.place(size, P.seen(source, part)));
    }
});

test('the AI gets the crop with some room, and the room is cut off', async () => {
    const { x, y, width, height } = P.roomyCrop(media.disc.facts, media.disc.crop);
    assert.deepEqual([x, y, width, height], [0, 16, 344, 248]);
    for (const turn of [0, 90]) {
        const before = server.spawned.length;
        const one = edit([['disc', turn]]);
        const output = await save(one, { upscale: true, aiUpscale: true, upscaleMode: '2x', aiModel: 'animation', look: 'sharp' });
        const { displayWidth, displayHeight } = P.shapes(one.project)[0];
        assert.deepEqual(sizeOf(output), { width: displayWidth * 2, height: displayHeight * 2 });
        assertClean(output, turn, `AI ${turn}`, 10);
        const texts = server.spawned.slice(before).flatMap(({ spawnargs }) => spawnargs);
        assert.ok(texts.some(text => text.includes('crop=iw*312/344:ih*216/248:iw*16/344:ih*16/248')), 'the room is cut off after the AI');
    }
    assert.ok(P.shareOf(media.disc.facts, { crop: media.disc.crop }) < 0.9);
});

test('a layer is cropped and turned like the preview says, also when the AI enlarges it', async () => {
    const make = (looks, options) => {
        let { history } = P.addMedia(P.createHistory(P.create({ ...media.wide.facts })), { ...media.phone.facts });
        let project = does(P.trim(history.present, 'i3', 'in', 30));
        const id = `i${project.nextId}`;
        project = does(P.addLayer(project, history.present.media[1].id, 0));
        project = does(P.trim(project, id, 'in', 30));
        project = does(P.moveTo(project, id, 0));
        project = does(P.setCrop(project, id, { crop: media.phone.crop, turn: 90 }));
        project = does(P.setLook(project, id, looks));
        return save({ project, files: { m1: media.wide.id, [history.present.media[1].id]: media.phone.id } }, options).then(output => ({ output, project }));
    };
    for (const [w, options] of [[40, {}], [90, { upscale: true, aiUpscale: true, upscaleMode: '2x', aiModel: 'animation', look: 'balanced' }]]) {
        const { output, project } = await make({ x: 5, y: 5, w }, options);
        const [{ media: source, item }] = P.placedLayers(project);
        assertClean(output, 90, `layer ${w}`, 10, P.placeLayer(sizeOf(output), source, item));
    }
});

test('black borders are found, and one dark scene does not matter', async () => {
    for (const name of Object.keys(media)) {
        const { crop } = await server.api(`/api/edit/${media[name].id}/borders`, { in: 0, out: 100 });
        const { crop: real } = media[name];
        for (const [got, wanted] of [[crop.x, real.x], [crop.y, real.y], [real.x + real.width, crop.x + crop.width], [real.y + real.height, crop.y + crop.height]]) {
            assert.ok(got - wanted >= 0 && got - wanted <= 6, `${name}: ${JSON.stringify([crop, real])}`);
        }
    }
    // Only the dark second, with one bright spot, and a picture without any border
    const dark = (await server.api(`/api/edit/${media.wide.id}/borders`, { in: 0, out: 25 })).crop;
    assert.equal(dark, null);
    const [width, height] = [100, 60];
    const picture = (left, top) => { const data = Buffer.alloc(width * height, 16); for (let y = top; y < height - top; y++) data.fill(150, y * width + left, (y + 1) * width - left); return contentOf(data, width, height); };
    assert.equal(commonBorders([picture(0, 0), picture(0, 0), picture(20, 10)], width, height), null);
    assert.equal(commonBorders([null, null], width, height), null);
    assert.equal(commonBorders([picture(3, 0), ...Array.from({ length: 11 }, (_, i) => picture(10 + 3 * i % 30, 0))], width, height), null); // only dark scenes
    assert.deepEqual(commonBorders([null, picture(10, 0), picture(10, 0), picture(30, 20)], width, height), { left: 10, top: 0, right: 10, bottom: 0 });
    for (const bad of [{ in: 5, out: 5 }, { in: -1, out: 5 }, { in: 0, out: 1e6 }, {}]) await assert.rejects(server.api(`/api/edit/${media.wide.id}/borders`, bad), /Invalid part/);
});

test('small pictures and the picture before and after upscaling show the same crop', async () => {
    const get = async (url) => { const res = await fetch(server.base + url); assert.equal(res.status, 200); return Buffer.from(await res.arrayBuffer()); };
    for (const name of Object.keys(media)) {
        const { id, crop } = media[name];
        assertClean(await get(`/api/edit/${id}/picture/40?crop=${[crop.x, crop.y, crop.width, crop.height]}&turn=90`), 90, name);
        assert.ok(gridOf(await get(`/api/edit/${id}/picture/40`)).includes('black'));
        const seen = P.seen(media[name].facts, { crop, turn: 270 });
        const res = await fetch(`${server.base}/api/compare`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id, at: 1.62, upscaleMode: '2x', aiModel: 'animation', look: 'balanced', joinSize: `${seen.displayWidth * 2}x${seen.displayHeight * 2}`, picture: 'fit', crop, turn: 270 }),
        });
        const last = JSON.parse((await res.text()).trim().split('\n').at(-1));
        assert.equal(last.error, undefined);
        for (const side of ['before', 'after']) assertClean(await get(`/api/compare/${id}/${side}?key=${encodeURIComponent(last.key)}`), 270, `${name} ${side}`);
    }
    assert.equal((await fetch(`${server.base}/api/edit/${media.wide.id}/picture/40?crop=1,x`)).status, 400);
});
