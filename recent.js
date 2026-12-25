/**
 * recent.js - Files the user opened in the desktop app, newest first.
 * The page only sees names and keys. The paths stay here, so the page can never name a file.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MAX_FILES = 20;

function createRecent(storeFile) {
    /** [{ key, path, size }] */
    function load() {
        try {
            const files = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
            return files.filter(file => typeof file.key === 'string' && typeof file.path === 'string');
        } catch (e) {
            return []; // first start, or a damaged file
        }
    }
    const save = (files) => fs.writeFileSync(storeFile, JSON.stringify(files));

    return {
        add(filePath, size) {
            const others = load().filter(file => file.path !== filePath);
            save([{ key: crypto.randomUUID(), path: filePath, size }, ...others].slice(0, MAX_FILES));
        },
        /** Files that were moved or deleted are left out. */
        async list() {
            const files = load();
            const found = await Promise.all(files.map(file => fs.promises.access(file.path).then(() => true, () => false)));
            return files.filter((file, i) => found[i]).map(({ key, path: filePath, size }) => ({ key, name: path.basename(filePath), size }));
        },
        pathOf: (key) => load().find(file => file.key === key)?.path ?? null,
        clear: () => save([]),
    };
}

module.exports = { createRecent };
