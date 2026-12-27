/** Photos and other pictures: what gets in, the copy that is made, and exports with real FFmpeg. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, probe, root } = require('./helpers'); // before the files of the app
const P = require('../public/project');
const projectFile = require('../project-file');
const images = require('../image-copy');

const at = name => path.join(root, name);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...args], { maxBuffer: 2 ** 30 });
const draw = (name, graph, ...more) => ffmpeg('-f', 'lavfi', '-i', graph, '-frames:v', '1', ...more, at(name));
/** Red at the top left, green at the top right, blue at the bottom left, white at the bottom right. */
const corners = (w, h) => `color=red:s=${w}x${h},format=rgb24,drawbox=x=${w / 2}:w=${w / 2}:h=${h / 2}:c=lime:t=fill,drawbox=y=${h / 2}:w=${w / 2}:h=${h / 2}:c=blue:t=fill,drawbox=x=${w / 2}:y=${h / 2}:w=${w / 2}:h=${h / 2}:c=white:t=fill`;

/** The note of a camera about how it was held. */
function facts(orientation, isLittle) {
    const data = Buffer.alloc(26);
    const [short, long] = isLittle ? ['writeUInt16LE', 'writeUInt32LE'] : ['writeUInt16BE', 'writeUInt32BE'];
    data.write(isLittle ? 'II' : 'MM', 'latin1');
    data[short](42, 2); data[long](8, 4); data[short](1, 8); data[short](0x112, 10); data[short](3, 12); data[long](1, 14); data[short](orientation, 18);
    return data;
}
function heldLike(orientation, from, to) {
    const data = fs.readFileSync(at(from));
    const block = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), facts(orientation, orientation % 2)]);
    const head = Buffer.from([0xff, 0xe1, 0, 0]);
    head.writeUInt16BE(block.length + 2, 2);
    fs.writeFileSync(at(to), Buffer.concat([data.subarray(0, 2), head, block, data.subarray(2)]));
}

let server;
const files = {};
async function open(name) {
    const { id } = server.app.importFile(at(name));
    await server.api(`/api/edit/${id}`, {});
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') return (files[name] = { id, info });
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}
const pixels = (file, format = 'rgb24') => spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', format, '-'], { maxBuffer: 2 ** 30 }).stdout;

before(async () => {
    server = await startServer({ ai: true });
    await server.ready();
    draw('corners.jpg', corners(320, 240), '-q:v', '1');
    for (let i = 1; i <= 8; i++) heldLike(i, 'corners.jpg', `held${i}.jpg`);
    draw('corners.webp', corners(320, 240), '-lossless', '1');
    draw('corners.bmp', corners(320, 240));
    draw('odd.png', 'color=gray:s=301x201');
    draw('logo.png', "color=white:s=200x200,format=rgba,geq=r=255:g=0:b=0:a='if(lt(X,100),255,if(lt(X,150),128,0))'");
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=25:d=2', '-f', 'lavfi', '-i', 'sine=d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', at('video.mp4'));
    for (const name of ['corners.jpg', 'logo.png', 'video.mp4']) await open(name);
});
after(async () => {
    const left = fs.readdirSync(path.join(server.workDir, 'temp'));
    await server.close();
    assert.deepEqual(left, []);
});

/** A project of these files, one after the other in the main video. */
function made(names, layers = []) {
    const about = name => ({ kind: name === 'video.mp4' ? 'video' : 'image', ...files[name].info, name, path: at(name) });
    let history = P.createHistory(P.create(about(names[0])));
    const ids = { [names[0]]: 'm1' };
    for (const name of [...names.slice(1), ...layers]) if (!ids[name]) ({ history, id: ids[name] } = P.addMedia(history, about(name)));
    let project = history.present;
    for (const name of names.slice(1)) project = P.insert(project, ids[name]).project;
    for (const name of layers) project = P.addLayer(project, ids[name], 0).project;
    return { project, files: Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, files[name].id])) };
}
async function exported({ project, files: ids }, options = {}) {
    assert.equal(P.validate(project), null);
    const { id } = await server.convert(ids.m1, { newJob: true, encoder: 'cpu', quality: 'high', ...options, project, files: ids });
    const job = await server.waitFor(id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail || job.error);
    const video = probe(job.outputPath).streams.find(({ codec_type: type }) => type === 'video');
    const data = pixels(job.outputPath);
    const { width, height } = video;
    const colour = (frame, x, y) => [...data.subarray((frame * width * height + y * width + x) * 3, (frame * width * height + y * width + x) * 3 + 3)];
    return { job, width, height, fps: video.r_frame_rate, count: data.length / width / height / 3, colour };
}
const near = (real, wanted, by = 14) => assert.ok(real.every((value, i) => Math.abs(value - wanted[i]) <= by), `${real} is not ${wanted}`);
const [RED, GREEN, BLUE, WHITE, BLACK] = [[254, 0, 0], [0, 255, 1], [0, 0, 254], [255, 255, 255], [0, 0, 0]];

