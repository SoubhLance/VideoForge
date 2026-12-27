/** Project files, autosave, unfinished exports and the processes that a crash leaves. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const processes = require('../processes'); // before spawn is taken
const { spawn } = require('child_process');
const { startServer, root, isRunning } = require('./helpers');
const paths = require('../paths');
const files = require('../project-file');
const P = require('../public/project');
const { createAutosave } = require('../autosave');
const { createProjects } = require('../project-session');
const { createRecent } = require('../recent');
const unfinished = require('../unfinished');

const DEFAULTS = { format: 'mp4', scale: '2x', model: 'best', look: 'sharp', deinterlace: true, noise: false, encoder: 'gpu', resolution: '1280x720', quality: 'high', sharpen: false, frameRate: 'source' };
const EXTS = ['.mp4', '.avi', '.dat'];
const windows = process.platform === 'win32';
let server;
let clip;
let dir;
let turn = 0;

before(async () => {
    server = await startServer();
    clip = server.makeClip({ seconds: 2 });
});
after(() => server.close());
beforeEach(() => { dir = path.join(root, `work ${++turn} é`); fs.mkdirSync(dir); });

const media = { name: 'clip.avi', path: '', frames: 50, numbering: '2/x', fps: '25/1', width: 320, height: 240, hasSound: true };
/** Frames 0 to 9 and 20 to 49 */
function cutProject() {
    let project = P.create(media);
    project = P.split(project, 'i3', 10).project;
    project = P.split(project, 'i4', 20).project;
    return P.remove(project, 'i4').project;
}
const saved = (changes = {}) => ({ app: 'VideoForge', type: 'project', version: 1, project: { ...cutProject(), media: [{ ...cutProject().media[0], path: path.join(dir, 'clip.avi'), relative: 'clip.avi', size: 5, modified: 7 }] }, settings: DEFAULTS, outputName: 'out', ...changes });

/** The window of the app, without a window. */
function openApp({ answers = {}, network = () => { throw new Error('asked about a network'); }, folder = path.join(dir, 'autosave'), delayMs = 20 } = {}) {
    const problems = [];
    const app = createProjects({
        dir: folder, delayMs, server: () => server.app, recent: createRecent(path.join(dir, 'recent.json')),
        dialogs: { open: async () => answers.open, save: async (suggestion) => { answers.suggestion = suggestion; return answers.save; }, locate: async () => answers.locate },
        askNetwork: network, onProblem: text => problems.push(text),
    });
    return Object.assign(app, { problems, answers });
}
const imported = (file) => ({ project: cutProject(), settings: DEFAULTS, outputName: 'out', files: { m1: server.app.importFile(file).id } });
const copyClip = (name, folder = dir) => { fs.mkdirSync(folder, { recursive: true }); fs.copyFileSync(clip, path.join(folder, name)); return path.join(folder, name); };
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('a saved project opens as it was, and the page never sees a path in the edit', async () => {
    const video = copyClip('my clip.avi');
    const app = openApp({ answers: { save: path.join(dir, 'My project') } });
    const data = imported(video);
    assert.deepEqual(await app.save({ data }), { name: 'My project' });
    assert.equal(app.answers.suggestion, path.join(dir, 'my clip.vforge'));
    const target = path.join(dir, 'My project.vforge');
    const inFile = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.deepEqual([inFile.project.media[0].path, inFile.project.media[0].relative], [video, 'my clip.avi']);

    const { ticket } = await openApp().read(target).then(() => app.read(target));
    const opened = await app.load(ticket);
    assert.deepEqual([opened.name, opened.settings, opened.outputName], ['My project', DEFAULTS, 'out']);
    assert.deepEqual(opened.project.layers, data.project.layers);
    assert.equal(opened.project.media[0].path, '');
    assert.equal(server.app.jobs.get(opened.videos[0].file.id).inputPath, video);
    assert.equal((await app.load(ticket)).error, 'Please open the project again.');
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
});

