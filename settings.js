/** settings.js - Choices that stay after a restart, kept in settings.json. */
const fs = require('fs');
const path = require('path');
const paths = require('./paths');

/** { outputDir }. Everything else in the file, such as a theme from an older version, is ignored. */
function load() {
    try {
        const { outputDir } = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
        if (typeof outputDir === 'string' && path.isAbsolute(outputDir)) return { outputDir };
    } catch (e) { /* first start, or a damaged file */ }
    return { outputDir: null };
}

function save(settings) {
    // Rename, so a crash cannot leave half a file
    const temp = `${paths.settingsFile}.tmp`;
    fs.mkdirSync(path.dirname(temp), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(settings, null, 2));
    fs.renameSync(temp, paths.settingsFile);
}

module.exports = { load, save };
