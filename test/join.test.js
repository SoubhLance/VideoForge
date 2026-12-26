/**
 * Real exports of clips from different files. Every clip shows its own frame numbers and beeps, so
 * the tests see which picture is at every place, and where the sound is at every join.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { startServer, probe, root, breakEncoder } = require('./helpers');
const { VCD, DVD, makeClip, makeRestartingDisc, readFrames, readBeeps } = require('./counter-clips');
const { placeOf } = require('../cut-join');
const { outputSize } = require('../ai-upscaler');
const P = require('../public/project');

const X264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p'];
const file = (name) => path.join(root, name);
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
let server, status;
const media = {}; // name → { id, info, shown: the number of every frame, beeps }

/** Import a file and wait until it can be edited. */
async function open(source, { seconds = 0, sound = true } = {}) {
    const { id } = server.app.importFile(source);
    await server.api(`/api/edit/${id}`, {});
    for (;;) {
        const info = await server.api(`/api/edit/${id}`);
        if (info.state === 'ready') {
            const { map } = server.app.jobs.get(id).edit;
            const video = info.direct ? source : path.join(server.workDir, 'previews', `${map.key}.mp4`);
            return { id, info, source, map, shown: readFrames(video, info.fps), firstSecond: seconds, beeps: sound };
        }
        assert.ok(['waiting', 'running'].includes(info.state), info.error);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

before(async () => {
    server = await startServer({ ai: true });
    status = await server.ready();
    // Each clip starts at another number, and at a whole second
    const wide = ['-vf', 'scale=640:360,setsar=1', ...X264, '-c:a', 'ac3', '-ac', '6'];
    const variable = ['-vf', "select='lt(mod(n,200),100)+not(mod(n,2))'", '-fps_mode', 'vfr', ...X264, '-c:a', 'aac'];
    await Promise.all([
        makeRestartingDisc(file('disc.mpg'), 100, 200, [25, 1], VCD),
        makeClip(file('wide.mkv'), 9000, 9120, [30, 1], wide),
        makeClip(file('film.mp4'), 24000, 24120, [24000, 1001], [...X264, '-c:a', 'aac'], { sound: false }),
        makeClip(file('fast.mp4'), 5000, 5200, [50, 1], [...X264, '-c:a', 'aac', '-ar', '44100']),
        makeClip(file('variable.mp4'), 6000, 6200, [30, 1], variable),
        makeClip(file('dvd.vob'), 2000, 2100, [25, 1], ['-vf', 'scale=720:576,setsar=64/45', ...DVD]),
        makeClip(file('lying.mp4'), 4000, 4100, [25, 1], ['-vf', 'scale=640:360,setsar=1,transpose=cclock', ...X264, '-c:a', 'aac'])
            .then(() => ffmpeg('-display_rotation', '270', '-i', file('lying.mp4'), '-c', 'copy', file('turned.mp4'))),
    ]);
    const list = {
        disc: ['disc.mpg', {}], wide: ['wide.mkv', { seconds: 300 }], film: ['film.mp4', { sound: false }], fast: ['fast.mp4', { seconds: 100 }],
        variable: ['variable.mp4', { seconds: 200 }], dvd: ['dvd.vob', { seconds: 80 }], turned: ['turned.mp4', { seconds: 160 }],
    };
    for (const [name, [source, options]] of Object.entries(list)) media[name] = await open(file(source), options);
});
after(async () => {
    const left = fs.readdirSync(path.join(server.workDir, 'temp'));
    await server.close();
    assert.deepEqual(left, []);
});

/** clips: ['disc', in, out] or ['disc'] for the whole file. Returns { project, files } as the page sends them. */
function join(...clips) {
    const names = [...new Set(clips.map(([name]) => name))];
    const facts = (name) => ({ ...media[name].info, name, path: media[name].source });
    let history = P.createHistory(P.create(facts(names[0])));
    const ids = { [names[0]]: 'm1' };
    for (const name of names.slice(1)) ({ history, id: ids[name] } = P.addMedia(history, facts(name)));
    let project = history.present;
    project = P.remove(project, 'i3').project;
    for (const [name, from = 0, to = media[name].info.frames] of clips) {
        project = P.insert(project, ids[name]).project;
        const { id } = project.layers[0].items.at(-1);
        project = P.trim(P.trim(project, id, 'out', to).project, id, 'in', from).project;
    }
    assert.equal(P.validate(project), null);
    return { project, files: Object.fromEntries(names.map(name => [ids[name], media[name].id])), names: Object.fromEntries(names.map(name => [ids[name], name])) };
}

async function exportJoin({ project, files }, options = {}) {
    const started = await server.convert(Object.values(files)[0], { newJob: true, encoder: 'cpu', ...options, project, files });
    const job = await server.waitFor(started.id, ['done', 'error'], 60000);
    assert.equal(job.status, 'done', job.errorDetail);
    return job;
}

/** Every picture, and every beep, is where the project says. */
function check(job, { project, names }, size = project.output) {
    const { streams } = probe(job.outputPath);
    const video = streams.find(s => s.codec_type === 'video');
    assert.deepEqual([video.width, video.height], [size.width, size.height]);
    const [num, den = 1] = project.output.fps.split('/').map(Number);
    const parts = P.placedParts(project);
    const total = P.totalFrames(project);
    const read = new Map(); // one reading for each place of the picture
    for (const { mediaId, start, length, frameOf } of parts) {
        const { map, shown } = media[names[mediaId]];
        const { width, height, x, y } = placeOf({ size, picture: project.output.picture }, map.source);
        const crop = `${width}:${height}:${x}:${y}`;
        if (project.output.picture === 'fill') { // the edges with a part of the number are gone, so compare with the file itself
            const { info, source } = media[names[mediaId]];
            const to = `scale=640:360:flags=area,format=yuv420p,setsar=1,settb=1/25,setpts=N`;
            const { stderr } = spawnSync('ffmpeg', ['-v', 'info', '-i', job.outputPath, '-i', info.direct ? source : path.join(server.workDir, 'previews', `${map.key}.mp4`), '-lavfi',
                `[0:v]trim=start_frame=${start}:end_frame=${start + length},${to}[a];[1:v]fps=${info.fps}:start_time=0,trim=start_frame=${frameOf(start)}:end_frame=${frameOf(start) + length},scale=${width}:${height},setsar=1,crop=${size.width}:${size.height}:${-x}:${-y},${to}[b];[a][b]psnr`, '-f', 'null', '-']);
            const least = Number(/min:([\d.]+)/.exec(stderr)?.[1]);
            assert.ok(least > 22, `${names[mediaId]} filled: ${least}`); // another frame has about 8
            continue;
        }
        if (!read.has(crop)) read.set(crop, readFrames(job.outputPath, null, crop));
        assert.equal(read.get(crop).length, total);
        assert.deepEqual(read.get(crop).slice(start, start + length), Array.from({ length }, (_, i) => shown[frameOf(start + i)]), names[mediaId]);
    }
    for (const stream of streams.filter(s => s.duration)) assert.ok(Math.abs(stream.duration - total * den / num) < 0.05, `${stream.codec_type}: ${stream.duration}`);
    if (!parts.some(({ mediaId }) => media[names[mediaId]].beeps)) return;
    const heard = readBeeps(job.outputPath);
    let count = 0;
    for (const { mediaId, in: from, out, start, early } of parts) {
        const { info, firstSecond, beeps } = media[names[mediaId]];
        if (!beeps) continue;
        const [n, d = 1] = info.fps.split('/').map(Number);
        const [first, end] = [from * d / n, out * d / n];
        for (let second = Math.ceil(first); second + 0.1 <= end; second++) {
            count++;
            const at = start * den / num - early + second - first;
            const found = heard.find(beep => Math.abs(beep.at - at) < 0.05 && beep.second === (firstSecond + second) % 40);
            assert.ok(found, `${names[mediaId]}: beep ${second} should be at ${at}: ${JSON.stringify(heard)}`);
        }
    }
    assert.ok(count > 0 && heard.length <= count + parts.length);
}

const ORDERS = [
    [['disc', 20, 90], ['wide'], ['film', 10, 100], ['fast', 50, 151]],
    [['wide', 30, 95], ['turned', 0, 60], ['variable'], ['disc', 60, 160], ['dvd', 20, 80]],
    [['film'], ['fast', 100, 200], ['disc', 90, 170], ['disc', 10, 60], ['fast', 0, 75]],
    [['fast', 25, 125], ['dvd'], ['wide', 0, 61], ['film', 0, 31], ['variable', 90, 150]],
];

test('clips of every size, shape, rate and sound are joined in every order', async () => {
    await Promise.all(ORDERS.map(async (order) => {
        const joined = join(...order);
        check(await exportJoin(joined), joined);
    }));
});

test('the GPU gives the same, and the CPU takes over if it fails', async (t) => {
    if (!status.encoders.includes('NVENC H.264')) return t.skip('needs NVENC');
    const joined = join(...ORDERS[1]);
    const job = await exportJoin(joined, { encoder: 'gpu' });
    assert.equal(job.encoder, 'NVENC H.264');
    check(job, joined);
    breakEncoder('h264_nvenc');
    try {
        const again = await exportJoin(joined, { encoder: 'gpu' });
        assert.equal(again.encoder, 'CPU H.264');
        check(again, joined);
    } finally {
        breakEncoder();
    }
});

test('AI gives every clip its own size, and leaves large ones alone', async () => {
    for (const [order, look] of [[ORDERS[0], 'sharp'], [ORDERS[1], 'natural']]) {
        const joined = join(...order.map(([name, from = 0]) => [name, from, from + 30]));
        const before = server.spawned.length;
        const job = await exportJoin(joined, { upscale: true, upscaleMode: '2x', aiModel: 'recommended', look });
        const { width, height } = joined.project.output;
        check(job, joined, { width: width * 2, height: height * 2 });
        const enlarged = server.spawned.slice(before).filter(({ spawnargs }) => spawnargs.some(arg => /realesrgan/.test(arg))).length;
        assert.ok(enlarged > 0);
    }
    const large = join(['disc', 0, 20], ['dvd', 0, 20]); // 704x576, and the DVD is already 1024 wide
    const job = await exportJoin(large, { upscale: true, upscaleMode: '2x', aiModel: 'animation' });
    check(job, large, { width: large.project.output.width * 2, height: large.project.output.height * 2 });
});

test('filters, a fixed resolution and every format work with a join', async () => {
    const joined = join(['disc', 0, 50], ['wide', 0, 45], ['film', 0, 25]);
    const size = { width: 1280, height: 720 };
    check(await exportJoin(joined, { resolution: '1280x720', deinterlace: true, upscale: true, upscaleMode: 'denoise', sharpen: true }), joined, size);
    await Promise.all(['webm', 'mkv', 'avi', 'mov', 'flv', '3gp', 'mpeg', 'gif', 'mp3', 'wav', 'aac', 'flac'].map(async (format) => {
        const { outputPath } = await exportJoin(joined, { format, quality: 'low' });
        const { streams, format: { duration } } = probe(outputPath);
        const sound = ['mp3', 'wav', 'aac', 'flac'].includes(format);
        assert.equal(streams.length, sound || format === 'gif' ? 1 : 2, format);
        const seconds = P.duration(joined.project) / 1e6;
        if (format !== 'aac') assert.ok(Math.abs(duration - seconds) < 0.15, `${format}: ${duration} of ${seconds}`);
        if (['webm', 'mkv', 'avi', 'mov'].includes(format)) assert.equal(readFrames(outputPath).length, P.totalFrames(joined.project), format);
    }));
});

test('50 clips never need more than two programs, and end at the right time', async () => {
    const names = ['disc', 'wide', 'fast', 'film', 'dvd'];
    const joined = join(...Array.from({ length: 55 }, (_, i) => [names[i % 5], i, i + 7 + (i % 4)]));
    const before = server.spawned.length;
    const job = await exportJoin(joined);
    check(job, joined);
    assert.ok(server.spawned.slice(before).every(({ spawnargs }) => spawnargs.join(' ').length < 4000));
});

test('mixed colours look right, whatever the files say', async () => {
    const colour = [200, 60, 40];
    const make = (name, size, matrix, tags) => ffmpeg('-f', 'lavfi', '-i', `color=0x${Buffer.from(colour).toString('hex')}:s=${size}:r=25:d=1,format=gbrp`,
        '-vf', `scale=out_color_matrix=${matrix}:out_range=tv,format=yuv420p${tags ? `,setparams=colorspace=${tags}:color_primaries=${tags}:color_trc=${tags}` : ''}`, ...X264, '-crf', '4', file(name));
    make('sd.mp4', '640x480', 'bt601', null);
    make('hd.mp4', '1280x720', 'bt709', null);
    make('tagged.mp4', '640x480', 'bt709', 'bt709');
    make('old.mp4', '1280x720', 'bt601', 'smpte170m');
    for (const name of ['sd', 'hd', 'tagged', 'old']) media[name] = await open(file(`${name}.mp4`), { sound: false });
    for (const [first, ai] of [['sd'], ['hd'], ['sd', true]]) {
        const joined = join([first], ...['sd', 'hd', 'tagged', 'old'].filter(name => name !== first).map(name => [name]));
        const job = await exportJoin(joined, ai ? { upscale: true, upscaleMode: '2x', aiModel: 'animation' } : {});
        const { color_space: space, color_primaries: primaries, color_transfer: transfer } = probe(job.outputPath).streams[0];
        assert.deepEqual([space, primaries, transfer], first === 'hd' || ai ? ['bt709', 'bt709', 'bt709'] : ['smpte170m', 'smpte170m', 'smpte170m']);
        const { stdout } = spawnSync('ffmpeg', ['-v', 'error', '-i', job.outputPath, '-vf', `crop=2:2:iw/2:ih/2,scale=in_color_matrix=${space === 'bt709' ? 'bt709' : 'bt601'},format=rgb24`, '-f', 'rawvideo', '-']);
        assert.equal(stdout.length, 100 * 12);
        for (let i = 0; i < 100; i += 5) colour.forEach((value, c) => assert.ok(Math.abs(stdout[i * 12 + c] - value) <= 4, `${first}, frame ${i}: ${[...stdout.subarray(i * 12, i * 12 + 3)]}`));
    }
});

test('people see the same shape as before, also with bars', async () => {
    const joined = join(['disc', 0, 10], ['dvd', 0, 10], ['turned', 0, 10]);
    const { output } = joined.project;
    for (const name of ['dvd', 'turned', 'disc']) {
        const { width, height } = placeOf({ size: output }, media[name].map.source);
        const own = outputSize(media[name].map.source, 1, 'source').picture;
        assert.ok(Math.abs(width / height - own.width / own.height) < 0.02, name);
    }
    assert.ok(Math.abs(media.dvd.info.displayWidth / media.dvd.info.displayHeight - 16 / 9) < 0.01);
    assert.deepEqual([media.turned.info.displayWidth, media.turned.info.displayHeight], [640, 360]);
});

// ─── Ratio and picture ──────────────────────────────────────────────
const shaped = (joined, output) => ({ ...joined, project: P.pickOutput(joined.project, output).project });

/** Export and check against the size and places of project.js. target: see frameSize(). */
async function checkShaped(joined, target = {}, options = {}) {
    const size = P.frameSize(joined.project, target);
    assert.ok([size.width, size.height].every(side => side % 2 === 0), JSON.stringify(size));
    const job = await exportJoin(joined, { ...(target.resolution ? { resolution: target.resolution } : {}), ...options });
    check(job, joined, size);
    return { job, size };
}

test('every ratio and picture is exported as the page says, for cut, moved, rotated and joined clips', async () => {
    const cases = [];
    const sources = [[['disc', 20, 45], ['disc', 60, 75]], [['disc', 60, 80], ['disc', 10, 30]], [['turned', 0, 30]], [['dvd', 10, 40]], [['dvd', 0, 20], ['turned', 5, 25], ['disc', 0, 20]]];
    for (const ratio of Object.keys(P.RATIOS)) {
        for (const picture of P.PICTURES) cases.push([sources[cases.length % sources.length], { ratio, picture }]);
    }
    for (const [i, resolution] of ['1280x720', '1920x1080', '1280x720', '854x480', '1280x720', '1280x720'].entries()) {
        cases.push([sources[(i + 2) % 5], { ratio: ['9:16', '1:1', '2.35:1', '16:9', 'original', 'original'][i], picture: ['fill', 'stretch', 'fit', 'fill', 'fill', 'stretch'][i] }, { resolution }]);
    }
    const queue = [...cases];
    await Promise.all(Array.from({ length: 4 }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) {
            const [clips, output, target] = next;
            const joined = shaped(join(...clips), output);
            if (P.isJoin(joined.project) || P.isFramed(joined.project, target)) await checkShaped(joined, target);
        }
    }));
});

