/** Exports in another frame rate: frames are repeated or left out, and everything keeps its time. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer, probe, root } = require('./helpers'); // before the files of the app
const P = require('../public/project');
const projectFile = require('../project-file');
const { makeClip, readFrames, readBeeps, pictureSums } = require('./counter-clips');

const at = name => path.join(root, name);
const RATES = ['24000/1001', '24/1', '25/1', '30000/1001', '30/1', '50/1', '60000/1001', '60/1', '1/1', '25/2', '120/1'];
const number = fps => fps.split('/').reduce((a, b) => a / b);
let server;
const files = {};
const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
before(async () => {
    server = await startServer({ ai: true });
    await server.ready();
    await Promise.all([makeClip(at('a.mkv'), 0, 100, [25, 1], X264), makeClip(at('b.mkv'), 300, 390, [30, 1], X264)]);
    for (const name of ['a.mkv', 'b.mkv']) {
        const { id } = server.app.importFile(at(name));
        await server.api(`/api/edit/${id}`, {});
        let info;
        while ((info = await server.api(`/api/edit/${id}`)).state !== 'ready') {
            assert.ok(['waiting', 'running'].includes(info.state), info.error);
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        files[name] = { id, info };
    }
});
after(async () => {
    const left = fs.readdirSync(path.join(server.workDir, 'temp'));
    await server.close();
    assert.deepEqual(left, []);
});
const FACTS = ['frames', 'numbering', 'fps', 'width', 'height', 'hasSound', 'sampleRate', 'channels', 'layout'];
const about = name => ({ ...Object.fromEntries(FACTS.map(key => [key, files[name].info[key]])), name, path: at(name), size: 1, modified: 1 });
const both = () => {
    const added = P.addMedia(P.createHistory(P.create(about('a.mkv'))), about('b.mkv'));
    return P.insert(added.history.present, added.id).project;
};
async function exported(project, options = {}) {
    const [first] = P.usedMedia(project); // like the page
    const { id } = await server.convert(files[first.name].id, { newJob: true, encoder: 'cpu', project, files: Object.fromEntries(project.media.map(({ id: key, name }) => [key, files[name].id])), ...options });
    const job = await server.waitFor(id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail || job.error);
    return job.outputPath;
}
const rateOf = file => probe(file).streams.find(({ codec_type: type }) => type === 'video').r_frame_rate;

test('every rate keeps length and time, and shows the frame of the source that belongs there', async () => {
    const project = P.create(about('a.mkv'));
    const plain = readBeeps(await exported(project));
    assert.equal(plain.length, 4);
    const check = async (rate) => {
        const file = await exported(project, { frameRate: rate });
        const fps = number(rate);
        assert.equal(rateOf(file), rate);
        const frames = readFrames(file);
        assert.ok(Math.abs(frames.length / fps - 4) <= 0.5 / fps + 1e-6, `${rate}: ${frames.length} frames`);
        assert.deepEqual(frames, frames.map((_, i) => Math.min(99, Math.floor((i + 0.5) / fps * 25 + 1e-9))), rate);
        const beeps = readBeeps(file);
        assert.deepEqual(beeps.map(({ second }) => second), plain.map(({ second }) => second));
        beeps.forEach(({ at: time }, i) => assert.ok(Math.abs(time - plain[i].at) < 0.002, `${rate}: beep at ${time}, not ${plain[i].at}`));
    };
    const left = [...RATES];
    await Promise.all(Array.from({ length: 3 }, async () => { while (left.length) await check(left.shift()); }));
});

test('the rate of the video changes nothing, and other rates are refused', async () => {
    const project = P.trim(P.create(about('a.mkv')), 'i3', 'out', 60).project;
    const [plain, same, whole] = await Promise.all([exported(project), exported(project, { frameRate: '25/1' }), exported(project, { frameRate: '50/2' })]);
    assert.deepEqual(pictureSums(same), pictureSums(plain));
    assert.deepEqual(pictureSums(whole), pictureSums(plain));
    const refused = (options, message) => assert.rejects(server.convert(files['a.mkv'].id, { newJob: true, project, ...options }), message);
    for (const frameRate of ['0/1', '121/1', '1/2', 'x', '25', '-25/1', 30, '30/1;x']) await refused({ frameRate }, /from 1 to 120/);
    await refused({ frameRate: '12/1', format: 'mpeg' }, /MPEG file cannot/);
    await refused({ frameRate: '24/1', project: null }, /timeline is ready/);
    // A project cannot bring its own
    const other = await exported({ ...project, output: { ...project.output, exportFps: '10/1' } });
    assert.equal(rateOf(other), '25/1');
    assert.equal(probe(await exported(project, { frameRate: '50/1', format: 'wav' })).streams.length, 1);
    assert.match(P.exportProblem(P.atRate(P.create({ ...about('a.mkv'), hdr: true }), '30/1'), {}), /HDR.*frame rate/);
});

test('joins, layers and titles stay at their time, also after 49 joins', async () => {
    let project = both();
    for (let i = 0; i < 48; i++) project = P.insert(project, project.media[i % 2].id).project;
    const [, second] = P.mainLayer(project).items;
    project = P.copyJoin(P.setJoin(project, second.id, { kind: 'dissolve', length: 500 }).project, second.id).project;
    project = P.addText(project, 'Title', P.totalFrames(project) - 200).project;
    const own = P.layout(project);
    assert.equal(own.joins.length, 49);
    const fps = number(project.output.fps);
    for (const rate of RATES.filter(one => number(one) >= 12)) {
        const other = P.atRate(project, rate);
        const { clips, joins, total } = P.layout(other);
        assert.equal(joins.length, 49, rate);
        const away = clips.map(({ start }, i) => Math.abs(start / number(rate) - own.clips[i].start / fps));
        assert.ok(Math.max(...away) <= 1.01 / number(rate) + 0.51 / fps, `${rate}: ${Math.max(...away)} s`);
        assert.ok(Math.abs(total / number(rate) - own.total / fps) <= 1.01 / number(rate) + 0.51 / fps);
        assert.equal(other.layers.find(({ type }) => type === 'text').items[0].start, project.layers.find(({ type }) => type === 'text').items[0].start);
        assert.equal(P.exportProblem(other, {}), null);
    }
    assert.equal(P.atRate(project, project.output.fps), project);
    assert.equal(JSON.stringify(P.normalize(project)), JSON.stringify(project));
});

test('two files with a join, straight and with the AI', async () => {
    const one = both();
    const project = P.setJoin(one, P.mainLayer(one).items[1].id, { kind: 'dissolve', length: 400 }).project;
    const { total } = P.layout(P.atRate(project, '60/1'));
    const wanted = P.placedParts(P.atRate(project, '60/1'));
    for (const options of [{}, { upscale: true, upscaleMode: '2x', aiModel: 'animation' }]) {
        const file = await exported(project, { frameRate: '60/1', ...options });
        const frames = readFrames(file);
        assert.equal(frames.length, total);
        assert.equal(rateOf(file), '60/1');
        for (const place of [0, 1, 2, 100, 210]) assert.equal(frames[place], wanted[0].frameOf(place));
        for (const place of [260, 300, total - 1]) assert.equal(frames[place], 300 + wanted[1].frameOf(place));
    }
});

test('a clip that was moved from the main video to a layer is exported there, whole and with its sound', async () => {
    const one = both();
    const { project, problem } = P.toLayer(one, P.mainLayer(one).items[0].id, { index: 0, place: 0 });
    assert.equal(problem, null);
    const file = await exported(project);
    const [layer] = P.placedLayers(project);
    assert.deepEqual(readFrames(file), Array.from({ length: P.totalFrames(project) }, (_, i) => layer.frameOf(i))); // it covers the main video
    assert.ok(readBeeps(file).length >= 3);
});

test('the rate is saved with the project, and older projects have none', () => {
    const settings = { format: 'mp4', scale: 'off', model: 'recommended', look: 'balanced', encoder: 'cpu', resolution: 'source', quality: 'medium', deinterlace: false, noise: false, sharpen: false };
    const plain = P.create(about('a.mkv'));
    const project = { ...plain, media: plain.media.map(one => ({ ...one, relative: '' })) };
    const opened = change => projectFile.check({ app: 'VideoForge', type: 'project', version: projectFile.VERSION, project, settings: { ...settings, ...change }, outputName: '' }, ['.mkv']);
    assert.equal(opened({}).settings.frameRate, 'source');
    assert.equal(opened({ frameRate: '30000/1001' }).settings.frameRate, '30000/1001');
    for (const frameRate of ['500/1', 'x', 25]) assert.throws(() => opened({ frameRate }), /frameRate/);
});
