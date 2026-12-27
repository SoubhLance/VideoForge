/**
 * autosave.js - A copy of the work that was not saved yet, in the app's own folder.
 *
 * Every start of the app writes under a new name, so it never writes over the copy of another
 * one. The copy before the newest is kept too. A copy that was recovered stays until the user has
 * saved or discarded the work: the new copies only say which older one they replace.
 *
 *   <session>.json            the newest copy
 *   <session>.previous.json   the one before it
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ownerTag, writeTemp, plainError } = require('./storage');

const FILE = /^(\d+-[0-9a-f]{8})(\.previous)?\.json$/;
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** delayMs: how long after a change it is written. onProblem(text): it could not be written. */
function createAutosave(dir, { delayMs = 1000, onProblem = () => {} } = {}) {
    let session = ownerTag();
    let replaces = []; // older sessions with the same work
    let build = null;  // makes the content: { name, ... }. null: nothing is unsaved
    let timer = null;
    let last = null;   // what was written
    let failed = false;

    const newest = (name) => path.join(dir, `${name}.json`);
    const previous = (name) => path.join(dir, `${name}.previous.json`);

    /** { savedAt, replaces, name, ... }, or null if it is missing or damaged. */
    function read(file) {
        try {
            const { check, body } = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (typeof body !== 'string' || sha256(body) !== check) return null;
            const copy = JSON.parse(body);
            return Number.isFinite(copy.savedAt) && Array.isArray(copy.replaces) ? copy : null;
        } catch (e) {
            return null;
        }
    }

    function removeSession(name) {
        for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
            if (file.startsWith(`${name}.`)) fs.rmSync(path.join(dir, file), { force: true, maxRetries: 5, retryDelay: 100 });
        }
    }

    function write() {
        clearTimeout(timer);
        timer = null;
        if (!build) return null;
        try {
            const content = build();
            const text = JSON.stringify(content);
            if (text === last) return null;
            const body = JSON.stringify({ savedAt: Date.now(), replaces, ...content });
            fs.mkdirSync(dir, { recursive: true });
            const temp = writeTemp(newest(session), JSON.stringify({ check: sha256(body), body }));
            // From here on nothing is written any more, only renamed
            if (fs.existsSync(newest(session))) fs.renameSync(newest(session), previous(session));
            fs.renameSync(temp, newest(session));
            last = text;
            failed = false;
            return null;
        } catch (err) {
            const problem = `The automatic copy could not be written. ${plainError(err)}`;
            if (!failed) onProblem(problem);
            failed = true;
            return problem;
        }
    }

    function startSession() {
        clearTimeout(timer);
        session = ownerTag();
        replaces = [];
        build = timer = last = null;
    }

    return {
        /** The work changed. makeContent: null if everything is saved now. */
        update(makeContent) {
            build = makeContent;
            clearTimeout(timer);
            timer = null;
            if (build) timer = setTimeout(write, delayMs);
            else if (!replaces.length) { // work that was recovered needs a clear answer first, see end()
                removeSession(session);
                last = null;
            }
        },
        /** Write now. Returns a message if that did not work. */
        flush: write,
        /** The user saved or discarded the work. */
        end() {
            const names = [session, ...replaces];
            startSession();
            names.forEach(removeSession);
        },
        /** The page is gone, but the app goes on: keep the work like after a crash. */
        leave() {
            write();
            startSession();
        },
        /** Work of earlier sessions, newest first: { copies: [{ session, older, savedAt, name, ... }], damaged }. */
        list() {
            const names = new Set((fs.existsSync(dir) ? fs.readdirSync(dir) : []).map(file => file.match(FILE)?.[1]).filter(name => name && name !== session));
            const copies = [];
            let damaged = 0;
            for (const name of names) {
                const copy = read(newest(name));
                const before = copy ? null : read(previous(name));
                if (copy || before) {
                    copies.push({ ...(copy || before), session: name, older: !copy });
                    continue;
                }
                damaged++;
                for (const file of [newest(name), previous(name)]) if (fs.existsSync(file)) fs.renameSync(file, `${file}.damaged`); // do not ask about it at every start
            }
            const replaced = new Set(copies.flatMap(copy => copy.replaces));
            return { copies: copies.filter(copy => !replaced.has(copy.session)).sort((a, b) => b.savedAt - a.savedAt), damaged };
        },
        /** Go on with the work of an earlier session. Its files stay until end(). */
        recover(name) {
            const copy = this.list().copies.find(other => other.session === name);
            if (!copy) return null;
            startSession();
            replaces = [name, ...copy.replaces];
            return copy;
        },
        discard(name) {
            const copy = this.list().copies.find(other => other.session === name);
            if (copy) [name, ...copy.replaces].forEach(removeSession);
        },
    };
}

module.exports = { createAutosave };