test('a project and its video can move to another folder together', async () => {
    const video = copyClip('clip.avi', path.join(dir, 'a', 'videos'));
    const app = openApp({ answers: { save: path.join(dir, 'a', 'p.vforge') } });
    await app.save({ data: imported(video) });
    fs.renameSync(path.join(dir, 'a'), path.join(dir, 'b'));
    let opened = await app.load((await app.read(path.join(dir, 'b', 'p.vforge'))).ticket);
    assert.equal(server.app.jobs.get(opened.videos[0].file.id).inputPath, path.join(dir, 'b', 'videos', 'clip.avi'));

    fs.rmSync(path.join(dir, 'b', 'videos'), { recursive: true });
    opened = await app.load((await app.read(path.join(dir, 'b', 'p.vforge'))).ticket);
    assert.equal(opened.videos[0].file, null);
    assert.match(opened.videos[0].reason, /moved, renamed or deleted/);
    assert.equal(opened.project.layers[0].items.length, 2);
    app.answers.locate = copyClip('other name.avi');
    const found = await app.locate('m1');
    // A missing video keeps its place when the project is saved before it is found
    const { project, settings, outputName } = opened;
    assert.deepEqual(await app.save({ data: { project, settings, outputName, files: {} } }), { name: 'p' });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'b', 'p.vforge'))).project.media[0].path, video);
    await app.save({ data: { project, settings, outputName, files: { m1: found.id } } });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'b', 'p.vforge'))).project.media[0].path, app.answers.locate);
});

test('saving never replaces a video, another file or a newer project, and a changed file is asked about', async () => {
    const video = copyClip('clip.avi');
    const app = openApp();
    const data = imported(video);
    const other = path.join(dir, 'other.vforge');
    const newer = path.join(dir, 'newer.vforge');
    fs.writeFileSync(other, 'my text');
    fs.writeFileSync(newer, JSON.stringify({ ...saved(), version: 11 }));
    for (const [file, text] of [[other, /not a VideoForge project/], [newer, /newer VideoForge/]]) {
        const old = fs.readFileSync(file);
        app.answers.save = file;
        assert.match((await app.save({ data })).error, text);
        assert.deepEqual(fs.readFileSync(file), old);
    }
    app.answers.save = video;
    assert.deepEqual(await app.save({ data }), { name: 'clip.avi' });
    assert.deepEqual(fs.readFileSync(video), fs.readFileSync(clip));
    assert.ok(fs.existsSync(`${video}.vforge`));

    assert.deepEqual(await app.save({ data, as: true }), { replace: 'clip.avi.vforge' }); // the system asked about clip.avi
    assert.deepEqual(await app.save({ data, as: true, confirmed: true }), { name: 'clip.avi' });
    const changed = JSON.stringify(saved());
    fs.writeFileSync(`${video}.vforge`, changed);
    assert.deepEqual(await app.save({ data }), { changed: 'clip.avi.vforge' });
    assert.equal(fs.readFileSync(`${video}.vforge`, 'utf8'), changed);
    assert.deepEqual(await app.save({ data, confirmed: true }), { name: 'clip.avi' });
    app.answers.save = null;
    assert.deepEqual(await app.save({ data, as: true }), { cancelled: true });
});

test('if a project cannot be written, the old file and the autosave stay', async () => {
    const video = copyClip('clip.avi');
    const target = path.join(dir, 'p.vforge');
    const app = openApp({ answers: { save: target } });
    const data = imported(video);
    await app.save({ data });
    const old = fs.readFileSync(target);
    app.update({ name: 'p', data });
    assert.equal(app.flush(), null);
    const real = fs.writeSync;
    fs.writeSync = (handle, text) => { real(handle, text, 0, 40); throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); };
    try {
        assert.equal((await app.save({ data })).error, 'The disk is full.');
        app.update({ name: 'renamed', data });
        assert.match(app.flush(), /disk is full/);
        assert.equal(app.problems.length, 1);
    } finally {
        fs.writeSync = real;
    }
    fs.chmodSync(target, 0o444);
    assert.match((await app.save({ data })).error, /does not allow writing/);
    fs.chmodSync(target, 0o666);
    assert.deepEqual(fs.readFileSync(target), old);
    assert.deepEqual(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')), []);
    app.leave();
    assert.equal(app.listRecovery().copies.length, 1);
});

