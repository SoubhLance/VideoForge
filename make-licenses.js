/**
 * make-licenses.js - Writes licenses/packages-LICENSES.txt: every npm package that is part of the app, with its license.
 *
 * Usage: npm run licenses   (after a package was added or updated)
 *
 * A test fails if the file is not up to date.
 */
const fs = require('fs');
const path = require('path');

const TARGET = path.join(__dirname, 'licenses', 'packages-LICENSES.txt');
const LINE = '='.repeat(78);

const MIT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the 'Software'), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;
// Packages that have their license only in their README
const IN_README = { 'cookie-signature': `(The MIT License)\n\nCopyright (c) 2012 LearnBoost <tj@learnboost.com>\n\n${MIT}` };

/** [{ name, version, license, folder }] of everything that npm puts into the app, sorted by name. */
function shippedPackages() {
    const { packages } = JSON.parse(fs.readFileSync(path.join(__dirname, 'package-lock.json'), 'utf8'));
    return Object.entries(packages).filter(([folder, { dev, optional }]) => folder && !dev && !optional)
        .map(([folder, { version, license }]) => ({ name: folder.split('node_modules/').pop(), version, license, folder }))
        .sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1));
}

function textOf({ name, version, license, folder }) {
    const dir = path.join(__dirname, folder);
    const about = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const files = fs.readdirSync(dir).filter(file => /^(licen[sc]e|copying|notice)/i.test(file)).sort();
    const text = files.map(file => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n').trim()).join('\n\n') || IN_README[name];
    if (!text) throw new Error(`${name} ${version} has no license file. Add its text to IN_README.`);
    const kind = license || [about.license?.type || about.license || (about.licenses || []).map(({ type }) => type)].flat().join(', ');
    return `${LINE}\n${name} ${version} (${kind})\nhttps://www.npmjs.com/package/${name}\n${LINE}\n\n${text}\n`;
}

function make() {
    const list = shippedPackages();
    return `The npm packages in VideoForge\n\nThese ${list.length} packages are part of the app, unchanged. Their licenses follow.\n\n${list.map(textOf).join('\n')}`;
}

if (require.main === module) {
    fs.writeFileSync(TARGET, make().replace(/\n/g, '\r\n'));
    console.log(`Wrote ${TARGET}`);
}

module.exports = { TARGET, shippedPackages, make };
