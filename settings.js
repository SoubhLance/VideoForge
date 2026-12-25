/** settings.js - Choices that stay after a restart, kept in settings.json. */
const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const ENCODERS = ['gpu', 'cpu'];

/** { outputDir, encoder }. Everything else in the file, such as a theme from an older version, is ignored. */
function load() {
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8')); } catch (e) { /* first start, or a damaged file */ }
    const { outputDir, encoder } = saved || {};
    return {
        outputDir: typeof outputDir === 'string' && path.isAbsolute(outputDir) ? outputDir : null,
        encoder: ENCODERS.includes(encoder) ? encoder : 'gpu',
    };
}

/** Save some settings and keep the others. */
function save(changes) {
    // Rename, so a crash cannot leave half a file
    const temp = `${paths.settingsFile}.tmp`;
    fs.mkdirSync(path.dirname(temp), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify({ ...load(), ...changes }, null, 2));
    fs.renameSync(temp, paths.settingsFile);
}

module.exports = { ENCODERS, load, save };