test('damaged, cut off and hand-edited files are refused with a plain message', async () => {
    const file = path.join(dir, 'bad.vforge');
    const app = openApp();
    const refuse = async (text, message) => {
        fs.writeFileSync(file, text);
        const { error, ticket } = await app.read(file);
        assert.ok(error && !ticket, `${message} was accepted`);
        assert.match(error, message);
        assert.equal(fs.readFileSync(file, 'utf8'), text);
    };
    const good = JSON.stringify(saved());
    fs.writeFileSync(file, good);
    assert.ok((await app.read(file)).ticket);
    for (const part of [0, 0.3, 0.99]) await refuse(good.slice(0, good.length * part), /damaged/);
    for (const text of ['null', '[]', '{}', '7']) await refuse(text, /not a VideoForge project/);
    await refuse(JSON.stringify(saved({ version: 11, future: true })), /newer VideoForge/);
    for (const version of [0, '1', null]) await refuse(JSON.stringify(saved({ version })), /version/);

    const edit = async (change, message) => {
        const content = JSON.parse(good);
        change(content, content.project.media[0], content.project.layers[0].items[0]);
        await refuse(JSON.stringify(content), message);
    };
    await edit((c) => { c.run = 'calc.exe'; }, /does not know: run/);
    await edit((c, m) => { m.extra = 1; }, /does not know: extra/);
    await edit((c) => { c.project.layers[0].items[0].effect = 1; }, /does not know: effect/);
    for (const format of ['exe', '../x', null, ['mp4']]) await edit((c) => { c.settings.format = format; }, /format/);
    await edit((c) => { delete c.settings.look; }, /look/);
    await edit((c) => { c.settings.sharpen = 'yes'; }, /sharpen/);
    await edit((c) => { c.outputName = 5; }, /name of the export/);
    for (const place of ['', 'clip.avi', '..\\clip.avi', 5, 'C:\\a\0b.avi']) await edit((c, m) => { m.path = place; }, /place of a video/);
    await edit((c, m) => { m.path = path.join(dir, 'secret.txt'); }, /not a video/);
    await edit((c, m) => { m.relative = '../secret.txt'; }, /not a video/);
    await edit((c, m) => { m.size = -1; }, /not valid/);
    await edit((c, m) => { m.frames = 1e99; }, /not valid/);
    await edit((c, m) => { m.fps = '1/0'; }, /not valid/);
    await edit((c, m, item) => { item.inFrame = -5; }, /outside/);
    await edit((c, m, item) => { item.id = 'l2'; }, /id/);
    await edit((c, m, item) => { item.mediaId = 'm9'; }, /no video/);
    await edit((c) => { c.project.nextId = 3; }, /damaged/);
    await edit((c) => { c.project.layers = []; }, /layer/);
    await edit((c) => { c.project.media = []; }, /videos/);
    fs.writeFileSync(file, Buffer.alloc(files.MAX_BYTES + 1, 32));
    assert.match((await app.read(file)).error, /too large/);
    assert.match((await app.read(path.join(dir, 'none.vforge'))).error, /moved or deleted/);
    assert.match((await app.read(clip)).error, /not a VideoForge project/);
});

