/**
 * Import in place, preview, encoder choice and picture shape,
 * with the real server and FFmpeg. NVENC checks need an NVIDIA GPU.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { startServer, probe, isRunning, root, breakEncoder, breakPreview, breakPacketTime } = require('./helpers');
const { chooseEncoders } = require('../encoders');

let server, encoders;
before(async () => {
    server = await startServer();
    encoders = (await server.ready()).encoders;
});
after(() => server.close());

const ffmpeg = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
const make = (name, ...args) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    ffmpeg(...args, file);
    return file;
};
async function exportFile(file, options) {
    const { id } = server.app.importFile(file);
    await server.convert(id, options);
    const job = await server.waitFor(id, ['done', 'error']);
    assert.equal(job.status, 'done', job.error);
    return { job, video: probe(job.outputPath).streams.find(s => s.codec_type === 'video') };
}

// ─── The source file is never touched ───────────────────────────────
const fingerprint = (file) => ({
    hash: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    modified: fs.statSync(file).mtimeMs,
    folder: fs.readdirSync(path.dirname(file)),
});

test('import, preview, export, cancel and cleanup leave the source untouched', async () => {
    const source = make('my videos/holiday.avi', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=20', '-c:v', 'mpeg4', '-q:v', '5');
    const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
    fs.utimesSync(source, longAgo, longAgo); // older than the cleanup limit
    const original = fingerprint(source);

    const { id, originalName, size } = server.app.importFile(source);
    assert.equal(originalName, 'holiday.avi');
    assert.equal(size, fs.statSync(source).size);
    assert.deepEqual(fs.readdirSync(path.join(server.workDir, 'uploads')), []); // no copy
    assert.equal((await server.api(`/api/probe/${id}`)).preview, 'stream');
    assert.equal((await fetch(`${server.base}/api/preview/${id}`)).status, 200);

    // Export into the source's own folder, with the source's own name and type
    const folder = path.dirname(source);
    await server.convert(id, { format: 'avi', quality: 'low', outputName: 'holiday', outputDir: folder });
    const job = await server.waitFor(id, ['done', 'error']);
    assert.equal(job.outputFileName, 'holiday_1.avi');
    fs.unlinkSync(job.outputPath);

    await server.convert(id, { format: 'webm', quality: 'high' });
    await server.waitFor(id, ['converting']);
    await server.api(`/api/cancel/${id}`, {});
    await server.convert(id, { format: 'mp4', quality: 'low', outputName: 'holiday' });
    await server.waitFor(id, ['done', 'error']);
    server.app.cleanupOldFiles();
    await server.api('/api/clear-cache', {});

    assert.deepEqual(fingerprint(source), original);
});

test('import refuses folders, missing files, other types and the work folder', () => {
    const inWork = path.join(server.workDir, 'uploads', 'mine.mp4');
    fs.writeFileSync(inWork, 'x');
    assert.throws(() => server.app.importFile(inWork), /temporary folder/);
    assert.throws(() => server.app.importFile(path.join(root, 'none.mp4')), /not found/);
    assert.throws(() => server.app.importFile(__filename), /Unsupported/);
    assert.throws(() => server.app.importFile('clip.mp4'), /Invalid/);
    const folder = path.join(root, 'folder.mp4');
    fs.mkdirSync(folder);
    assert.throws(() => server.app.importFile(folder), /not found/);
});

test('exporting a source that was moved gives a clear error', async () => {
    const file = make('gone.avi', '-f', 'lavfi', '-i', 'color=s=64x64:d=0.2');
    const { id } = server.app.importFile(file);
    fs.unlinkSync(file);
    await assert.rejects(server.convert(id, {}), /moved or deleted/);
});

// ─── Preview ────────────────────────────────────────────────────────
const TINY = ['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=2'];
const X264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
for (const [name, args, expected] of [
    ['a.mp4', X264, 'direct'],
    ['b.mkv', X264, 'direct'],
    ['c.mov', X264, 'direct'],
    ['d.webm', ['-c:v', 'libvpx'], 'direct'],
    ['e.mp4', ['-c:v', 'mpeg4'], 'stream'], // right container, wrong codec
    ['f.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p10le'], 'stream'],
    ['g.avi', X264, 'stream'],
    ['h.mpg', ['-r', '25', '-c:v', 'mpeg2video'], 'stream'],
]) {
    test(`preview of ${name} is ${expected}`, async () => {
        const { id } = server.app.importFile(make(name, ...TINY, ...args));
        assert.equal((await server.api(`/api/probe/${id}`)).preview, expected);
    });
}

test('direct preview serves parts of the original', async () => {
    const file = path.join(root, 'a.mp4');
    const { id } = server.app.importFile(file);
    await server.api(`/api/probe/${id}`);
    const res = await fetch(`${server.base}/api/stream/${id}`, { headers: { Range: 'bytes=10-19' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), fs.readFileSync(file).subarray(10, 20));
});

/** Read a preview stream, whole or only its start, into a file. */
async function readPreview(id, from, name) {
    const res = await fetch(`${server.base}/api/preview/${id}?from=${from}`);
    assert.equal(res.status, 200);
    const file = path.join(root, name);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const { streams } = probe(file);
    return { file, video: streams.find(s => s.codec_type === 'video'), audio: streams.find(s => s.codec_type === 'audio') };
}
// Windows gives the number of an ended process to a new one, so the number alone is not enough
const previewProcesses = () => server.spawned.filter(p => p.spawnargs.includes('pipe:1') && p.exitCode === null && p.signalCode === null && isRunning(p.pid));
async function until(check) {
    for (const end = Date.now() + 10000; !check();) {
        assert.ok(Date.now() < end, `still waiting for ${check}`);
        await new Promise(r => setTimeout(r, 20));
    }
}

