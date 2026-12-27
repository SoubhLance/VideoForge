/** The saved export folder, the version, and what the pages and the installer hold. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer, root } = require('./helpers');
const paths = require('../paths');
const settings = require('../settings');
const { createRecent } = require('../recent');

const token = 'test-token';
const publicDir = path.join(__dirname, '..', 'public');
const read = (name) => fs.readFileSync(path.join(publicDir, name), 'utf8');
let server;

before(async () => { server = await startServer({ token }); });
after(() => server.close());
beforeEach(() => fs.rmSync(paths.settingsFile, { force: true }));

const get = (url) => fetch(server.base + url, { headers: { 'x-videoforge-token': token } });
const { version, releaseName } = require('../package.json');

test('a damaged file or a theme from an older version does not matter', async () => {
    for (const text of ['{"theme":', 'null', '[]', '{"theme":"ocean"}', '{"outputDir":5}', '{"outputDir":"relative"}', '{"encoder":"fast"}']) {
        fs.writeFileSync(paths.settingsFile, text);
        assert.deepEqual(settings.load(), { outputDir: null, encoder: 'gpu' }, text);
        assert.equal((await get('/')).status, 200);
    }
});

test('the export folder is remembered, and a missing folder is not used', async () => {
    const dir = path.join(root, 'chosen folder');
    fs.mkdirSync(dir);
    assert.equal((await server.api('/api/set-output-path', { outputDir: dir })).path, dir);
    assert.equal((await server.api('/api/output-path')).path, dir);
    assert.equal(settings.load().outputDir, dir);
    await server.api('/api/clear-cache', {});
    assert.equal(settings.load().outputDir, dir);
    const file = path.join(dir, 'a file');
    fs.writeFileSync(file, '');
    await assert.rejects(server.api('/api/set-output-path', { outputDir: file }));
    assert.equal(settings.load().outputDir, dir);
});

test('the default encoder is remembered next to the export folder', async () => {
    assert.deepEqual(await server.api('/api/settings'), { encoder: 'gpu' });
    settings.save({ outputDir: root });
    assert.deepEqual(await server.api('/api/settings', { encoder: 'cpu' }), { encoder: 'cpu' });
    assert.deepEqual(settings.load(), { outputDir: root, encoder: 'cpu' });
    await assert.rejects(server.api('/api/settings', { encoder: 'other' }));
    assert.equal(settings.load().encoder, 'cpu');
});

test('recent files have keys, and the page never sees a path', async () => {
    const recent = createRecent(path.join(root, 'recent.json'));
    assert.deepEqual(await recent.list(), []);
    const files = Array.from({ length: 22 }, (_, i) => path.join(root, `recent ${i}.mp4`));
    for (const file of files) { fs.writeFileSync(file, ''); recent.add(file, 7); }
    recent.add(files[10], 8); // opened again: moves to the top
    fs.rmSync(files[21]);
    const list = await recent.list();
    assert.equal(list.length, 19);
    assert.deepEqual([list[0].name, list[0].size, list[1].name], ['recent 10.mp4', 8, 'recent 20.mp4']);
    assert.ok(!JSON.stringify(list).includes(path.basename(root)));
    assert.equal(recent.pathOf(list[0].key), files[10]);
    assert.equal(recent.pathOf('C:\\Windows\\win.ini'), null);
    recent.clear();
    assert.deepEqual(await recent.list(), []);
    fs.writeFileSync(path.join(root, 'recent.json'), '{"a":');
    assert.deepEqual(await recent.list(), []);
});

test('the version comes from package.json, and the lockfile agrees', async () => {
    assert.equal(version, '2.2.4');
    const lock = require('../package-lock.json');
    assert.deepEqual([lock.version, lock.packages[''].version], [version, version]);
    const page = await (await get('/')).text();
    assert.ok(page.includes(`Version ${version} ${releaseName}`));
    assert.ok(!page.includes('%VERSION%'));
    assert.match(require('../package.json').build.nsis.artifactName, /\$\{version\}/);
    for (const file of ['afterPack.js', 'main.js', 'server.js', 'public/index.html', 'public/app.js']) {
        assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), /(?<![\d.])(?:[12]\.0\.0|2\.2\.4)\b/, file);
    }
});

test('About has all licenses, and system info has no names or folders', async () => {
    const licenses = await (await get('/api/licenses')).text();
    for (const text of ['Copyright (c) 2026 Soubhik Sadhu', 'FFmpeg', 'Real-ESRGAN', 'SIL OPEN FONT LICENSE']) assert.ok(licenses.includes(text), text);
    const info = await (await get('/api/system-info')).text();
    assert.ok(info.startsWith(`VideoForge ${version} ${releaseName}`));
    for (const name of [os.userInfo().username, os.hostname(), os.homedir()]) assert.ok(!info.includes(name));
    assert.equal((await fetch(`${server.base}/api/system-info`)).status, 403);
});

test('the pages load nothing from the internet, and their files exist', async () => {
    for (const page of ['index.html', 'splash/splash.html']) {
        const links = [...read(page).matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1]).filter(link => !link.startsWith('https://github.com/')); // opened in the browser
        assert.ok(links.length > 3);
        for (const link of links) assert.ok(fs.existsSync(path.join(publicDir, path.dirname(page), link)), link);
    }
    for (const css of ['styles.css', 'splash/splash.css']) assert.doesNotMatch(read(css), /@import|url\(['"]?https?:/);
    const res = await get('/fonts/HankenGrotesk.woff2');
    assert.equal(res.status, 200);
    const policy = (await get('/')).headers.get('content-security-policy');
    assert.match(policy, /font-src 'self';/);
    assert.doesNotMatch(policy, /https?:/);
});

test('the app has the name and ID of the installer, and no GPU name is written in the code', () => {
    const { build } = require('../package.json');
    const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    assert.ok(main.includes(`const APP_ID = '${build.appId}'`));
    assert.ok(main.includes(`app.setName('${build.productName}')`));
    assert.ok(main.indexOf('app.setName(') < main.indexOf('app.getPath('), 'the name comes before the data folder');
    for (const name of ['app.js', 'index.html']) assert.doesNotMatch(read(name).replace(/\/\*\*.*?\*\//gs, ''), /RTX|GTX|Radeon|Arc A\d/);
});

test('the installer includes every file the app loads', () => {
    const { files } = require('../package.json').build;
    // Also what these files load themselves
    const loaded = new Set(['main.js', 'preload.js']);
    for (const name of loaded) {
        assert.ok(files.includes(name) || name.startsWith('public/'), name);
        const source = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
        for (const [, file] of source.matchAll(/require\('\.\/([\w/-]+)'\)/g)) loaded.add(path.posix.join(path.posix.dirname(name), `${file}.js`));
    }
    assert.ok(loaded.size > 20);
    assert.ok(files.includes('public/**/*'));
    assert.ok(files.includes('LICENSE'));
    // Only named files of tools/, and no tests, docs, samples or pictures for this repo
    const { extraResources } = require('../package.json').build;
    const packed = [...files, ...extraResources.flatMap(r => r.filter || [])].filter(name => !name.startsWith('!'));
    assert.deepEqual(packed.filter(name => /^(test|docs|README|\*)|\.(mp4|jpg|md)$/i.test(name)), []);
});
