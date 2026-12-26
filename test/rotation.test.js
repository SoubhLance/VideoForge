/**
 * Videos that are stored on their side with a note to turn them, as phones do. Each corner has its
 * own colour: red is up and left, green up and right, blue down and left, yellow down and right.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, probe, root } = require('./helpers');
const { describeSource } = require('../ai-upscaler');
const previewCopy = require('../preview-copy');
const P = require('../public/project');

const TURNS = [0, 90, 180, 270];
const LIE_DOWN = { 0: 'null', 90: 'transpose=clock', 180: 'hflip,vflip', 270: 'transpose=cclock' }; // undone by the note
const isUpright = (turn) => turn % 180 === 90;
const sizeOf = (turn) => (isUpright(turn) ? [360, 640] : [640, 360]);
const file = (name) => path.join(root, name);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
let server;

/** A clip of 5 seconds that has to be turned by this many degrees. */
function makeTurned(turn) {
    const [w, h] = sizeOf(turn);
    const box = (x, y, colour) => `drawbox=x=${x}:y=${y}:w=${w / 4}:h=${h / 4}:c=${colour}:t=fill`;
    const corners = [box(0, 0, 'red'), box(w * 3 / 4, 0, 'lime'), box(0, h * 3 / 4, 'blue'), box(w * 3 / 4, h * 3 / 4, 'yellow')].join(',');
    ffmpeg('-f', 'lavfi', '-i', `testsrc2=s=${w}x${h}:r=25:d=5`, '-vf', `format=yuv420p,${corners}`, '-c:v', 'ffv1', file(`upright${turn}.mkv`));
    ffmpeg('-i', file(`upright${turn}.mkv`), '-f', 'lavfi', '-i', 'sine=d=5:r=44100', '-vf', LIE_DOWN[turn],
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '12', '-c:a', 'aac', file(`lying${turn}.mp4`));
    ffmpeg('-display_rotation', `${turn}`, '-i', file(`lying${turn}.mp4`), '-c', 'copy', file(`turn${turn}.mp4`));
}

/** The colours of the corners. A note to turn the picture is not followed, so it cannot hide a mistake. */
function cornersOf(source) {
    const input = Buffer.isBuffer(source) ? ['-f', 'image2pipe', '-i', 'pipe:0'] : ['-noautorotate', '-i', source];
    const { stdout } = spawnSync('ffmpeg', ['-v', 'error', ...input, '-frames:v', '1', '-vf', 'scale=8:8:flags=area,format=rgb24', '-f', 'rawvideo', '-'], { input: Buffer.isBuffer(source) ? source : undefined });
    const name = (x, y) => {
        const [r, g, b] = [...stdout.subarray((y * 8 + x) * 3, (y * 8 + x) * 3 + 3)].map(value => value > 128);
        return { 'true,false,false': 'red', 'false,true,false': 'green', 'false,false,true': 'blue', 'true,true,false': 'yellow' }[[r, g, b]] || `${[r, g, b]}`;
    };
    return [name(0, 0), name(7, 0), name(0, 7), name(7, 7)];
}
const UPRIGHT = ['red', 'green', 'blue', 'yellow'];

/** Direction, size, pixel shape, and no note that would make a player turn it again. */
function assertUpright(output, [width, height], what) {
    const video = probe(output).streams.find(stream => stream.codec_type === 'video');
    assert.deepEqual([video.width, video.height], [width, height], what);
    assert.ok(['1:1', '0:1', undefined].includes(video.sample_aspect_ratio), `${what}: ${video.sample_aspect_ratio}`);
    assert.equal((video.side_data_list || []).find(data => data.rotation !== undefined), undefined, what);
    assert.equal(video.tags?.rotate, undefined, what);
    assert.deepEqual(cornersOf(output), UPRIGHT, what);
}

