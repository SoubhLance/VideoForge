/**
 * Checks that a build has the right version and exactly the files of this checkout.
 *
 * Usage: node .github/scripts/check-build.js <win-unpacked folder>
 *
 * It prints one fingerprint of everything in the build. A local build and the one of GitHub are the same if both
 * fingerprints are. The installers themselves always differ, because times are saved in them.
 */
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const asar = require('@electron/asar');

const root = path.resolve(__dirname, '..', '..');
const build = path.resolve(process.argv[2]);
const { version } = require(path.join(root, 'package.json'));
const TEXT = /\.(js|json|css|html|txt|md|svg|param)$|[\\/]LICENSE$/i;
const lines = [];

/** Git can save text files with other line ends on another PC. That is no difference. */
const read = (data, name) => (TEXT.test(name) ? Buffer.from(data.toString('latin1').replace(/\r\n/g, '\n'), 'latin1') : data);
const add = (name, data) => lines.push(`${crypto.createHash('sha256').update(read(data, name)).digest('hex')} ${name.replace(/\\/g, '/')}`);
const filesIn = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));

const archive = path.join(build, 'resources', 'app.asar');
let own = 0;
for (const entry of asar.listPackage(archive)) {
    const name = entry.replace(/^[\\/]/, '');
    if (asar.statFile(archive, name).files) continue; // a folder
    const data = asar.extractFile(archive, name);
    add(`app/${name}`, data);
    if (name.startsWith('node_modules')) continue;
    if (name === 'package.json') {
        assert.equal(JSON.parse(data).version, version, 'the version in the app');
        continue; // electron-builder leaves out what the app does not need
    }
    assert.ok(read(data, name).equals(read(fs.readFileSync(path.join(root, name)), name)), `${name} is not the one of this checkout`);
    own++;
}
for (const file of filesIn(build)) {
    const name = path.relative(build, file);
    // The app archive was read above, and its checksum is written into the program. Only a build with the installer has the last one.
    if (file !== archive && !['VideoForge.exe', path.join('resources', 'app-update.yml')].includes(name)) add(name, fs.readFileSync(file));
}

const fingerprint = crypto.createHash('sha256').update(lines.sort().join('\n')).digest('hex');
console.log(`VideoForge ${version}: ${lines.length} files, ${own} of them from this checkout`);
console.log(`Fingerprint: ${fingerprint}`);
if (process.env.LIST) fs.writeFileSync(process.env.LIST, `${lines.join('\n')}\n`);