test('every way to write a network path is known, and devices are refused', () => {
    const kind = (file) => files.pathKind(file, 'win32');
    for (const file of ['\\\\server\\share\\a.avi', '//server/share/a.avi', '/\\server\\share\\a.avi', '\\\\?\\UNC\\server\\share\\a.avi', '//?/unc/server/share/a.avi', '\\\\.\\UNC\\server\\share\\a.avi',
        '\\\\?\\GLOBALROOT\\Device\\Mup\\UNC\\server\\a.avi', '\\\\127.0.0.1\\c$\\a.avi', '\\\\wsl$\\x\\a.avi']) assert.equal(kind(file), 'network', file);
    for (const file of ['\\\\.\\PhysicalDrive0', '\\\\?\\C:\\a.avi', '\\\\.\\pipe\\a.avi', '\\\\?\\GLOBALROOT\\Device\\Mup\\server\\a.avi', 'C:a.avi', '\\a.avi', 'a.avi', 'C:\\a.avi:stream.avi', 'C:\\NUL.avi', 'C:\\x\\com1.avi', 'file://server/a.avi', '', null]) assert.equal(kind(file), null, String(file));
    for (const file of ['C:\\a.avi', 'z:/videos/a.avi', 'C:\\unc\\server\\a.avi', 'C:\\concert.avi']) assert.equal(kind(file), 'file', file);
    for (const relative of ['//server/share/a.avi', '\\\\server\\a.avi', 'C:/a.avi', '/a.avi', '']) assert.equal(files.fromRelative(dir, relative), null, relative);
});

test('nothing on a network is touched before the user agrees', { skip: !windows }, async () => {
    const touched = [];
    const real = {};
    for (const name of ['stat', 'lstat', 'access', 'realpath']) {
        real[name] = fs.promises[name];
        fs.promises[name] = (file, ...rest) => { if (/server/.test(file)) touched.push(file); return /server/.test(file) ? Promise.reject(new Error('gone')) : real[name](file, ...rest); };
    }
    try {
        const file = path.join(dir, 'net.vforge');
        for (const place of ['\\\\server\\share\\clip.avi', '//?/UNC/server/share/clip.avi']) {
            const content = saved();
            Object.assign(content.project.media[0], { path: place, relative: '' });
            fs.writeFileSync(file, JSON.stringify(content));
            const asked = [];
            let answer = false;
            const app = openApp({ network: async (name) => { asked.push(name); assert.deepEqual(touched, []); return answer; } });
            const opened = await app.load((await app.read(file)).ticket);
            assert.deepEqual([asked, touched], [['\\\\server\\share'], []]);
            assert.match(opened.videos[0].reason, /did not connect/);
            answer = true;
            await app.load((await app.read(file)).ticket);
            assert.deepEqual(touched, [place]);
            touched.length = 0;
        }
    } finally {
        Object.assign(fs.promises, real);
    }
});

test('another frame numbering keeps every clip', () => {
    const project = cutProject();
    const parts = (one) => one.layers[0].items.map(({ inFrame, outFrame }) => [inFrame, outFrame]);
    const found = { frames: 50, numbering: '3/x', fps: '25/1', width: 320, height: 240, hasSound: true };
    assert.equal(P.renumber(project, 'm1', { ...found, numbering: '2/x' }).change, null);
    let result = P.renumber(project, 'm1', found);
    assert.deepEqual([parts(result.project), result.change.before.frames, result.change.after.frames, result.change.outside], [parts(project), 50, 50, 0]);
    assert.equal(P.renumber(project, 'm1', { ...found, frames: 52 }).project.layers[0].items[1].outFrame, 52); // still to the end
    result = P.renumber(project, 'm1', { ...found, frames: 100, fps: '50/1' });
    assert.deepEqual(parts(result.project), [[0, 20], [40, 100]]);
    assert.equal(P.duration(result.project), P.duration(project));

    result = P.renumber(project, 'm1', { ...found, frames: 15 }); // the second clip starts after the end
    assert.deepEqual([parts(result.project), result.change.outside], [parts(project), 1]);
    assert.match(P.exportProblem(result.project), /after the end/);
    assert.ok(P.validate(result.project) && !P.validate(result.project, { allowOutside: true }));
    const [, second] = result.project.layers[0].items;
    assert.match(P.trim(result.project, second.id, 'in', 5).problem, /after the end/);
    assert.equal(P.exportProblem(P.remove(result.project, second.id).project), null);
    const half = P.renumber(project, 'm1', { ...found, frames: 30 }).project;
    assert.equal(P.validate(half), null);
});