test('photos are turned upright in all 8 ways, and nothing else is kept from the file', async () => {
    const wanted = { 1: [RED, GREEN, BLUE, WHITE], 2: [GREEN, RED, WHITE, BLUE], 3: [WHITE, BLUE, GREEN, RED], 4: [BLUE, WHITE, RED, GREEN], 5: [RED, BLUE, GREEN, WHITE], 6: [BLUE, RED, WHITE, GREEN], 7: [WHITE, GREEN, BLUE, RED], 8: [GREEN, WHITE, RED, BLUE] };
    const dir = path.join(root, 'copies');
    fs.mkdirSync(dir);
    const prepare = name => images.prepare({ inputPath: at(name) }, { ffmpegPath: 'ffmpeg', dir });
    await Promise.all(Object.entries(wanted).map(async ([way, colours]) => {
        const original = fs.readFileSync(at(`held${way}.jpg`));
        const map = await prepare(`held${way}.jpg`);
        const [width, height] = way > 4 ? [240, 320] : [320, 240];
        assert.deepEqual([map.source.width, map.source.height, map.source.isImage, map.small], [width, height, true, null]);
        const file = images.copyPath(dir, map);
        const data = pixels(file);
        [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].forEach(([x, y], i) => near([...data.subarray((height * y * width + width * x) * 3).subarray(0, 3)], colours[i], 6));
        assert.ok(!/Exif|eXIf|iCCP|tEXt/.test(fs.readFileSync(file).toString('latin1')));
        assert.deepEqual(fs.readFileSync(at(`held${way}.jpg`)), original);
    }));
    for (const [name, size] of [['corners.webp', [320, 240]], ['corners.bmp', [320, 240]], ['odd.png', [302, 202]]]) {
        const { source } = await prepare(name);
        assert.deepEqual([source.width, source.height], size);
    }
    assert.equal(images.describe(at('corners.webp')).type, 'webp');
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.includes('.part')), []);
});

test('a very large photo gets a smaller copy, and one that is too large is refused before it is opened', async () => {
    draw('large.jpg', 'color=gray:s=9000x4000', '-q:v', '8');
    const map = await images.prepare({ inputPath: at('large.jpg') }, { ffmpegPath: 'ffmpeg', dir: path.join(root, 'copies') });
    const { width, height } = map.source;
    assert.ok(width <= 8192 && width * height < 25e6 && Math.abs(width / height - 9 / 4) < 0.01, `${width} x ${height}`);
    assert.deepEqual([map.small.width, map.small.height], [1920, 854]);
    // Only the first bytes claim this size. Whoever believes them needs 11 GB.
    const bomb = fs.readFileSync(at('odd.png'));
    bomb.writeUInt32BE(60000, 16);
    bomb.writeUInt32BE(60000, 20);
    fs.writeFileSync(at('bomb.png'), bomb);
    const started = server.spawned.length;
    await assert.rejects(images.prepare({ inputPath: at('bomb.png') }, { ffmpegPath: 'ffmpeg', dir: path.join(root, 'copies') }), /too large: 60000 × 60000/);
    assert.equal(server.spawned.length, started);
});

