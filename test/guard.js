/**
 * Loaded by every test that touches files. Creating, writing or deleting anything outside the
 * temporary folder of the system throws, so a test can never reach a real folder of the app.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const real = (dir) => { try { return fs.realpathSync.native(dir); } catch (e) { return path.resolve(dir); } };
const allowed = [os.tmpdir(), real(os.tmpdir())].map(dir => path.resolve(dir).toLowerCase() + path.sep);

function check(name, target) {
    if (typeof target !== 'string') return; // an open file
    const file = path.resolve(target);
    if (!allowed.some(dir => file.toLowerCase().startsWith(dir))) throw new Error(`A test must not use fs.${name} on ${file}`);
}

/** places: which arguments are changed files. */
function guard(owner, name, places = [0]) {
    const original = owner[name];
    owner[name] = function (...args) {
        for (const place of places) check(name, args[place]);
        return original.apply(this, args);
    };
}

for (const name of ['rm', 'rmdir', 'unlink', 'writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'truncate', 'utimes']) {
    guard(fs, name);
    guard(fs, `${name}Sync`);
    guard(fs.promises, name);
}
for (const owner of [fs, fs.promises]) {
    guard(owner, 'rename', [0, 1]);
    guard(owner, 'copyFile', [1]);
}
guard(fs, 'renameSync', [0, 1]);
guard(fs, 'copyFileSync', [1]);
guard(fs, 'createWriteStream');