test('ratio and picture with AI and on the GPU', async () => {
    const ai = { upscale: true, upscaleMode: '2x', aiModel: 'recommended', look: 'natural' };
    await checkShaped(shaped(join(['disc', 10, 30]), { ratio: '9:16', picture: 'fill' }), { scale: 2 }, ai);
    await checkShaped(shaped(join(['turned', 0, 20]), { ratio: '1:1', picture: 'fit' }), { scale: 2 }, ai);
    await checkShaped(shaped(join(['dvd', 0, 15], ['disc', 0, 15]), { ratio: '2.35:1', picture: 'fill' }), { scale: 2, resolution: '1280x720' }, ai);
    const { job } = await checkShaped(shaped(join(['disc', 0, 25]), { ratio: '9:16', picture: 'stretch' }), {}, { encoder: 'gpu' });
    if (status.encoders.includes('NVENC H.264')) assert.equal(job.encoder, 'NVENC H.264');
    const { outputPath } = await exportJoin(shaped(join(['disc', 0, 25]), { ratio: '9:16', picture: 'fill' }), { format: 'gif' });
    const [gif] = probe(outputPath).streams;
    assert.deepEqual([gif.width, gif.height % 2], [480, 0]);
});

test('a ratio that changes nothing keeps the old way, and sound has none', async () => {
    const whole = join(['disc']);
    const before = server.spawned.length;
    for (const output of [{ picture: 'fill' }, { ratio: 'original', picture: 'stretch' }]) await exportJoin(shaped(whole, output));
    await exportJoin(shaped(whole, { ratio: '9:16' }), { format: 'mp3' });
    assert.ok(server.spawned.slice(before).every(({ spawnargs }) => !spawnargs.includes('rawvideo')));
    const same = join(['turned']);
    assert.equal(P.isFramed(shaped(same, { ratio: '16:9' }).project), false); // it already is 16:9
});

