/**
 * processes.js - Every program the app starts, so that none is left running.
 *
 * Load this before anything that keeps its own copy of spawn or execFile, also before
 * fluent-ffmpeg: it starts FFprobe without telling anybody.
 *
 * The list is also in a file. If the app itself is killed, the next start finds there what may
 * still run. It stops a program only if its id, its file and its start time all fit.
 *
 * It also says it in plain words when a program of the app cannot start.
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

// ─── Programs that cannot start ─────────────────────────────────────
const PARTS = { ffmpeg: ['FFmpeg', 'open or export videos'], ffprobe: ['FFprobe', 'read videos'], 'realesrgan-ncnn-vulkan': ['Real-ESRGAN', 'use AI upscale'] };
const keyOf = (program) => path.basename(String(program)).toLowerCase().replace(/\.exe$/, '');
const problems = new Map(); // key of a part → why it did not start the last time

/** The program ended before it did anything. Windows gives these codes. */
const BLOCKED_EXIT_CODES = [
    0xC0000022, // access denied
    0xC0000142, // a DLL could not start
    0xC0000428, // the signature is not accepted
    0xC0E90002, // Smart App Control or another policy
];

/** Why a part of the app does not start, for the user. null for other programs and other reasons. */
function startProblem(program, code) {
    const part = PARTS[keyOf(program)];
    if (!part) return null;
    const file = path.basename(program);
    const without = `VideoForge cannot ${part[1]} without it.`;
    if (code === 'ENOENT') return `${part[0]} (${file}) is missing. ${without} A virus scanner may have removed it. Install VideoForge again to bring it back.`;
    if (code === 'EFTYPE') return `${part[0]} (${file}) is damaged. ${without} Install VideoForge again to repair it.`;
    if (process.platform !== 'win32' || !(['UNKNOWN', 'EACCES', 'EPERM'].includes(code) || BLOCKED_EXIT_CODES.includes(code))) return null;
    return `Windows blocked ${part[0]} (${file}). ${without} Smart App Control or a virus scanner can do this. Please leave the protection on.`;
}

/** What a longer message says about a part that does not start: only that sentence, or null. */
function findProblem(text) {
    const known = [...problems.values()];
    const codes = [...String(text).matchAll(/\bcode (\d+)/g)].map(([, code]) => Number(code));
    return known.find(problem => String(text).includes(problem)) || (codes.some(code => BLOCKED_EXIT_CODES.includes(code)) && known[0]) || null;
}

/** The same error with a message for the user. */
function explain(err, program) {
    const problem = startProblem(program, err?.code);
    if (!problem) return err;
    problems.set(keyOf(program), problem);
    return Object.assign(new Error(problem), { code: err.code, blocked: true });
}

/** Node throws some start errors and reports others with an event. Here all come with the event. */
function startOrFail(start, [program, ...rest]) {
    let thrown = null;
    let child;
    try {
        child = start(program, ...rest);
    } catch (err) {
        if (!startProblem(program, err.code)) throw err;
        thrown = err;
        try {
            child = start(path.join(__dirname, 'no such program'), ...rest); // fails with the event
        } catch (e) {
            throw explain(err, program);
        }
    }
    if (!PARTS[keyOf(program)] || !child) return child;
    const { emit } = child;
    child.emit = (name, value, ...more) => {
        if (name === 'exit' && !thrown && BLOCKED_EXIT_CODES.includes(value)) problems.set(keyOf(program), startProblem(program, value));
        return emit.call(child, name, name === 'error' ? explain(thrown || value, program) : value, ...more);
    };
    if (child.pid) problems.delete(keyOf(program));
    return child;
}

for (const name of ['spawn', 'execFile']) {
    const start = childProcess[name];
    childProcess[name] = (...args) => {
        const from = Date.now(); // Windows can check a new program for seconds before it starts
        const child = startOrFail(start, args);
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

module.exports = {
    killAll, stopAll, allow, stopLeftovers, running: () => [...live.values()], findProblem, startProblem, BLOCKED_EXIT_CODES,
    /** Why the part does not start, or null. part: ffmpeg, ffprobe or realesrgan-ncnn-vulkan. */
    problemOf: (part) => problems.get(part) || null,
};
