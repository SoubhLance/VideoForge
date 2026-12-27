/**
 * job-control.js - Knows every running FFmpeg and Real-ESRGAN process,
 * so a job can be cancelled and nothing is left running on quit.
 * A program that stops working without ending is stopped here as well.
 */
const running = new Set(); // { job, kill }

class CancelledError extends Error {
    constructor() { super('Cancelled'); }
}

class StalledError extends Error {}

function throwIfCancelled(job) {
    if (job.cancelRequested) throw new CancelledError();
    if (job.stalled) throw job.stalled;
}

/** Register a process. Returns a function to call when it has ended. */
function track(job, kill) {
    const entry = { job, kill };
    running.add(entry);
    if (job.cancelRequested || job.stalled) kill(); // cancelled while the process was starting
    return () => running.delete(entry);
}

function trackCommand(job, cmd) {
    let untrack = () => {};
    cmd.on('start', () => { untrack = track(job, () => cmd.kill('SIGKILL')); });
    cmd.on('end', () => untrack());
    cmd.on('error', () => untrack());
    return cmd;
}

function killAll(job) {
    for (const entry of running) if (entry.job === job) entry.kill();
}

function cancel(job) {
    job.cancelRequested = true;
    killAll(job);
}

function cancelAll() {
    for (const entry of [...running]) cancel(entry.job);
}

// ─── Safety stop ────────────────────────────────────────────────────
// Without any progress for this long, a job is stopped. AI can need minutes for its first frame.
const limits = { stallMs: 3 * 60 * 1000, aiStallMs: 15 * 60 * 1000, bytesPerMs: 10000, endMs: 30 * 1000 }; // changed by the tests

/**
 * Stop a job that makes no progress. what: 'export' or 'preview copy', for the message.
 * progress(name, value): call it often. Only a new value counts as progress.
 * allow(bytes): quiet work on this much data may take longer, such as reading a disc once.
 * size(): bytes of the result, because MP4 files are rewritten at the end.
 */
function watchStall(job, { what, limitMs = limits.stallMs, size = () => 0 }) {
    const values = new Map();
    let idle = 0;
    let extra = 0;
    let last = Date.now();
    const tick = Math.max(20, Math.min(1000, limitMs / 10));
    const timer = setInterval(() => {
        const now = Date.now();
        // The PC may have been asleep, or its clock was set. Neither is time without progress.
        idle += Math.max(0, Math.min(now - last, tick * 2));
        last = now;
        if (idle < limitMs || idle < limitMs + extra + size() / limits.bytesPerMs) return;
        clearInterval(timer);
        if (job.cancelRequested) return;
        const minutes = Math.max(1, Math.round(idle / 60000));
        job.stalled = new StalledError(`The ${what} made no progress for ${minutes} minute${minutes === 1 ? '' : 's'}, so it was stopped and its unfinished files were deleted. Try again. If it stops again, try the other encoder or another format.`);
        killAll(job);
    }, tick);
    return {
        progress(name, value) {
            if (values.get(name) === value) return;
            values.set(name, value);
            idle = 0;
        },
        allow(bytes) { extra = bytes / limits.bytesPerMs; idle = 0; },
        end() { clearInterval(timer); },
    };
}

/**
 * Wait for the work of a job. After a cancel or a safety stop its programs are gone, so it has to end soon.
 * If it does not, it is given up after a while: a job must never stay open and block the ones behind it.
 */
async function finish(job, work) {
    let timer;
    let waited = 0;
    const tick = Math.max(20, Math.min(500, limits.endMs / 10));
    const givenUp = new Promise((resolve, reject) => {
        timer = setInterval(() => {
            if (!job.cancelRequested && !job.stalled) return;
            waited += tick;
            if (waited < limits.endMs) return;
            console.error('[Job] Its programs were stopped, but it did not end. It was given up.');
            killAll(job);
            reject(job.cancelRequested ? new CancelledError() : job.stalled);
        }, tick);
    });
    try {
        return await Promise.race([work, givenUp]);
    } finally {
        clearInterval(timer);
    }
}

const noWatch = { progress() {}, allow() {}, end() {} };

module.exports = { CancelledError, StalledError, throwIfCancelled, track, trackCommand, cancel, cancelAll, watchStall, finish, noWatch, limits };