test('the picture before and after upscaling has the chosen shape', async () => {
    const { info, id } = media.turned;
    for (const picture of P.PICTURES) {
        const { width, height } = P.frameSize(shaped(join(['turned']), { ratio: '9:16', picture }).project, { scale: 2 });
        const res = await fetch(`${server.base}/api/compare`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, at: 1, upscaleMode: '2x', aiModel: 'recommended', look: 'natural', joinSize: `${width}x${height}`, picture }) });
        const { key, error, to } = JSON.parse((await res.text()).trim().split('\n').at(-1));
        assert.equal(error, undefined);
        assert.deepEqual(to, { width, height });
        for (const side of ['before', 'after']) {
            const name = file(`${picture}-${side}.jpg`);
            fs.writeFileSync(name, Buffer.from(await (await fetch(`${server.base}/api/compare/${id}/${side}?key=${encodeURIComponent(key)}`)).arrayBuffer()));
            const [found] = probe(name).streams;
            assert.ok(Math.abs(found.width / found.height - width / height) < 0.01, `${side}: ${found.width}x${found.height}`);
            const at = P.place(found, info, picture);
            if (picture !== 'fill') assert.deepEqual(readFrames(name, null, `${at.width}:${at.height}:${at.x}:${at.y}`), [media.turned.shown[25]], `${picture} ${side}`);
        }
    }
});

