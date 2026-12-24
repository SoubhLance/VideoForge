/** Saved settings and themes: the file, the page, the API and the colours. */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer } = require('./helpers');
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
const pageTheme = async (url = '/') => (await (await get(url)).text()).match(/<html[^>]* data-theme="(\w+)"/)[1];

test('dark is the default, also with a damaged or unknown setting', async () => {
    assert.deepEqual(settings.load(), { theme: 'dark' });
    assert.equal(await pageTheme(), 'dark');
    for (const text of ['{"theme":', 'null', '[]', '{"theme":"pink"}', '{"theme":"toString"}', '{"theme":5}']) {
        fs.writeFileSync(paths.settingsFile, text);
        assert.deepEqual(settings.load(), { theme: 'dark' }, text);
    }
});

test('the chosen theme is saved and already in the page', async () => {
    for (const theme of Object.keys(settings.THEMES)) {
        assert.deepEqual(await server.api('/api/settings', { theme }), { theme });
        assert.deepEqual(JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8')), { theme });
        assert.deepEqual(await server.api('/api/settings'), { theme });
        assert.equal(await pageTheme(), theme);
        assert.equal(await pageTheme('/index.html'), theme);
    }
    assert.equal((await get('/')).headers.get('cache-control'), 'no-store');
});

test('wrong settings are refused and change nothing', async () => {
    await server.api('/api/settings', { theme: 'ocean' });
    for (const body of [{ theme: 'pink' }, { theme: '"><script>' }, { theme: null }, { other: 1 }, { theme: 'dusk', other: 1 }]) {
        await assert.rejects(server.api('/api/settings', body), /Invalid setting/);
    }
    assert.equal(settings.load().theme, 'ocean');
});

test('settings need the token and survive clear cache', async () => {
    const body = JSON.stringify({ theme: 'dusk' });
    const res = await fetch(`${server.base}/api/settings`, { method: 'POST', body, headers: { 'Content-Type': 'application/json' } });
    assert.equal(res.status, 403);
    assert.equal(settings.load().theme, 'dark');

    await server.api('/api/settings', { theme: 'forest' });
    await server.api('/api/clear-cache', {});
    assert.equal(settings.load().theme, 'forest');
});

test('the window is told about a new theme', () => {
    const seen = [];
    settings.onChange(({ theme }) => seen.push(theme));
    settings.save({ theme: 'arctic' });
    assert.throws(() => settings.save({ theme: 'pink' }));
    assert.deepEqual(seen, ['arctic']);
});

test('every theme has all colours, the same background as the window, and a button', () => {
    const css = read('themes.css');
    const html = read('index.html');
    const blocks = [...css.matchAll(/\[data-theme="(\w+)"\] \{([^}]+)\}/g)];
    assert.deepEqual(blocks.map(b => b[1]), Object.keys(settings.THEMES));
    const names = (block) => [...block.matchAll(/--([\w-]+):/g)].map(m => m[1]);
    for (const [, theme, block] of blocks) {
        assert.deepEqual(names(block), names(blocks[0][2]), theme);
        assert.equal(block.match(/--bg: (#\w+);/)[1], settings.THEMES[theme]);
        assert.match(block, theme === 'arctic' ? /color-scheme: light/ : /color-scheme: dark/);
        assert.ok(html.includes(`value="${theme}"`), theme);
    }
});

test('the pages load nothing from the internet, and their files exist', async () => {
    for (const page of ['index.html', 'splash/splash.html']) {
        const links = [...read(page).matchAll(/(?:src|href)="([^"]+)"/g)].map(m => m[1]);
        assert.ok(links.length > 3);
        for (const link of links) assert.ok(fs.existsSync(path.join(publicDir, path.dirname(page), link)), link);
    }
    for (const css of ['styles.css', 'themes.css', 'splash/splash.css']) assert.doesNotMatch(read(css), /@import|url\(['"]?https?:/);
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
});
