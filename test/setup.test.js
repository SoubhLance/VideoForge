/** setup-tools.js against a small local download. Nothing comes from the internet. */
require('./guard');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EXE_NAME, DOWNLOADS, FFMPEG, findModelDir } = require('../ai-tools');
const { install, installFFmpeg, missingFiles, missingFFmpeg } = require('../setup-tools');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videoforge-setuptest-'));
const MODELS = ['realesr-animevideov3-x2', 'realesr-animevideov3-x4', 'realesrgan-x4plus'].flatMap(m => [`${m}.param`, `${m}.bin`]);
let server;

function makeZip(name, files) {
    const dir = path.join(root, name);
    for (const file of files) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), 'new');
    }
    const zip = path.join(root, `${name}.zip`);
    if (process.platform === 'linux') execFileSync('zip', ['-qr', zip, '.'], { cwd: dir });
    else {
        const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
        execFileSync(tar, ['-a', '-cf', zip, ...fs.readdirSync(dir)], { cwd: dir });
    }
}

const source = (name) => ({
    url: `http://127.0.0.1:${server.address().port}/${name}.zip`,
    size: fs.statSync(path.join(root, `${name}.zip`)).size,
});
const sourceWithHash = (name) => ({ ...source(name), sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(root, `${name}.zip`))).digest('hex') });
const folder = (name) => path.join(root, `tools-${name}`);

before(async () => {
    const program = [EXE_NAME, 'vcomp140.dll', 'input.jpg'];
    makeZip('good', [...program, ...MODELS.map(m => `models/${m}`)]);
    makeZip('no-models', program);
    makeZip('ffmpeg', [...Object.values(FFMPEG.files), 'bin/ffplay.exe', 'doc/ffmpeg.html'].map(file => `ffmpeg-build/${file}`));
    makeZip('no-license', ['ffmpeg-build/bin/ffmpeg.exe', 'ffmpeg-build/bin/ffprobe.exe']);
    server = http.createServer((req, res) => fs.createReadStream(path.join(root, req.url)).pipe(res));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
});
after(() => {
    server.close();
    server.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
});

test('downloads use the release that includes the models', () => {
    for (const { url } of Object.values(DOWNLOADS)) assert.match(url, /v0\.2\.5\.0\/.*-20220424-/);
});

test('the bundled model, its license and the build settings are complete', () => {
    const dir = path.join(__dirname, '..', 'models');
    assert.equal(findModelDir(['realesr-general-x4v3'], [dir]), dir);
    assert.equal(fs.statSync(path.join(dir, 'realesr-general-x4v3.bin')).size, 2435272);
    assert.match(fs.readFileSync(path.join(dir, 'THIRD-PARTY-LICENSES.txt'), 'utf8'), /BSD 3-Clause License[^]*Xintao Wang/);
    assert.ok(require('../package.json').build.extraResources.some(r => r.from === 'models' && r.to === 'models'));
});

test('installs the program and models, without the sample files', async () => {
    const dir = folder('new');
    assert.equal(await install(dir, source('good')), true);
    assert.deepEqual(missingFiles(dir), []);
    assert.ok(!fs.existsSync(path.join(dir, 'input.jpg')));
    assert.equal(await install(dir, { url: 'http://127.0.0.1:1/', size: 0 }), false); // no second download
});

test('repairs an older install that has no models', async () => {
    const dir = folder('old');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, EXE_NAME), 'old');
    fs.writeFileSync(path.join(dir, 'ffmpeg.exe'), 'keep me');
    assert.deepEqual(missingFiles(dir), MODELS);
    await install(dir, source('good'));
    assert.deepEqual(missingFiles(dir), []);
    assert.equal(fs.readFileSync(path.join(dir, 'ffmpeg.exe'), 'utf8'), 'keep me');
});

test('refuses a zip without models and a damaged download', async () => {
    const dir = folder('bad');
    await assert.rejects(install(dir, source('no-models')), /incomplete.*realesrgan-x4plus\.bin/);
    await assert.rejects(install(dir, { ...source('good'), size: 5 }), /damaged/);
    assert.ok(!fs.existsSync(dir));
});

test('installs FFmpeg with its license, and nothing else from the zip', async () => {
    const dir = folder('ffmpeg');
    assert.equal(await installFFmpeg(dir, sourceWithHash('ffmpeg')), true);
    assert.deepEqual(fs.readdirSync(dir).sort(), Object.keys(FFMPEG.files).sort());
    fs.rmSync(path.join(dir, 'ffmpeg-LICENSE.txt'));
    await installFFmpeg(dir, sourceWithHash('ffmpeg'));
    assert.deepEqual(missingFFmpeg(dir), []);
});

test('refuses an FFmpeg download that was changed or has no license', async () => {
    const dir = folder('ffmpeg-bad');
    await assert.rejects(installFFmpeg(dir, { ...source('ffmpeg'), sha256: '0'.repeat(64) }), /SHA-256/);
    await assert.rejects(installFFmpeg(dir, sourceWithHash('no-license')), /ffmpeg-LICENSE\.txt/);
    assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir) : [], []);
});

test('FFmpeg is version 8 or newer, from a fixed release, and its source is named', () => {
    assert.ok(parseInt(FFMPEG.version, 10) >= 8);
    assert.ok(FFMPEG.url.startsWith('https://github.com/') && FFMPEG.url.includes(`/${FFMPEG.version}/`));
    const notice = fs.readFileSync(path.join(__dirname, '..', 'licenses', 'ffmpeg-SOURCE.txt'), 'utf8');
    for (const text of ['GNU General Public License', `ffmpeg-${FFMPEG.version}.tar.xz`, `releases/tag/${FFMPEG.version}`]) assert.ok(notice.includes(text), text);
});
