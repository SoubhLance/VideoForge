/** What a release needs: programs that Windows does not start, files that only look like videos, and licenses. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer, root } = require('./helpers');
const processes = require('../processes');
const childProcess = require('child_process');
const { isFileList } = require('../security');

const windows = { skip: process.platform !== 'win32' && 'only on Windows' };
let server;
before(async () => { server = await startServer(); });
after(() => server.close());

/** Start a program both ways. Resolves to the two errors. */
const startBoth = (program) => Promise.all([
    new Promise(resolve => childProcess.spawn(program, ['-h'], { windowsHide: true }).on('error', resolve)),
    new Promise(resolve => childProcess.execFile(program, ['-h'], { windowsHide: true }, resolve)),
]);

test('a missing or damaged program is named in plain words, and the reason is forgotten when it works', async () => {
    const dir = fs.mkdtempSync(path.join(root, 'tools-'));
    for (const err of await startBoth(path.join(dir, 'ffprobe.exe'))) assert.match(err.message, /^FFprobe \(ffprobe\.exe\) is missing\..*Install VideoForge again/);
    assert.match(processes.problemOf('ffprobe'), /is missing/);
    assert.equal((await server.api('/api/ai-status')).blocked.ffmpeg, processes.problemOf('ffprobe'));
    await new Promise(resolve => childProcess.execFile('ffprobe', ['-version'], { windowsHide: true }, resolve));
    assert.equal(processes.problemOf('ffprobe'), null);
});

test('no start error is thrown or shown as "spawn UNKNOWN"', windows, async () => {
    const file = path.join(fs.mkdtempSync(path.join(root, 'tools-')), 'ffmpeg.exe');
    fs.writeFileSync(file, 'this is no program');
    for (const err of await startBoth(file)) {
        assert.match(err.message, /^(FFmpeg \(ffmpeg\.exe\) is damaged|Windows blocked FFmpeg \(ffmpeg\.exe\))\./);
        assert.doesNotMatch(err.message, /spawn|UNKNOWN/);
        assert.equal(processes.findProblem(`Reading the video failed: ${err.message}`), err.message);
    }
    await new Promise(resolve => childProcess.execFile('ffmpeg', ['-version'], { windowsHide: true }, resolve));
});

test('what Windows blocks is named, and nobody is told to turn the protection off', windows, () => {
    for (const [program, name] of [['C:\\x\\ffmpeg.exe', 'FFmpeg'], ['ffprobe', 'FFprobe'], ['C:\\x\\realesrgan-ncnn-vulkan.exe', 'Real-ESRGAN']]) {
        for (const code of ['UNKNOWN', 'EACCES', 'EPERM', 0xC0E90002]) {
            const text = processes.startProblem(program, code);
            assert.ok(text.startsWith(`Windows blocked ${name} (`), text);
            assert.match(text, /leave the protection on/);
        }
    }
    assert.equal(processes.startProblem('powershell', 'UNKNOWN'), null);
    assert.equal(processes.startProblem('ffmpeg', 'EMFILE'), null);
});

test('a video that is really a list of other files is refused', async () => {
    const write = (name, data) => { const file = path.join(root, name); fs.writeFileSync(file, data); return file; };
    const list = '<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><BaseURL>//computer/share/x.mp4</BaseURL></MPD>';
    const tag = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 1, 2]); // 130 bytes follow
    const lists = [list, `${' '.repeat(5000)}${list}`, Buffer.concat([tag, Buffer.alloc(130), Buffer.from(list)]), '#EXTM3U\nx.ts', '\ufeff#EXTM3U\n', "ffconcat version 1.0\nfile 'x.ts'", 'v=0\no=- 0 0 IN IP4 127.0.0.1'];
    for (const [i, data] of lists.entries()) {
        const file = write(`list${i}.mp4`, data);
        assert.equal(isFileList(file), true, `list ${i}`);
        assert.throws(() => server.app.importFile(file), /points to other files/);
    }
    const before = fs.readdirSync(path.join(server.workDir, 'uploads')).length;
    assert.equal(await server.upload(path.join(root, 'list0.mp4')), undefined);
    assert.equal(fs.readdirSync(path.join(server.workDir, 'uploads')).length, before);
    assert.equal(isFileList(server.makeClip({ seconds: 1 })), false);
    assert.equal(isFileList(write('empty.mp4', '')), false);
});

test('the debug runtime of Microsoft, which may not be passed on, stays out of the builds', () => {
    const { filter } = require('../package.json').build.extraResources.find(({ from }) => from === 'tools');
    assert.deepEqual(filter.filter(name => name.startsWith('vcomp')), ['vcomp140.dll']);
    assert.ok(!filter.some(name => /^\*|dll\*|\*\.dll/.test(name)));
});

test('Licenses has every part of the app, and the packages that are really used', async () => {
    const { TARGET, shippedPackages, make } = require('../make-licenses');
    assert.equal(fs.readFileSync(TARGET, 'utf8').replace(/\r\n/g, '\n'), make(), 'run "npm run licenses"');
    const shown = await (await fetch(`${server.base}/api/licenses`)).text();
    for (const { name, version } of shippedPackages()) assert.ok(shown.includes(`${name} ${version} (`), name);
    const { version } = require('../ai-tools').FFMPEG;
    for (const text of [`https://ffmpeg.org/releases/ffmpeg-${version}.tar.xz`, 'ncnn by Tencent', 'libwebp', 'glslang', 'vcomp140.dll', 'Electron contributors']) assert.ok(shown.includes(text), text);
    for (const [, { name }] of Object.entries(require('../public/fonts').FONTS)) assert.ok(shown.includes(name), name);
});