test('the preview starts anywhere, with square pixels and sound of the same length', async () => {
    const source = make('vcd.mpg', '-f', 'lavfi', '-i', 'testsrc2=s=352x288:r=25:d=20', '-f', 'lavfi', '-i', 'sine=d=20:r=44100',
        '-vf', 'setsar=178/163', '-c:v', 'mpeg1video', '-c:a', 'mp2');
    const { id } = server.app.importFile(source);
    for (const [from, seconds] of [[0, 20], [12, 8], [12, 8]]) {
        const { video, audio } = await readPreview(id, from, 'part.mp4');
        assert.equal(video.codec_name, 'h264');
        assert.equal(video.sample_aspect_ratio, '1:1');
        assert.ok(Math.abs(video.width / video.height - 4 / 3) < 0.02, `${video.width}x${video.height}`);
        for (const { start_time, duration } of [video, audio]) {
            assert.ok(Math.abs(start_time) < 0.1, `from ${from} starts at ${start_time}`);
            assert.ok(Math.abs(duration - seconds) < 0.4, `from ${from} lasts ${duration}`);
        }
    }
    // The sound starts together with the picture, not only the track: no silence in front
    const { file } = await readPreview(id, 12, 'part.mp4');
    const { stderr } = spawnSync('ffmpeg', ['-i', file, '-t', '2', '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { encoding: 'utf8' });
    assert.ok(Number(stderr.match(/mean_volume: (-?[\d.]+)/)[1]) > -40, stderr);
    for (const from of ['-1', 'x', 'Infinity']) assert.equal((await fetch(`${server.base}/api/preview/${id}?from=${from}`)).status, 400);
    assert.deepEqual(fs.readdirSync(path.join(server.workDir, 'temp')).filter(name => name.includes('preview')), []); // nothing saved
});

test('a preview that Windows blocks says so, and a bad file does not', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 2 }));
    const preview = () => fetch(`${server.base}/api/preview/${id}?from=0`);
    const endWith = code => (spawn, options) => spawn(process.execPath, ['-e', `process.exit(${code})`], options);
    const blocked = {
        'an error at once': () => { throw Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }); },
        'an error event': (spawn, options) => spawn(path.join(root, 'missing.exe'), [], options),
        ...(process.platform === 'win32' && { 'Smart App Control': endWith(0xC0E90002), 'a blocked DLL': endWith(0xC0000135) }),
    };
    try {
        for (const [name, start] of Object.entries(blocked)) {
            breakPreview(start);
            const res = await preview();
            assert.equal(res.status, 503, name);
            assert.equal((await res.json()).blocked, process.platform === 'win32', name);
        }
        breakPreview(endWith(1)); // FFmpeg ran, but could not read the file
        const res = await preview();
        assert.equal(res.status, 200);
        assert.equal((await res.arrayBuffer()).byteLength, 0);
    } finally {
        breakPreview(null);
    }
    assert.ok((await (await preview()).arrayBuffer()).byteLength > 1000); // works again
});

test('a new seek or a closed player stops the old FFmpeg', async () => {
    const { id } = server.app.importFile(make('long.avi', '-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=25:d=120', '-c:v', 'mpeg4', '-q:v', '5'));
    const open = async (from) => {
        const controller = new AbortController();
        const res = await fetch(`${server.base}/api/preview/${id}?from=${from}`, { signal: controller.signal });
        const reader = res.body.getReader();
        await reader.read();
        return controller;
    };
    await open(0);
    assert.equal(previewProcesses().length, 1);
    const second = await open(60);
    await until(() => previewProcesses().length === 1); // the first one is gone
    second.abort();
    await until(() => previewProcesses().length === 0);
});