function jpegSize(data) {
    const { stdout } = spawnSync('ffprobe', ['-v', 'error', '-f', 'image2pipe', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', '-i', 'pipe:0'], { input: data, encoding: 'utf8' });
    return stdout.trim().split(',').map(Number);
}

async function open(source, forceCopy = false) {
    const { id } = server.app.importFile(source);
    await server.api(`/api/edit/${id}`, { forceCopy });
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') return { id, info };
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

function projectOf(info, parts) {
    const project = P.create({ ...info, name: 'x', path: 'x' });
    const [item] = project.layers[0].items;
    project.layers[0].items = parts.map(([inFrame, outFrame], i) => ({ ...item, id: `i${3 + i}`, inFrame, outFrame }));
    project.nextId = 3 + parts.length;
    return P.normalize(project);
}

async function convert(id, options) {
    const started = await server.convert(id, { newJob: true, encoder: 'cpu', quality: 'high', ...options });
    const job = await server.waitFor(started.id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail);
    return job.outputPath;
}
const get = async (url) => Buffer.from(await (await fetch(server.base + url)).arrayBuffer());

const CUT = [[20, 60]];
const MOVED = [[70, 100], [20, 60]];
const AI = { upscale: true, upscaleMode: '2x', aiModel: 'animation' };

before(async () => {
    server = await startServer({ ai: true });
    await server.ready();
    TURNS.forEach(makeTurned);
});
after(() => server.close());

test('the note is found on the stream and in the list', () => {
    const describe = (more) => describeSource({ format: { format_name: 'mp4', duration: 1 }, streams: [{ codec_type: 'video', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '30/1', ...more }] });
    for (const turn of [90, -90, 270, '-90']) {
        for (const more of [{ rotation: turn }, { side_data_list: [{ side_data_type: 'x' }, { rotation: turn }] }, { rotation: turn, side_data_list: [{ rotation: turn }] }]) {
            const { width, height, shape } = describe(more);
            assert.deepEqual([width, height, shape], [1080, 1920, 1080 / 1920], JSON.stringify(more));
        }
    }
    for (const more of [{}, { rotation: 0 }, { rotation: 180 }, { rotation: '-180' }, { rotation: 'N/A' }, { side_data_list: [] }]) assert.equal(describe(more).width, 1920, JSON.stringify(more));
    assert.equal(describe({ width: 720, height: 576, sample_aspect_ratio: '16:15', rotation: 90 }).shape, 3 / 4);
});

for (const turn of TURNS) {
    test(`turned by ${turn} degrees: exports are upright, whole and turned once`, async () => {
        const [width, height] = sizeOf(turn);
        const { id, info } = await open(file(`turn${turn}.mp4`));
        assert.deepEqual([info.direct, info.width, info.height], [true, width, height]);
        const cut = projectOf(info, CUT);
        const moved = projectOf(info, MOVED);
        for (const [what, options] of Object.entries({
            plain: {}, cut: { project: cut }, moved: { project: moved },
            'cut with filters': { project: cut, deinterlace: true, upscale: true, upscaleMode: 'denoise' }, 'moved with filters': { project: moved, deinterlace: true, upscale: true, upscaleMode: 'denoise' },
        })) {
            const output = await convert(id, options);
            assertUpright(output, [width, height], what);
            if (what !== 'cut') continue;
            const { stderr } = spawnSync('ffmpeg', ['-hide_banner', '-i', output, '-i', file(`upright${turn}.mkv`), '-lavfi', '[1:v]trim=start_frame=20:end_frame=60,setpts=PTS-STARTPTS[a];[0:v][a]psnr', '-f', 'null', '-'], { encoding: 'utf8' });
            const quality = Number(stderr.match(/PSNR .*average:([\d.]+|inf)/)?.[1]);
            assert.ok(quality > 34, `the detail of every frame is there: ${quality} dB`);
        }
        for (const [what, options] of Object.entries({ 'AI': AI, 'AI cut': { ...AI, project: cut }, 'AI moved': { ...AI, project: moved } })) {
            assertUpright(await convert(id, options), [width * 2, height * 2], what);
        }
        if (turn !== 90 && turn !== 180) return; // the rest is the same code for every turn
        // A fixed size gets bars, so only the size and the middle say something
        for (const options of [{}, { project: cut }, { project: moved }, AI, { ...AI, project: moved }]) {
            const output = await convert(id, { ...options, resolution: '854x480' });
            const inner = isUpright(turn) ? 270 : 854;
            const target = file('inner.mkv');
            ffmpeg('-i', output, '-vf', `crop=${inner}:480`, '-frames:v', '1', '-c:v', 'ffv1', target);
            assert.deepEqual(cornersOf(target), UPRIGHT, JSON.stringify(Object.keys(options)));
        }
    });

    test(`turned by ${turn} degrees: everything the app shows is upright`, async () => {
        const [width, height] = sizeOf(turn);
        const small = [Math.round(54 * width / height) * 2, 108];
        const { id } = await open(file(`turn${turn}.mp4`));
        const { video } = await server.api(`/api/probe/${id}`);
        assert.deepEqual([video.width, video.height, video.square], [width, height, { width, height }]);

        for (const url of [`/api/frame/${id}/3`, `/api/edit/${id}/picture/40`, `/api/edit/${id}/picture/40?nearest=1`]) {
            const picture = await get(url);
            assert.deepEqual([jpegSize(picture), cornersOf(picture)], [small, UPRIGHT], url);
        }

        const streamed = file('streamed.mp4'); // for files that the player cannot open
        fs.writeFileSync(streamed, await get(`/api/preview/${id}`));
        assertUpright(streamed, [width, height], 'converted while playing');

        const { id: other, info } = await open(file(`turn${turn}.mp4`), true);
        assert.equal(info.direct, false);
        const copy = file('copy.mp4');
        fs.writeFileSync(copy, await get(`/api/edit/${other}/video`));
        assertUpright(copy, [width, height], 'preview copy');
        const picture = await get(`/api/edit/${other}/picture/40`);
        assert.deepEqual([jpegSize(picture), cornersOf(picture)], [small, UPRIGHT], 'picture from the copy');
        assertUpright(await convert(other, { project: projectOf(info, MOVED) }), [width, height], 'export after a copy');

        const compared = await fetch(`${server.base}/api/compare`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, at: 1, upscaleMode: '2x', aiModel: 'animation' }) });
        const result = JSON.parse((await compared.text()).trim().split('\n').pop());
        assert.deepEqual([result.from, result.to], [{ width, height }, { width: width * 2, height: height * 2 }], JSON.stringify(result));
        for (const [side, size] of [['before', [width, height]], ['after', [width * 2, height * 2]]]) {
            const shown = await get(`/api/compare/${id}/${side}?key=${encodeURIComponent(result.key)}`);
            assert.deepEqual([jpegSize(shown), cornersOf(shown)], [size, UPRIGHT], side);
        }
    });
}

