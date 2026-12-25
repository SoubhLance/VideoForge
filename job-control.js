/**
 * job-control.js - Knows every running FFmpeg and Real-ESRGAN process,
 * so a job can be cancelled and nothing is left running on quit.
 */
const running = new Set(); // { job, kill }

class CancelledError extends Error {
    constructor() { super('Cancelled'); }
}

function throwIfCancelled(job) {
    if (job.cancelRequested) throw new CancelledError();
}

/** Register a process. Returns a function to call when it has ended. */
function track(job, kill) {
    const entry = { job, kill };
    running.add(entry);
    if (job.cancelRequested) kill(); // cancelled while the process was starting
    return () => running.delete(entry);
}

function trackCommand(job, cmd) {
    let untrack = () => {};
    cmd.on('start', () => { untrack = track(job, () => cmd.kill('SIGKILL')); });
    cmd.on('end', () => untrack());
    cmd.on('error', () => untrack());
    return cmd;
}

function cancel(job) {
    job.cancelRequested = true;
    for (const entry of running) if (entry.job === job) entry.kill();
}

function cancelAll() {
    for (const entry of [...running]) cancel(entry.job);
}

module.exports = { CancelledError, throwIfCancelled, track, trackCommand, cancel, cancelAll };