test('autosave writes soon, keeps the copy before, and ends with the work', async () => {
    const app = openApp();
    const data = imported(copyClip('clip.avi'));
    const folder = path.join(dir, 'autosave');
    app.update({ name: 'one', data });
    app.update({ name: 'two', data });
    await wait(150);
    assert.equal(fs.readdirSync(folder).length, 1);
    app.update({ name: 'three', data });
    app.flush();
    assert.equal(fs.readdirSync(folder).length, 2);
    app.update(null); // undone up to what is saved
    assert.deepEqual(fs.readdirSync(folder), []);
    app.update({ name: 'four', data });
    app.flush();
    app.close();
    assert.deepEqual(fs.readdirSync(folder), []);
});

test('work of a crash is offered until it is saved or discarded, also after a second crash', async () => {
    const data = imported(copyClip('clip.avi'));
    const crash = (app, name) => { app.update({ name, data }); app.flush(); };
    crash(openApp(), 'lost');
    let app = openApp();
    let [copy] = app.listRecovery().copies;
    assert.equal(copy.name, 'lost');
    let opened = await app.recover(copy.session);
    assert.deepEqual([opened.recovered, opened.name, opened.project.layers], [true, null, data.project.layers]);
    app.update(null);

    app = openApp(); // crashed right after recovering
    [copy] = app.listRecovery().copies;
    await app.recover(copy.session);
    crash(app, 'newer');
    app = openApp();
    assert.deepEqual(app.listRecovery().copies.map(({ name }) => name), ['newer']); // one piece of work, one offer
    [copy] = app.listRecovery().copies;
    await app.recover(copy.session);
    app.answers.save = path.join(dir, 'kept.vforge');
    assert.deepEqual(await app.save({ data }), { name: 'kept' });
    assert.deepEqual(fs.readdirSync(path.join(dir, 'autosave')), []);

    crash(openApp(), 'a');
    crash(openApp(), 'b');
    app = openApp();
    app.discardRecovery(app.listRecovery().copies.find(({ name }) => name === 'a').session);
    assert.deepEqual(app.listRecovery().copies.map(({ name }) => name), ['b']);
});

test('if the newest autosave is damaged, the one before it is used and named so', async () => {
    const folder = path.join(dir, 'autosave');
    const data = imported(copyClip('clip.avi'));
    const app = openApp();
    for (const name of ['before', 'newest']) { app.update({ name, data }); app.flush(); }
    const newest = fs.readdirSync(folder).find(name => !name.includes('previous'));
    const file = path.join(folder, newest);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('newest', 'nawest'));
    const next = openApp();
    const [copy] = next.listRecovery().copies;
    assert.deepEqual([copy.name, copy.older], ['before', true]);
    assert.equal((await next.recover(copy.session)).older, true);
    for (const name of fs.readdirSync(folder)) fs.writeFileSync(path.join(folder, name), '{');
    assert.deepEqual(openApp().listRecovery(), { damaged: 1, copies: [] });
    assert.deepEqual(openApp().listRecovery(), { damaged: 0, copies: [] });
});

test('two copies of the app never write the same autosave', () => {
    const folder = path.join(dir, 'autosave');
    const [a, b] = [createAutosave(folder), createAutosave(folder)];
    a.update(() => ({ name: 'a' })); a.flush();
    b.update(() => ({ name: 'b' })); b.flush();
    b.end();
    assert.deepEqual(createAutosave(folder).list().copies.map(({ name }) => name), ['a']);
});