test('no format keeps the note', async () => {
    const { id, info } = await open(file('turn90.mp4'));
    const project = projectOf(info, MOVED);
    for (const format of ['mkv', 'mov', 'avi', 'webm', 'flv', '3gp', 'mpeg', 'gif']) {
        const size = format === 'gif' ? [480, 853] : [360, 640];
        for (const options of [{}, { project }]) assertUpright(await convert(id, { format, quality: 'low', ...options }), size, `${format} ${Object.keys(options)}`);
    }
});

test('what an older version saved is made again', async () => {
    const source = file('turn270.mp4');
    const { id, info } = await open(source, true);
    const { map } = server.app.jobs.get(id).edit;
    const dir = path.join(server.workDir, 'previews');
    assert.match(info.numbering, /^2\//);

    // The same copy as version 1 would have saved it, with the size of the picture on its side
    const { size, mtimeMs } = fs.statSync(source);
    const numbering = info.numbering.replace(/^2/, '1');
    const key = require('crypto').createHash('sha256').update([path.resolve(source), size, mtimeMs, numbering].join('|')).digest('hex').slice(0, 32);
    const old = { ...map, key, numbering, source: { ...map.source, width: 640, height: 360, shape: 16 / 9 } };
    fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify(old));
    fs.writeFileSync(path.join(dir, `${key}.mp4`), 'old copy');
    fs.writeFileSync(path.join(dir, `${map.key}.json`), JSON.stringify({ ...old, key: map.key })); // even under the new name
    const again = await open(source, true);
    assert.deepEqual([again.info.numbering, again.info.width, again.info.height], [info.numbering, 360, 640]);
    assert.equal(server.app.jobs.get(again.id).edit.map.key, map.key);
    assertUpright(previewCopy.copyPath(dir, map), [360, 640], 'the new copy');

    const project = projectOf({ ...info, numbering, width: 640, height: 360 }, CUT);
    await assert.rejects(server.convert(again.id, { newJob: true, project }), /import it again/);
});
