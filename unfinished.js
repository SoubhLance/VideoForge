/**
 * unfinished.js - Remembers the .part file of every export until the export has ended.
 *
 * After a crash the user sees a list of them and decides. Only files that were noted here are
 * ever shown or deleted. Nothing is searched for.
 */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const paths = require('./paths');
const { writeSafely } = require('./storage');

// As storage.partPathFor() makes them: name, id of the export, .part and the ending of a format
const PART_NAME = /\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.part\.(?:mp4|avi|mkv|mov|webm|flv|3gp|mpeg|gif|mp3|wav|aac|flac)$/i;
const isPart = (file) => typeof file === 'string' && path.isAbsolute(file) && PART_NAME.test(path.basename(file));

let earlier = []; // of a VideoForge that did not end well: [{ id, part, startedAt }]
let current = []; // of this one

function save() {
    if (!paths.partsFile) return;
    try {
        writeSafely(paths.partsFile, JSON.stringify([...earlier, ...current]));
    } catch (e) {
        console.warn(`[Output] Could not note an unfinished file: ${e.message}`);
    }
}

/** At the start, before any export. */
function load() {
    current = [];
    try {
        earlier = JSON.parse(fs.readFileSync(paths.partsFile, 'utf8')).filter(entry => typeof entry?.id === 'string' && isPart(entry.part));
    } catch (e) {
        earlier = []; // first start, or a damaged file
    }
}

function begin(part) {
    current.push({ id: randomUUID(), part, startedAt: Date.now() });
    save();
}

/** The export has ended. kept: the file is complete, only its name is not. */
function end(part, kept = false) {
    if (!kept && fs.existsSync(part)) return; // could not be deleted, so ask at the next start
    current = current.filter(entry => entry.part !== part);
    save();
}

/** null if the file is gone, undefined if its folder cannot be reached now. */
async function statOf(part) {
    try {
        const stat = await fs.promises.lstat(part);
        return stat.isFile() ? stat : null;
    } catch (e) {
        return fs.promises.access(path.dirname(part)).then(() => null, () => undefined);
    }
}

/** What a crash left: [{ id, name, folder, size, startedAt }]. */
async function list() {
    const found = await Promise.all(earlier.map(async entry => ({ entry, stat: await statOf(entry.part) })));
    const gone = found.filter(({ stat }) => stat === null).map(({ entry }) => entry);
    if (gone.length) {
        earlier = earlier.filter(entry => !gone.includes(entry));
        save();
    }
    return found.filter(({ stat }) => stat).map(({ entry: { id, part, startedAt }, stat }) => (
        { id, name: path.basename(part), folder: path.dirname(part), size: stat.size, startedAt }));
}

/** Delete these files of the list. Resolves to { removed, failed: names }. */
async function remove(ids) {
    const failed = [];
    let removed = 0;
    for (const entry of earlier.filter(({ id }) => ids.includes(id))) {
        try {
            if (!isPart(entry.part) || !(await fs.promises.lstat(entry.part)).isFile()) throw new Error('This is not an unfinished export');
            await fs.promises.rm(entry.part, { maxRetries: 5, retryDelay: 100 });
            removed++;
            earlier = earlier.filter(other => other !== entry);
        } catch (e) {
            failed.push(path.basename(entry.part));
        }
    }
    save();
    return { removed, failed };
}

/** Leave these files where they are, and do not ask again. */
function keep(ids) {
    earlier = earlier.filter(({ id }) => !ids.includes(id));
    save();
}

module.exports = { load, begin, end, list, remove, keep, isPart };