test('broken files and other kinds of pictures get a clear message', async () => {
    const jpg = fs.readFileSync(at('corners.jpg'));
    fs.writeFileSync(at('half.jpg'), jpg.subarray(0, jpg.length / 2));
    fs.writeFileSync(at('empty.png'), '');
    fs.writeFileSync(at('text.jpg'), 'hello');
    fs.writeFileSync(at('drawing.png'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(at('iphone.jpg'), Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\0\0\0\0mif1heic', 'latin1')]));
    // A list of other files is no picture, whatever its name says
    fs.writeFileSync(at('list.png'), `ffconcat version 1.0\nfile '${at('corners.jpg').replace(/\\/g, '/')}'\n`);
    for (const [name, message] of [['half.jpg', /damaged/], ['empty.png', /not a picture/], ['text.jpg', /not a picture/], ['drawing.png', /SVG.*PNG first/], ['iphone.jpg', /HEIC.*JPG first/], ['list.png', /not a picture/]]) {
        const { id } = server.app.importFile(at(name));
        await assert.rejects(server.api(`/api/probe/${id}`), message, name);
        assert.equal(server.app.jobs.get(id).edit.map ?? null, null);
    }
    for (const [name, message] of [['a.svg', /SVG/], ['a.heic', /HEIC/], ['a.avif', /AVIF/], ['a.gif', /GIF/]]) {
        fs.writeFileSync(at(name), 'x');
        assert.throws(() => server.app.importFile(at(name)), message);
    }
    // The ending is wrong, but it is a picture
    fs.copyFileSync(at('corners.jpg'), at('really-a-jpg.png'));
    const { id } = server.app.importFile(at('really-a-jpg.png'));
    assert.equal((await server.api(`/api/probe/${id}`)).video.codecShort, 'JPG');
});

test('only images give 1920 x 1080 at 30 fps, for as long as anybody wants', async () => {
    let one = made(['corners.jpg']);
    assert.deepEqual([P.totalFrames(one.project), P.isUntouched(one.project), P.isUnedited(one.project)], [150, true, false]);
    one = { ...one, project: P.trim(one.project, 'i3', 'out', P.IMAGE.start + 1000).project };
    const result = await exported(one);
    assert.deepEqual([result.width, result.height, result.fps, result.count], [1920, 1080, '30/1', 30]);
    for (const frame of [0, 29]) {
        near(result.colour(frame, 100, 500), BLACK);
        near(result.colour(frame, 500, 200), RED);
        near(result.colour(frame, 1400, 900), WHITE);
    }
    // Both ends can be pulled, also to an hour
    const hour = P.trim(P.trim(one.project, 'i3', 'out', P.IMAGE.start + 1800e3).project, 'i3', 'in', P.IMAGE.start - 1800e3).project;
    assert.equal(P.totalFrames(hour), 3600 * 30);
    await assert.rejects(server.convert(files['corners.jpg'].id, {}), /timeline/);
});

test('a video sets the size, with joins, a crop, an effect and a transparent picture on black', async () => {
    const all = made(['corners.jpg', 'video.mp4', 'logo.png']);
    let { project } = all;
    const [photo, video, logo] = P.mainLayer(project).items.map(({ id }) => id);
    assert.deepEqual([project.output.width, project.output.height, project.output.fps, P.differences(project)], [640, 360, '25/1', null]);
    for (const [id, length] of [[photo, 1000], [logo, 1000]]) project = P.trim(project, id, 'out', P.IMAGE.start + length).project;
    project = P.setCrop(project, photo, { crop: { x: 160, y: 0, width: 160, height: 120 }, turn: 0 }).project; // only green
    project = P.setJoin(project, video, { kind: 'dissolve', length: 400 }).project;
    project = P.setJoin(project, logo, { kind: 'slide', length: 400 }).project;
    project = P.addEffect(project, photo, 'bw').project;
    assert.match(P.addEffect(project, photo, 'steady').problem, /photo does not move/);
    const result = await exported({ ...all, project });
    assert.deepEqual([result.width, result.height, result.count], [640, 360, P.totalFrames(project)]);
    const [r, g, b] = result.colour(3, 320, 180);
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) < 6 && g > 60, `black and white: ${r} ${g} ${b}`);
    const last = result.count - 2;
    near(result.colour(last, 200, 180), RED); // solid
    near(result.colour(last, 365, 180), [128, 0, 0]); // half
    near(result.colour(last, 450, 180), BLACK); // nothing
});

test('on a layer, the video shines through a transparent picture, also with the AI', async () => {
    const all = made(['video.mp4'], ['logo.png']);
    const layer = P.placedLayers(all.project)[0].item;
    const project = P.setLook(all.project, layer.id, { x: 30, y: 14, w: 40 }).project;
    const plain = { ...all, project: P.remove(project, layer.id).project };
    for (const options of [{}, { upscale: true, upscaleMode: '2x', aiModel: 'animation', look: 'natural' }]) {
        const [bare, result] = [await exported({ ...plain, files: all.files }, options), await exported({ ...all, project }, options)];
        const k = result.width / 640;
        const look = (one, x, y = 180) => one.colour(20, x * k, y * k);
        near(look(result, 230), RED, 20);
        const under = look(bare, 350);
        near(look(result, 350), [(under[0] + 254) / 2, under[1] / 2, under[2] / 2], 20);
        near(look(result, 425), look(bare, 425), 12);
        near(look(result, 40), look(bare, 40), 6);
        assert.equal(result.count, bare.count);
    }
});

test('the AI enlarges a photo once, however long it is shown', async () => {
    const all = made(['corners.jpg']);
    const project = P.trim(all.project, 'i3', 'out', P.IMAGE.start + 2000).project;
    const { count, height, job, colour } = await exported({ ...all, project }, { upscale: true, upscaleMode: '2x', aiModel: 'animation', look: 'balanced', resolution: '1280x720' });
    assert.deepEqual([count, height], [60, 720]);
    near(colour(59, 400, 150), RED, 20);
    assert.ok(job.progress === 100 || job.status === 'done');
});

test('a project with images is saved and opened, and one that was changed by hand is refused', async () => {
    const { project } = made(['corners.jpg', 'video.mp4']);
    const settings = { format: 'mp4', scale: 'off', model: 'recommended', look: 'balanced', encoder: 'cpu', resolution: 'source', quality: 'medium', deinterlace: false, noise: false, sharpen: false };
    const known = ['id', 'path', 'name', 'kind', 'duration', 'width', 'height', 'fps', 'frames', 'numbering', 'hasSound', 'displayWidth', 'displayHeight', 'sampleRate', 'channels', 'layout', 'hdr'];
    const saved = { ...project, media: project.media.map(one => ({ ...Object.fromEntries(known.map(key => [key, one[key]])), relative: '', size: 1, modified: 1 })) };
    const opened = one => projectFile.check({ app: 'VideoForge', type: 'project', version: projectFile.VERSION, project: one, settings, outputName: '' }, ['.jpg', '.mp4']).project;
    assert.deepEqual(opened(saved).layers, project.layers);
    assert.throws(() => opened({ ...saved, media: saved.media.map(one => ({ ...one, path: 'C:\\a.mp4' })) }), /wrong kind/);
    const text = JSON.parse(JSON.stringify(project));
    assert.equal(P.validate(text), null);
    assert.equal(text.version, 10);
    assert.deepEqual(P.normalize(text), project);
    const change = (edit) => { const copy = JSON.parse(JSON.stringify(text)); edit(copy); return P.validate(copy); };
    assert.match(change((copy) => { copy.media[0].frames = 5; }), /image/);
    assert.match(change((copy) => { copy.layers.find(({ main }) => main).items[0].effects = [{ kind: 'steady', on: true, strength: 50, in: P.IMAGE.start, out: P.IMAGE.start + 5000 }]; }), /Steady/);
});

test('an image that was changed after it was opened stops the export', async () => {
    fs.copyFileSync(at('corners.jpg'), at('changing.jpg'));
    await open('changing.jpg');
    const { project, files: ids } = made(['changing.jpg']);
    fs.appendFileSync(at('changing.jpg'), 'more');
    const { id } = await server.convert(ids.m1, { newJob: true, encoder: 'cpu', project, files: ids });
    const job = await server.waitFor(id, ['done', 'error']);
    assert.equal(job.status, 'error');
    assert.match(job.error, /changed after it was edited/);
});
