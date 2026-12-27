/** What the installer does with the exports of v1.0, with the real script. */
require('./guard');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videoforge-move-'));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const options = { concurrency: true, skip: process.platform !== 'win32' && 'Windows only' };
const script = path.join(__dirname, '..', 'build', 'move-exports.ps1');
let count = 0;

/** Writes files, given as { path: content }, and returns the folders of one case. */
function setUp(old, videos = {}, exportFolder) {
    const dir = path.join(root, `${++count}`);
    const oldDir = path.join(dir, "Old Apps & 'more' [1]", 'VideoForge');
    const exportDir = exportFolder ? path.join(oldDir, exportFolder) : path.join(dir, 'Vidéos', 'VideoForge');
    for (const [base, files] of [[path.join(oldDir, 'outputs'), old], [exportDir, videos]]) {
        for (const [name, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(base, name)), { recursive: true });
            fs.writeFileSync(path.join(base, name), content);
        }
    }
    return { dir, oldDir, exportDir, outputs: path.join(oldDir, 'outputs') };
}

async function move({ oldDir, exportDir }, installDir = oldDir) {
    const run = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, oldDir, exportDir, installDir]);
    let stdout = '';
    run.stdout.on('data', (data) => { stdout += data; });
    return { status: await new Promise(resolve => run.once('close', resolve)), stdout };
}

/** { path: content } of every file in a folder. */
function read(dir) {
    if (!fs.existsSync(dir)) return {};
    return Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map((f) => {
        const file = path.join(f.parentPath, f.name);
        return [path.relative(dir, file).replaceAll('\\', '/'), fs.readFileSync(file, 'utf8')];
    }));
}

test('exports of v1.0 move to the Videos folder and nothing is overwritten', options, async () => {
    const place = setUp(
        { 'a.mp4': 'old a', 'b.mp4': 'old b', 'clip [1] é.mkv': 'c', 'no ending': 'd', 'trip/a.mp4': 'e', 'x.tar.gz': 'f' },
        { 'a.mp4': 'new a', 'a_1.mp4': 'new a1', 'b.mp4': 'new b' });
    fs.mkdirSync(path.join(place.dir, 'other disk'));
    fs.writeFileSync(path.join(place.dir, 'other disk', 'linked.mp4'), 'g');
    fs.symlinkSync(path.join(place.dir, 'other disk'), path.join(place.outputs, 'link'), 'junction');

    const { status, stdout } = await move(place);
    assert.equal(status, 0, stdout);
    assert.deepEqual(read(place.exportDir), {
        'a.mp4': 'new a', 'a_1.mp4': 'new a1', 'a_2.mp4': 'old a', 'b.mp4': 'new b', 'b_1.mp4': 'old b',
        'clip [1] é.mkv': 'c', 'no ending': 'd', 'trip/a.mp4': 'e', 'x.tar.gz': 'f', 'link/linked.mp4': 'g',
    });
    assert.deepEqual(read(place.outputs), {});
    assert.equal((await move(place)).status, 0); // an empty folder is fine
});

test('a file that cannot be moved stops the installation and is kept', options, async () => {
    const place = setUp({ 'a.mp4': 'a', 'b.mp4': 'b' });
    const lock = spawn('powershell', ['-NoProfile', '-Command', `$f = [IO.File]::Open($env:LOCKED, 'Open', 'Read', 'Read'); 'locked'; [Console]::In.ReadLine()`],
        { env: { ...process.env, LOCKED: path.join(place.outputs, 'b.mp4') }, stdio: ['pipe', 'pipe', 'ignore'] });
    await new Promise(resolve => lock.stdout.once('data', resolve));
    assert.equal((await move(place)).status, 1);
    assert.deepEqual({ ...read(place.outputs), ...read(place.exportDir) }, { 'a.mp4': 'a', 'b.mp4': 'b' });

    lock.stdin.end('\n');
    await new Promise(resolve => lock.once('close', resolve));
    assert.equal((await move(place)).status, 0); // Retry
    assert.deepEqual(read(place.exportDir), { 'a.mp4': 'a', 'b.mp4': 'b' });
});

test('nothing moves while the old version runs, or into a folder that gets removed', options, async () => {
    const running = setUp({ 'a.mp4': 'a' });
    const exe = path.join(running.oldDir, 'VideoForge.exe');
    fs.copyFileSync(process.execPath, exe);
    const app = spawn(exe, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((resolve, reject) => { app.stdout.once('data', resolve); app.once('error', reject); });
    const inOld = setUp({ 'a.mp4': 'a' }, {}, 'exports');
    const inNew = setUp({ 'a.mp4': 'a' });
    try {
        const cases = [[running], [inOld], [inNew, path.dirname(inNew.exportDir)], [inNew, `${inNew.exportDir}\\`]];
        await Promise.all(cases.map(async ([place, installDir]) => {
            const { status, stdout } = await move(place, installDir);
            assert.equal(status, 1, stdout);
            assert.deepEqual(read(place.outputs), { 'a.mp4': 'a' });
        }));
    } finally {
        app.kill();
        await new Promise(resolve => app.once('close', resolve));
    }
});
