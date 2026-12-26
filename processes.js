/**
 * processes.js - Every program the app starts, so that none is left running.
 *
 * Load this before anything that keeps its own copy of spawn or execFile, also before
 * fluent-ffmpeg: it starts FFprobe without telling anybody.
 *
 * The list is also in a file. If the app itself is killed, the next start finds there what may
 * still run. It stops a program only if its id, its file and its start time all fit.
 */
const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const paths = require('./paths');
const { isRunning } = require('./storage');

const execFile = childProcess.execFile;
const live = new Map(); // child → { pid, program, from, to }
let closing = false;    // whatever starts now is stopped at once
let saveTimer = null;

const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** Many programs that start in one moment are written down once. */
function saveList() {
    if (!paths.processFile || saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        try { fs.writeFileSync(paths.processFile, JSON.stringify([...live.values()])); } catch (e) { /* only a safety net */ }
    }, 50);
    saveTimer.unref();
}

for (const name of ['spawn', 'execFile']) {
    const start = childProcess[name];
    childProcess[name] = (...args) => {
        const from = Date.now(); // Windows can check a new program for seconds before it starts
        const child = start(...args);
        if (!child?.pid) return child;
        live.set(child, { pid: child.pid, program: child.spawnfile, from, to: Date.now() });
        child.once('exit', () => { live.delete(child); saveList(); });
        saveList();
        if (closing) child.kill('SIGKILL');
        return child;
    };
    if (start?.[promisify.custom]) childProcess[name][promisify.custom] = start[promisify.custom];
}

/** Without waiting, for a moment when there is no time. */
function killAll() {
    closing = true;
    for (const child of live.keys()) child.kill('SIGKILL');
}

/** Stop everything and wait until it has ended. Resolves to the ids that are still there. */
async function stopAll(limitMs = 8000) {
    killAll();
    const end = Date.now() + limitMs;
    let forced = false;
    while (live.size && Date.now() < end) {
        await wait(20);
        if (forced || end - Date.now() > limitMs / 2 || process.platform !== 'win32') continue;
        forced = true; // it did not react, so Windows has to end it
        for (const { pid } of live.values()) execFile('taskkill', ['/PID', `${pid}`, '/T', '/F'], { windowsHide: true }, () => {});
    }
    return [...live.values()].map(({ pid }) => pid);
}

/** The server can be started again after stopAll(). */
const allow = () => { closing = false; };

// ─── After a crash ──────────────────────────────────────────────────
/** [{ pid, startedAt, program }] of the programs that run now under these ids. */
function describe(pids) {
    const windows = process.platform === 'win32';
    const [program, args] = windows
        ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', `[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}|{2}' -f $_.Id, ([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds(), $_.Path }`]]
        : ['ps', ['-o', 'pid=,lstart=,comm=', '-p', pids.join(',')]];
    const line = windows ? /^(\d+)\|(\d+)\|(.+)$/ : /^\s*(\d+)\s+(\w+ +\w+ +\d+ +[\d:]+ +\d+)\s+(.+)$/;
    return new Promise((resolve) => {
        execFile(program, args, { windowsHide: true, timeout: 15000, env: { ...process.env, LC_ALL: 'C' } }, (err, out) => {
            resolve(String(out).split(/\r?\n/).map(text => text.match(line)).filter(Boolean)
                .map(([, pid, time, file]) => ({ pid: Number(pid), startedAt: windows ? Number(time) : Date.parse(time), program: file.trim() })));
        });
    });
}

const SLACK_MS = 2000;
function isSame(entry, found) {
    const [a, b] = [entry.program, found.program].map(file => file.toLowerCase().replace(/\.exe$/, ''));
    const sameFile = /[\\/]/.test(a) ? path.resolve(a) === path.resolve(b) : a === path.basename(b);
    return sameFile && found.startedAt >= entry.from - SLACK_MS && found.startedAt <= entry.to + SLACK_MS;
}

/** At the start: stop what a killed VideoForge left running. Resolves to the number of programs. */
async function stopLeftovers() {
    let entries = [];
    try {
        entries = JSON.parse(fs.readFileSync(paths.processFile, 'utf8')).filter(entry => Number.isInteger(entry?.pid) && entry.pid > 0
            && typeof entry.program === 'string' && Number.isFinite(entry.from) && Number.isFinite(entry.to));
    } catch (e) { /* first start, or nothing was written */ }
    entries = entries.filter(({ pid }) => pid !== process.pid && isRunning(pid));
    if (!entries.length) return 0;
    const found = await describe(entries.map(({ pid }) => pid));
    const left = entries.filter(entry => found.some(other => other.pid === entry.pid && isSame(entry, other)));
    for (const { pid } of left) {
        try { process.kill(pid, 'SIGKILL'); } catch (e) { /* ended by itself */ }
    }
    for (const end = Date.now() + 5000; left.some(({ pid }) => isRunning(pid)) && Date.now() < end;) await wait(50); // its files are free then
    if (left.length) console.log(`[Startup] Stopped ${left.length} programs of a VideoForge that was killed`);
    return left.length;
}

module.exports = { killAll, stopAll, allow, stopLeftovers, running: () => [...live.values()] };
