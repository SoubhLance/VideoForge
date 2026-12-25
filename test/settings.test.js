/** The saved export folder, the version, and what the pages and the installer hold. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startServer, root } = require('./helpers');
const paths = require('../paths');
const settings = require('../settings');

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
    for (const text of ['{"theme":', 'null', '[]', '{"theme":"ocean"}', '{"outputDir":5}', '{"outputDir":"relative"}']) {
        fs.writeFileSync(paths.settingsFile, text);
        assert.deepEqual(settings.load(), { outputDir: null }, text);
        assert.equal((await get('/')).status, 200);
    }
});

test('the export folder is remembered, and a missing folder is not used', async () => {
    const dir = path.join(root, 'chosen folder');
    fs.mkdirSync(dir);
    assert.equal((await server.api('/api/set-output-path', { outputDir: dir })).path, dir);
    assert.equal((await server.api('/api/output-path')).path, dir);
    assert.deepEqual(settings.load(), { outputDir: dir });
    await server.api('/api/clear-cache', {});
    assert.deepEqual(settings.load(), { outputDir: dir });
    const file = path.join(dir, 'a file');
    fs.writeFileSync(file, '');
    await assert.rejects(server.api('/api/set-output-path', { outputDir: file }));
    assert.deepEqual(settings.load(), { outputDir: dir });
});

test('the version comes from package.json, and the lockfile agrees', async () => {
    assert.equal(version, '2.0.0');
    const lock = require('../package-lock.json');
    assert.deepEqual([lock.version, lock.packages[''].version], [version, version]);
    const page = await (await get('/')).text();
    assert.ok(page.includes(`Version ${version}, ${releaseName}`));
    assert.ok(!page.includes('%VERSION%'));
    assert.match(require('../package.json').build.nsis.artifactName, /\$\{version\}/);
    for (const file of ['afterPack.js', 'main.js', 'server.js', 'public/index.html', 'public/app.js']) {
        assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), /(?<![\d.])[12]\.0\.0\b/, file);
    }
});

test('About has all licenses, and system info has no names or folders', async () => {
    const licenses = await (await get('/api/licenses')).text();
    for (const text of ['Copyright (c) 2026 Soubhik Sadhu', 'FFmpeg', 'Real-ESRGAN', 'SIL OPEN FONT LICENSE']) assert.ok(licenses.includes(text), text);
    const info = await (await get('/api/system-info')).text();
    assert.ok(info.startsWith(`VideoForge ${version}, ${releaseName}`));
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

test('the installer includes every file the app loads', () => {
    const { files } = require('../package.json').build;
    for (const name of ['main.js', 'server.js']) {
        const source = fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
        for (const [, file] of source.matchAll(/require\('\.\/([\w-]+)'\)/g)) assert.ok(files.includes(`${file}.js`), file);
    }
    assert.ok(files.includes('LICENSE'));
});
