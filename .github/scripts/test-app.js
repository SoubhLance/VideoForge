/**
 * Uses the installed app like a person: GPU status, import, export on the CPU, screenshot, quit.
 *
 * Usage: node test-app.js <VideoForge.exe> <clip> <results folder>
 *
 * Writes app.png and export.json. The runner has no GPU, so the app must say so.
 */
const { spawn } = require('child_process');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const [exe, clip, results] = process.argv.slice(2);
const PORT = 9333; // of the DevTools
const EXPECTED = { status: 'CPU ready, no GPU found', scales: ['Off'], encoders: ['Smaller file'] };

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function until(what, check, seconds) {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; await wait(200)) {
        const value = await check();
        if (value) return value;
    }
    throw new Error(`Waited ${seconds} seconds for ${what}`);
}

/** The app page, when the splash is gone. */
async function findPage() {
    const pages = await fetch(`http://127.0.0.1:${PORT}/json`).then(res => res.json(), () => []);
    if (pages.some(page => page.url.includes('splash.html'))) return null;
    return pages.find(page => page.type === 'page' && page.url.startsWith('http://localhost:'));
}

async function connect({ webSocketDebuggerUrl }) {
    const socket = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('No connection to the app')); });
    const waiting = new Map();
    let lastId = 0;
    socket.onmessage = ({ data }) => {
        const { id, result, error } = JSON.parse(data);
        waiting.get(id)?.(error ? Promise.reject(new Error(error.message)) : result);
        waiting.delete(id);
    };
    const send = (method, params = {}) => new Promise((resolve) => {
        const id = ++lastId;
        waiting.set(id, resolve);
        socket.send(JSON.stringify({ id, method, params }));
    });
    const run = async (expression) => {
        const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
        return result.value;
    };
    return { send, run };
}

async function main() {
    const app = spawn(exe, [`--remote-debugging-port=${PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    app.stdout.pipe(process.stdout);
    app.stderr.pipe(process.stderr);
    const closed = new Promise((resolve, reject) => { app.on('exit', resolve); app.on('error', reject); });
    closed.catch(() => {});
    try {
        // Windows can check a new program for a long time before its first start
        const { send, run } = await connect(await until('the app', findPage, 180));
        const screenshot = async () => {
            const { data } = await send('Page.captureScreenshot', { format: 'png' });
            fs.writeFileSync(path.join(results, 'app.png'), Buffer.from(data, 'base64'));
        };
        try {
            await until('the page', () => run('typeof ai !== "undefined" && document.readyState === "complete"'), 60);
            await until('the GPU check', () => run('!ai.checking && Boolean(ai.encoders)'), 120);
            await wait(500); // the page asks for the status a few times per second
            const state = JSON.parse(await run(`JSON.stringify({
                status: $('gpuText').textContent,
                scales: [...$('scales').children].filter(b => !b.disabled).map(b => b.textContent),
                encoders: [...$('encoders').children].filter(b => !b.disabled).map(b => b.querySelector('b').textContent),
            })`));
            console.log('Status:', state, await run('ai.warning'));
            assert.deepEqual(state, EXPECTED);

            const { root } = await send('DOM.getDocument');
            const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '#fileInput' });
            await send('DOM.setFileInputFiles', { nodeId, files: [path.resolve(clip)] });
            await until('the import', () => run('Boolean(file) && video.readyState >= 2'), 60);
            await until('the timeline', () => run('Boolean(editor.ready) && editor.frames > 0'), 60);

            await run(`$('exportBtn').click()`);
            const job = await until('the export', () => run(`(() => {
                const [entry] = rows.values();
                return entry && !entry.active ? entry.row.querySelector('.job-status').textContent : '';
            })()`), 120);
            console.log('Export:', job);
            assert.match(job, /^Done .*CPU H\.264/);
            const folder = await run(`getJson('/api/output-path').then(data => data.path)`);
            const file = path.join(folder, await run(`[...rows.values()][0].row.querySelector('.job-title').textContent`));
            assert.ok(fs.statSync(file).size > 0);
            fs.writeFileSync(path.join(results, 'export.json'), JSON.stringify({ file }));
        } finally {
            await screenshot(); // also shows what went wrong
        }
        send('Browser.close').catch(() => {});
        assert.equal(await Promise.race([closed, wait(20000).then(() => 'still running')]), 0, 'the app quits by itself');
    } finally {
        app.kill();
    }
}

main().then(() => process.exit(0), (err) => {
    console.error(err);
    process.exit(1);
});
