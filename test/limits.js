/**
 * Loaded by "npm test" in front of every test file: no program that a test waits for may run forever.
 * The runner ends a test after its time limit, but it cannot do that while a test waits for a program without await.
 */
const childProcess = require('child_process');

const LIMIT_MS = 3 * 60 * 1000; // shorter than --test-timeout in package.json, so the message names the program

for (const name of ['spawnSync', 'execFileSync']) {
    const original = childProcess[name];
    childProcess[name] = (program, args, options) => {
        if (!Array.isArray(args)) [args, options] = [[], args];
        return original(program, args, { timeout: LIMIT_MS, killSignal: 'SIGKILL', ...options });
    };
}