test('only noted .part files are listed and removed', async () => {
    const part = (name) => path.join(dir, `${name}.01234567-89ab-cdef-0123-456789abcdef.part.mp4`);
    for (const name of ['left', 'foreign', 'kept']) fs.writeFileSync(part(name), 'half');
    const video = copyClip('clip.avi');
    const complete = path.join(dir, 'complete.mp4');
    fs.writeFileSync(complete, 'x');
    unfinished.load();
    for (const name of ['left', 'gone', 'kept']) unfinished.begin(part(name));
    const noted = JSON.parse(fs.readFileSync(paths.partsFile));
    fs.writeFileSync(paths.partsFile, JSON.stringify([...noted, { id: 'x', part: video }, { id: 'y', part: complete }, { id: 'z', part: 'relative.part.mp4' }, null]));
    unfinished.load(); // the next start
    const list = await unfinished.list();
    assert.deepEqual(list.map(({ name }) => name.split('.')[0]), ['left', 'kept']);
    assert.deepEqual([list[0].folder, list[0].size], [dir, 4]);
    unfinished.keep([list[1].id]);
    assert.deepEqual(await unfinished.remove([list[0].id, list[1].id, 'x', 'y', 'z']), { removed: 1, failed: [] });
    assert.deepEqual([part('left'), part('foreign'), part('kept'), video, complete].map(file => fs.existsSync(file)), [false, true, true, true, true]);
    unfinished.load();
    assert.deepEqual(await unfinished.list(), []);
});

test('an export notes its .part file while it runs', async () => {
    unfinished.load();
    await server.ready();
    const id = await server.upload(server.makeClip({ seconds: 5, size: '640x480' }));
    const { id: job } = await server.convert(id, { format: 'mp4', newJob: true, encoder: 'cpu', resolution: '1920x1080', quality: 'high' });
    await server.waitFor(job, ['converting', 'done']);
    for (const end = Date.now() + 5000; !JSON.parse(fs.readFileSync(paths.partsFile)).length && Date.now() < end;) await wait(10);
    const [entry] = JSON.parse(fs.readFileSync(paths.partsFile));
    assert.ok(unfinished.isPart(entry.part));
    assert.equal(path.dirname(entry.part), server.exportDir);
    await server.waitFor(job, ['done']);
    for (const end = Date.now() + 5000; JSON.parse(fs.readFileSync(paths.partsFile)).length && Date.now() < end;) await wait(10);
    assert.deepEqual(JSON.parse(fs.readFileSync(paths.partsFile)), []);
});

test('after a crash only our own programs are stopped', async () => {
    const start = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const [ours, laterStart, otherFile] = [start(), start(), start()];
    await wait(300);
    const now = Date.now();
    const entry = (child, changes) => ({ pid: child.pid, program: process.execPath, from: now - 1500, to: now, ...changes });
    fs.writeFileSync(paths.processFile, JSON.stringify([entry(ours), entry(laterStart, { from: now - 90000, to: now - 80000 }), entry(otherFile, { program: 'C:\\tools\\ffmpeg.exe' }), entry({ pid: 99999999 }), { pid: 'x' }]));
    try {
        assert.equal(await processes.stopLeftovers(), 1);
        assert.deepEqual([ours, laterStart, otherFile].map(({ pid }) => isRunning(pid)), [false, true, true]);
    } finally {
        for (const child of [laterStart, otherFile]) child.kill('SIGKILL');
    }
});

test('stopping waits for every program, and nothing new can start', { timeout: 20000 }, async () => {
    const start = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const children = [start(), start()];
    assert.deepEqual(await processes.stopAll(), []);
    const late = start();
    await new Promise(resolve => late.once('exit', resolve));
    processes.allow();
    assert.ok(children.every(({ pid }) => !isRunning(pid)));
});
