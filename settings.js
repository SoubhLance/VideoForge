/**
 * settings.js - Choices that stay after a restart, kept in settings.json.
 *
 * The page gets the theme from the server and the window gets it from
 * main.js, so both have the right colours before the first paint.
 */
const fs = require('fs');
const paths = require('./paths');

/** Page background of each theme. The full colours are in public/themes.css. */
const THEMES = {
    dark: '#0b0c0e',
    dusk: '#161e2f',
    ocean: '#0a1b2e',
    forest: '#051f20',
    arctic: '#c4d2e1',
};

const DEFAULTS = { theme: 'dark' };
const isValid = {
    theme: (value) => typeof value === 'string' && Object.hasOwn(THEMES, value),
};

const listeners = [];

/** Unknown or damaged values fall back to the default. */
function load() {
    let saved = null;
    try {
        saved = JSON.parse(fs.readFileSync(paths.settingsFile, 'utf8'));
    } catch (e) { /* first start, or a damaged file */ }

    const settings = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
        if (isValid[key](saved?.[key])) settings[key] = saved[key];
    }
    return settings;
}

/** Change some settings and return all of them. */
function save(changes) {
    for (const [key, value] of Object.entries(changes)) {
        if (!Object.hasOwn(isValid, key) || !isValid[key](value)) throw new Error(`Invalid setting: ${key}`);
    }
    const settings = { ...load(), ...changes };

    // Rename, so a crash cannot leave half a file
    const temp = `${paths.settingsFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(settings, null, 2));
    fs.renameSync(temp, paths.settingsFile);

    listeners.forEach(listener => listener(settings));
    return settings;
}

/** Calls listener(settings) after each change. */
const onChange = (listener) => listeners.push(listener);

module.exports = { THEMES, load, save, onChange };