test('timeline frames are small pictures', async () => {
    // Many MP4 files have a key frame only every 10 seconds
    const oneKeyFrame = make('one key frame.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=10', '-c:v', 'libx264', '-g', '250', '-sc_threshold', '0', '-pix_fmt', 'yuv420p');
    let id;
    for (const file of [oneKeyFrame, server.makeClip({ seconds: 20 })]) {
        ({ id } = server.app.importFile(file));
        for (const index of [0, 6, 11]) {
            const res = await fetch(`${server.base}/api/frame/${id}/${index}`);
            assert.equal(res.headers.get('content-type'), 'image/jpeg', `${file} ${index}`);
            assert.deepEqual([...new Uint8Array(await res.arrayBuffer())].slice(0, 2), [0xff, 0xd8]);
        }
    }
    for (const index of [-1, 12, 'x']) assert.equal((await fetch(`${server.base}/api/frame/${id}/${index}`)).status, 404);
});

test('a disc with 25 pictures per second does not say 50', async () => {
    // Two fields per picture: r_frame_rate says 50, avg_frame_rate says 25
    const file = make('fields.mkv', '-f', 'lavfi', '-i', 'testsrc2=s=352x288:r=50:d=4', '-vf', 'interlace', '-c:v', 'libx264', '-flags', '+ildct+ilme', '-x264-params', 'tff=1');
    const { fps } = (await server.api(`/api/probe/${server.app.importFile(file).id}`)).video;
    assert.equal(fps, '25');
    const { pickFrameRate, describeSource } = require('../ai-upscaler');
    const vcd = { codec_type: 'video', codec_name: 'mpeg1video', width: 352, height: 288, r_frame_rate: '50/1', avg_frame_rate: '25/1' };
    assert.equal(pickFrameRate(vcd), '25/1');
    assert.equal(describeSource({ streams: [vcd], format: { duration: 10, format_name: 'mpeg' } }).fps, '25/1'); // AI export, estimate and preview
});

test('one file can be exported several times at once', async () => {
    const { id } = server.app.importFile(server.makeClip({ seconds: 2 }));
    const started = await Promise.all([1, 2, 3].map(() => server.convert(id, { newJob: true, outputName: 'same' })));
    assert.equal(new Set([id, ...started.map(s => s.id)]).size, 4);
    const names = [];
    for (const { id: jobId } of started) names.push((await server.waitFor(jobId, ['done'])).outputFileName);
    assert.equal(new Set(names).size, 3);
    await server.api('/api/clear-cache', { keep: id });
    assert.equal((await server.api(`/api/probe/${id}`)).preview, 'stream'); // the open file still works
});

// ─── Discs with a damaged clock ─────────────────────────────────────
/** 12 seconds. The picture turns white and a beep starts at 2, 6 and 10 seconds, for one second. */
const flashes = (name) => make(name, '-f', 'lavfi', '-i', "color=black:s=352x288:r=25:d=12,drawbox=color=white:t=fill:enable='eq(mod(floor(t),4),2)'",
    '-f', 'lavfi', '-i', "sine=f=1000:r=44100:d=12,volume='eq(mod(floor(t),4),2)':eval=frame", '-c:v', 'mpeg1video', '-b:v', '1150k', '-g', '12', '-c:a', 'mp2', '-f', 'vcd');
const EXPORTS = [['mp4', 'cpu'], ['mp4', 'gpu'], ['mkv', 'cpu'], ['mkv', 'gpu'], ['mp3', 'cpu']];
const argsOf = (format) => server.spawned.findLast(p => p.spawnargs.at(-1).endsWith(`.part.${format}`)).spawnargs;