test('a join that cannot be made is refused with a clear message', async () => {
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=1', '-vf', 'format=yuv420p10le,setparams=colorspace=bt2020nc:color_primaries=bt2020:color_trc=smpte2084',
        '-c:v', 'libx265', '-x265-params', 'log-level=error:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc', file('hdr.mp4'));
    media.hdr = await open(file('hdr.mp4'), { sound: false });
    const hdr = join(['disc', 0, 10], ['hdr']);
    await assert.rejects(server.convert(media.disc.id, { ...hdr, newJob: true }), /hdr is an HDR video/);
    const lie = structuredClone(hdr.project); // the page is not trusted
    for (const entry of lie.media) entry.hdr = false;
    await assert.rejects(server.convert(media.disc.id, { project: lie, files: hdr.files, newJob: true }), /HDR/);

    await assert.rejects(exportJoin(shaped(join(['hdr']), { ratio: '1:1' })), /cannot crop it or change its ratio/);
    const alone = join(['hdr']);
    await assert.rejects(exportJoin({ ...alone, project: P.setCrop(alone.project, P.mainLayer(alone.project).items[0].id, { crop: { x: 0, y: 0, width: 200, height: 200 }, turn: 0 }).project }), /cannot crop it/);
    const huge = structuredClone(shaped(join(['turned']), { ratio: '9:16' }).project);
    Object.assign(huge.media[0], { displayWidth: 16000, displayHeight: 9000 });
    assert.match(P.exportProblem(huge), /too large\. Choose a Resolution/);

    const joined = join(['disc', 0, 10], ['fast', 0, 10]);
    await assert.rejects(server.convert(media.disc.id, { project: joined.project, newJob: true }), /disc was moved or deleted/);
    fs.copyFileSync(file('fast.mp4'), file('leaving.mp4'));
    media.leaving = await open(file('leaving.mp4'));
    const gone = join(['disc', 0, 10], ['leaving', 0, 10]);
    fs.rmSync(file('leaving.mp4'));
    await assert.rejects(server.convert(media.disc.id, { ...gone, newJob: true }), /leaving was moved or deleted/);
});
