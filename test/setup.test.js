/** setup-tools.js against a small local download. Nothing comes from the internet. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { EXE_NAME, DOWNLOADS, findModelDir } = require('../ai-tools');
const { install, missingFiles } = require('../setup-tools');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'videoforge-setuptest-'));
const MODELS = ['realesr-animevideov3-x2', 'realesr-animevideov3-x4', 'realesrgan-x4plus'].flatMap(m => [`${m}.param`, `${m}.bin`]);
let server;

function makeZip(name, models) {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, 'models'), { recursive: true });
    for (const file of [EXE_NAME, 'vcomp140.dll', 'input.jpg', ...models.map(m => `models/${m}`)]) {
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
const folder = (name) => path.join(root, `tools-${name}`);

before(async () => {
    makeZip('good', MODELS);
    makeZip('no-models', []);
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