test('a disc with wrong times keeps its length and stays in sync', async () => {
    const file = flashes('jumps.dat');
    const data = fs.readFileSync(file);
    for (const [stream, from, time] of [[0xE0, 0.3, 4200], [0xE0, 0.55, 31], [0xC0, 0.35, 20000], [0xC0, 0.6, 26]]) breakPacketTime(data, stream, from, time);
    fs.writeFileSync(file, data);

    for (const [format, encoder] of EXPORTS) {
        const { job } = await exportFile(file, { format, encoder, outputName: `jumps-${encoder}` });
        const label = `${format} ${encoder}`;
        assert.ok(Math.abs(probe(job.outputPath).format.duration - 12) < 0.2, `${label} lasts ${probe(job.outputPath).format.duration}`);
        const { stderr } = spawnSync('ffmpeg', ['-i', job.outputPath, '-vf', 'blackdetect=d=0.1:pix_th=0.5', '-af', 'silencedetect=n=-30dB:d=0.1', '-f', 'null', '-'], { encoding: 'utf8' });
        const beeps = [...stderr.matchAll(/silence_end: ([\d.]+)/g)].map(m => Number(m[1]));
        const white = [...stderr.matchAll(/black_end:([\d.]+)/g)].map(m => Number(m[1]));
        for (const [i, at] of [2, 6, 10].entries()) {
            assert.ok(Math.abs(beeps[i] - at) < 0.1, `${label}: beeps at ${beeps}`);
            if (format !== 'mp3') assert.ok(Math.abs(white[i] - at) < 0.1, `${label}: white at ${white}`);
        }
    }
});

test('a good disc gets no extra options, only its missing colour tags', async () => {
    const file = flashes('good.dat');
    for (const [format, encoder] of EXPORTS) {
        await exportFile(file, { format, encoder, outputName: 'good' });
        const args = argsOf(format);
        const filters = args.flatMap((arg, i) => (arg === '-vf' ? [args[i + 1]] : []));
        assert.deepEqual(filters, format === 'mp3' ? [] : ['setparams=color_primaries=bt470bg:color_trc=smpte170m:colorspace=bt470bg']);
        for (const option of ['-copyts', '-af', '-filter:v', '-max_error_rate', '-drop_changed:a']) assert.ok(!args.includes(option), args.join(' '));
    }
});

// ─── Encoder choice ─────────────────────────────────────────────────
test('H.264 up to 4096, HEVC above, CPU last', () => {
    const all = ['h264_nvenc', 'hevc_nvenc'];
    assert.deepEqual(chooseEncoders('mp4', 1920, all), ['h264_nvenc', 'libx264']);
    assert.deepEqual(chooseEncoders('mp4', 4096, all), ['h264_nvenc', 'libx264']);
    assert.deepEqual(chooseEncoders('mp4', 4098, all), ['hevc_nvenc', 'libx264']);
    assert.deepEqual(chooseEncoders('avi', 4098, all), ['libx264']); // AVI has no HEVC
    assert.deepEqual(chooseEncoders('mp4', 9000, all), ['libx264']);
    assert.deepEqual(chooseEncoders('mp4', 1920, []), ['libx264']);
});

test('exports report the encoder that was used', async (t) => {
    if (!encoders.length) return t.skip('no NVENC on this PC');
    const hd = await exportFile(make('hd.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:d=0.5', ...X264), {});
    assert.equal(hd.job.encoder, 'NVENC H.264');
    assert.equal(hd.video.codec_name, 'h264');
    const tall = await exportFile(make('tall.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=1080x4320:d=0.2', ...X264), {});
    assert.equal(tall.job.encoder, 'NVENC HEVC');
    assert.equal(tall.video.codec_name, 'hevc');
    // Too small for NVENC, so the first try really fails
    const tiny = await exportFile(make('tiny.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=64x64:d=0.5', ...X264), {});
    assert.equal(tiny.job.encoder, 'CPU H.264');
});

test('a failing GPU encode falls back to the CPU', async (t) => {
    if (!encoders.length) return t.skip('no NVENC on this PC');
    breakEncoder('h264_nvenc');
    const { job } = await exportFile(server.makeClip({ seconds: 2 }), {});
    breakEncoder(null);
    assert.equal(job.encoder, 'CPU H.264');
});

test('10-bit 4:4:4 sources export as normal 8-bit video', async () => {
    const file = make('deep.mkv', ...TINY, '-c:v', 'ffv1', '-pix_fmt', 'yuv444p10le');
    assert.equal((await exportFile(file, {})).video.pix_fmt, 'yuv420p');
});

// ─── Picture shape ──────────────────────────────────────────────────
const brightness = (file, x) =>
    ffmpeg('-i', file, '-frames:v', '1', '-vf', `crop=2:2:${x}:540,format=gray`, '-f', 'rawvideo', '-')[0];

for (const [name, sar, whiteFrom] of [['16:9', '64/45', 0], ['4:3', '16/15', 240]]) {
    test(`a ${name} PAL DVD keeps its shape at 1080p`, async () => {
        const dvd = make(`dvd-${whiteFrom}.mpg`, '-f', 'lavfi', '-i', `color=white:s=720x576:r=25:d=0.4,setsar=${sar}`, '-c:v', 'mpeg2video');
        const { job, video } = await exportFile(dvd, { resolution: '1920x1080' });
        assert.deepEqual([video.width, video.height, video.sample_aspect_ratio], [1920, 1080, '1:1']);
        assert.ok(brightness(job.outputPath, whiteFrom + 8) > 200);
        assert.ok(brightness(job.outputPath, 1910 - whiteFrom) > 200);
        if (whiteFrom) assert.ok(brightness(job.outputPath, whiteFrom - 8) < 40); // black bar
    });
}

