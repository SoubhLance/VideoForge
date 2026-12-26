/**
 * project-session.js - The project that is open: save, open, autosave and recovery.
 *
 * The page has the edit, but never a path. This side adds the paths of the videos when it saves,
 * and takes them out again when it opens. main.js connects both, and the dialogs.
 */
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const files = require('./project-file');
const { usedMedia } = require('./public/project');
const { createAutosave } = require('./autosave');
const { plainError } = require('./storage');

/**
 * options: { dir: for the autosave, server: () => server.js, recent, delayMs,
 *            dialogs: { open(), save(suggestion), locate(name) }: a path or null,
 *            askNetwork(place): may this computer be contacted?, onProblem(text) }
 */
function createProjects({ dir, server, recent, dialogs, askNetwork, onProblem, delayMs }) {
    const autosave = createAutosave(dir, { onProblem, delayMs });
    let current = null; // { path, hash } of the open project file
    let videos = new Map(); // media id → { path, size, modified }
    let waiting = null; // { ticket, file, content, hash }: read, but not opened yet
    let picked = null;  // where to save, while the page asks about replacing

    const nameOf = (file) => path.basename(file, path.extname(file));

    /** What a file needs, from the edit in the page. files: { media id: id of the imported file } */
    function contentOf({ project, settings, outputName, files: imported = {} }, folder) {
        const media = project.media.map((entry) => {
            const job = server().jobs.get(imported[entry.id]);
            if (job) {
                const stat = fs.statSync(job.inputPath, { throwIfNoEntry: false });
                const old = videos.get(entry.id);
                videos.set(entry.id, stat ? { path: job.inputPath, size: stat.size, modified: Math.round(stat.mtimeMs) }
                    : old?.path === job.inputPath ? old : { path: job.inputPath, size: 0, modified: 0 });
            }
            const video = videos.get(entry.id);
            if (!video) throw new files.ProjectError('The place of the video is not known. Please import it again.');
            return { ...entry, ...video, relative: folder ? files.relativePath(folder, video.path) : '' };
        });
        return { project: { ...project, media }, settings, outputName };
    }

    // ─── Videos ─────────────────────────────────────────────────────
    /** The first place where the video is: { file } to open, or { reason } why it is missing. */
    async function findVideo(media, folder, allowed) {
        let reason = 'It was moved, renamed or deleted.';
        for (const place of [media.path, folder && files.fromRelative(folder, media.relative)]) {
            const kind = place && files.pathKind(place);
            if (!kind) continue;
            if (kind === 'network') {
                const computer = place.replaceAll('/', '\\').replace(/^\\+(?:[?.]\\+(?:GLOBALROOT\\.*?)?UNC\\+)?/i, '').split('\\').slice(0, 2).join('\\').toLowerCase();
                if (!allowed.has(computer)) allowed.set(computer, await askNetwork(`\\\\${computer}`) === true);
                if (!allowed.get(computer)) {
                    reason = 'It is on another computer, and VideoForge did not connect to it.';
                    continue;
                }
            }
            const stat = await fs.promises.stat(place).catch(() => null);
            if (!stat?.isFile()) continue;
            try {
                return { file: server().importFile(place), path: place, size: stat.size, modified: Math.round(stat.mtimeMs) };
            } catch (err) {
                reason = err.message;
            }
        }
        return { reason };
    }

    /** What the page needs to show a project. */
    async function present({ project, settings, outputName }, folder, name) {
        const allowed = new Map();
        const found = [];
        videos = new Map();
        for (const media of project.media) {
            const { file, reason, ...video } = await findVideo(media, folder, allowed);
            videos.set(media.id, file ? video : { path: media.path, size: media.size, modified: media.modified });
            found.push({ id: media.id, file: file || null, reason, folder: path.dirname(media.path), changed: Boolean(file) && media.size > 0 && video.size !== media.size });
        }
        const media = project.media.map(({ relative, ...entry }) => ({ ...entry, path: '' }));
        return { name, project: { ...project, media }, settings, outputName, videos: found };
    }

    // ─── Open ───────────────────────────────────────────────────────
    /** Read a file. Nothing is opened yet, so the page can ask about unsaved work first. */
    async function read(file) {
        if (!file) return null;
        try {
            if (path.extname(file).toLowerCase() !== files.ENDING) throw new files.ProjectError('This is not a VideoForge project.');
            waiting = { ticket: randomUUID(), file, ...await files.read(file, server().ALLOWED_EXTS) };
            return { ticket: waiting.ticket, name: nameOf(file) };
        } catch (err) {
            if (!(err instanceof files.ProjectError)) console.error('[Project]', err);
            return { error: err instanceof files.ProjectError ? err.message : 'The project file cannot be read.', name: path.basename(file) };
        }
    }

    async function load(ticket) {
        if (waiting?.ticket !== ticket) return { error: 'Please open the project again.' };
        const { file, content, hash } = waiting;
        waiting = null;
        close();
        current = { path: file, hash };
        recent.add(file, 0);
        return present(content, path.dirname(file), nameOf(file));
    }

    /** The user looks for a missing video. Resolves to the imported file, { error } or null. */
    async function locate(mediaId) {
        const known = videos.get(mediaId);
        const file = known && await dialogs.locate(path.basename(known.path));
        if (!file) return null;
        try {
            return server().importFile(file);
        } catch (err) {
            return { error: err.message };
        }
    }

    /** Forget the open project. The user saved it or does not want it. */
    function close() {
        autosave.end();
        current = null;
        videos = new Map();
    }

    // ─── Save ───────────────────────────────────────────────────────
    /**
     * as: ask for a place. confirmed: the page asked about replacing.
     * Resolves to { name } when it is saved, or to { cancelled }, { error }, { replace: name } or { changed: name }.
     */
    async function save({ data, as = false, confirmed = false }) {
        try {
            let target = !as && current?.path;
            if (confirmed && picked) target = picked;
            picked = null;
            if (!target) {
                contentOf(data, null); // learns where the video is, for the suggestion
                const video = videos.get((usedMedia(data.project)[0] || data.project.media[0]).id);
                const chosen = await dialogs.save(current?.path || path.join(path.dirname(video.path), nameOf(video.path) + files.ENDING));
                if (!chosen) return { cancelled: true };
                target = files.withEnding(chosen);
                const problem = files.whyNotReplace(target);
                if (problem) return { error: problem };
                // The system dialog asked about the name without the ending
                if (target !== chosen && fs.existsSync(target)) {
                    picked = target;
                    return { replace: path.basename(target) };
                }
            } else {
                const problem = files.whyNotReplace(target);
                if (problem) return { error: problem };
                if (!confirmed && target === current?.path && ![null, current.hash].includes(files.hashOf(target))) {
                    picked = target;
                    return { changed: path.basename(target) };
                }
            }
            const content = contentOf(data, path.dirname(target));
            files.check(JSON.parse(files.toText(content)), server().ALLOWED_EXTS); // never write what cannot be opened again
            const hash = files.write(target, content);
            autosave.end();
            current = { path: target, hash };
            recent.add(target, 0);
            return { name: nameOf(target) };
        } catch (err) {
            if (!(err instanceof files.ProjectError)) console.error('[Project]', err);
            return { error: plainError(err) };
        }
    }

    // ─── Autosave ───────────────────────────────────────────────────
    /** The page tells every change. state: { data, name }, or null if everything is saved. */
    function update(state) {
        autosave.update(state && (() => ({
            name: state.name, projectPath: current?.path || null, hash: current?.hash || null,
            ...contentOf(state.data, current ? path.dirname(current.path) : null),
        })));
    }

    function listRecovery() {
        const { copies, damaged } = autosave.list();
        return { damaged, copies: copies.map(({ session, name, savedAt, older }) => ({ session, name: String(name), savedAt, older })) };
    }

    /** Go on with the work of a crash. Its copy stays until the work is saved or discarded. */
    async function recover(session) {
        const copy = autosave.list().copies.find(other => other.session === session);
        if (!copy) return { error: 'This copy is not there any more.' };
        try {
            const { project, settings, outputName, projectPath, hash } = copy;
            const content = files.check({ app: 'VideoForge', type: 'project', version: files.VERSION, project, settings, outputName }, server().ALLOWED_EXTS);
            autosave.recover(session);
            const saved = typeof projectPath === 'string' && files.pathKind(projectPath) && path.extname(projectPath).toLowerCase() === files.ENDING;
            current = saved ? { path: projectPath, hash } : null;
            return { ...await present(content, saved && files.pathKind(projectPath) === 'file' ? path.dirname(projectPath) : null, saved ? nameOf(projectPath) : null), recovered: true, older: copy.older };
        } catch (err) {
            return { error: err.message };
        }
    }

    return {
        read, load, locate, save, close, update, listRecovery, recover, discardRecovery: session => autosave.discard(session),
        openDialog: async () => read(await dialogs.open()),
        flush: () => autosave.flush(), leave: () => autosave.leave(),
    };
}

module.exports = { createProjects };