test('GIFs of DVD video keep their shape', async () => {
    const { video } = await exportFile(path.join(root, 'dvd-0.mpg'), { format: 'gif' });
    assert.deepEqual([video.width, video.height], [480, 270]);
});

// ─── Colours ────────────────────────────────────────────────────────
const tagsOf = ({ color_primaries: primaries, color_transfer: transfer, color_space: space }) => [primaries, transfer, space];
const PAL = ['bt470bg', 'smpte170m', 'bt470bg'];
const NTSC = ['smpte170m', 'smpte170m', 'smpte170m'];
const HD = ['bt709', 'bt709', 'bt709'];
const NONE = [undefined, undefined, undefined];
const pictureHash = (...input) => String(ffmpeg(...input, '-map', '0:v', '-f', 'md5', '-'));
const bars = (size, rate, seconds = 0.4) => ['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=${rate}:d=${seconds}`, '-vf', 'scale=out_color_matrix=bt601,format=yuv420p,setparams=colorspace=unknown'];

for (const [name, tags, input] of [
    ['VCD, PAL', PAL, [...bars('352x288', 25), '-c:v', 'mpeg1video']],
    ['DVD, NTSC', NTSC, [...bars('720x480', '30000/1001'), '-c:v', 'mpeg2video']],
    ['other size, 25 fps', PAL, [...bars('640x360', 25), '-c:v', 'mpeg4']],
]) {
    test(`an export without colour tags gets them, and the same picture: ${name}`, async () => {
        const file = make(`untagged-${name.replace(/\W/g, '')}.avi`, ...input);
        assert.deepEqual(tagsOf(probe(file).streams[0]), NONE);
        const plain = make('plain.mp4', '-i', file, '-c:v', 'libx264', '-crf', '23', '-preset', 'fast', '-pix_fmt', 'yuv420p');
        const { job, video } = await exportFile(file, { encoder: 'cpu' });
        assert.deepEqual(tagsOf(video), tags);
        assert.equal(pictureHash('-i', job.outputPath), pictureHash('-i', plain));
        for (const format of ['mkv', 'webm', 'mpeg']) assert.deepEqual(tagsOf((await exportFile(file, { format, encoder: 'cpu' })).video), tags, format);
        assert.deepEqual(tagsOf((await exportFile(file, { resolution: '854x480' })).video), tags);
    });
}

test('SD without colour tags keeps its colours when it becomes HD', async () => {
    const colours = [[200, 40, 40], [40, 200, 40], [40, 40, 200], [224, 172, 140], [128, 128, 128]];
    for (const [i, colour] of colours.entries()) {
        const hex = Buffer.from(colour).toString('hex');
        const file = make(`colour-${i}.mpg`, '-f', 'lavfi', '-i', `color=0x${hex}:s=720x576:r=25:d=0.2,format=rgb24`, '-vf', 'scale=out_color_matrix=bt601,format=yuv420p,setparams=colorspace=unknown', '-c:v', 'mpeg2video', '-q:v', '2');
        const { job, video } = await exportFile(file, { resolution: '1920x1080', encoder: 'cpu', quality: 'high' });
        assert.deepEqual(tagsOf(video), HD);
        const shown = [...ffmpeg('-i', job.outputPath, '-frames:v', '1', '-vf', 'crop=2:2,scale=in_color_matrix=bt709,format=rgb24', '-f', 'rawvideo', '-').subarray(0, 3)];
        assert.ok(shown.every((value, k) => Math.abs(value - colour[k]) <= 5), `${colour} became ${shown}`);
    }
});

test('colour tags of the source stay, and HD without tags gets none', async () => {
    const tagged = make('tagged.mpg', ...bars('720x576', 25), '-c:v', 'mpeg2video', '-color_primaries', 'bt470bg', '-color_trc', 'gamma28', '-colorspace', 'bt470bg');
    const before = tagsOf(probe(tagged).streams[0]);
    assert.notDeepEqual(before, NONE);
    assert.deepEqual(tagsOf((await exportFile(tagged, { encoder: 'cpu' })).video), before);
    const hd = make('untagged-hd.mp4', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=25:d=0.4', ...X264);
    assert.deepEqual(tagsOf((await exportFile(hd, { encoder: 'cpu' })).video), NONE);
});
