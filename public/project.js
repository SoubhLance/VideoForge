/**
 * project.js - The edit as one plain object, shared by the page and the server.
 *
 * The frame number is the truth: inFrame and outFrame say what a clip keeps, and outFrame is not
 * part of it. start, in and out are whole microseconds, always calculated from the frames.
 * Every edit is a pure function: it gets a project and returns { project, problem }. If it cannot
 * be done, problem says why and the project is the same object as before.
 *
 * Project: { version, nextId, output: { width, height, fps }, media: [...], layers: [...] }
 * Media:   { id, path, name, kind, duration, width, height, fps, frames, numbering, hasSound, size, modified }
 * Layer:   { id, type, main, name, muted, hidden, locked, items: [...] }, front first
 * Item:    { id, mediaId, inFrame, outFrame, start, in, out }
 */
const VideoForgeProject = (() => {
    const VERSION = 1;
    const LAYER_TYPES = ['video', 'text', 'shape', 'drawing', 'sound'];
    const MAX_ITEMS = 10000;
    const MAX_FRAMES = 1e8; // more than 9 days at 120 fps

    // ─── Times ──────────────────────────────────────────────────────
    const parseFps = (fps) => {
        const [num, den = 1] = String(fps).split('/').map(Number);
        return { num, den };
    };
    /** Microseconds. Always from the whole number of frames, so nothing adds up to an error. */
    const toMicroseconds = (frames, fps) => {
        const { num, den } = parseFps(fps);
        return Math.round(frames * den * 1e6 / num);
    };
    const toFrame = (microseconds, fps) => {
        const { num, den } = parseFps(fps);
        return Math.round(microseconds * num / (den * 1e6));
    };

    // ─── Look things up ─────────────────────────────────────────────
    const mainLayer = (project) => project.layers.find(layer => layer.main);
    const mediaOf = (project, item) => project.media.find(media => media.id === item.mediaId);
    const lengthOf = (item) => item.outFrame - item.inFrame;
    const totalFrames = (project) => mainLayer(project).items.reduce((sum, item) => sum + lengthOf(item), 0);
    const duration = (project) => toMicroseconds(totalFrames(project), project.output.fps);

    function find(project, itemId) {
        for (const layer of project.layers) {
            const index = layer.items.findIndex(item => item.id === itemId);
            if (index >= 0) return { layer, index, item: layer.items[index], media: mediaOf(project, layer.items[index]) };
        }
        return null;
    }

    /** What the main layer shows at a frame of the timeline: { item, frame } in the source, or null after the end. */
    function frameAt(project, timelineFrame) {
        let start = 0;
        for (const item of mainLayer(project).items) {
            if (timelineFrame >= start && timelineFrame < start + lengthOf(item)) return { item, frame: item.inFrame + timelineFrame - start };
            start += lengthOf(item);
        }
        return null;
    }

    // ─── Make a project ─────────────────────────────────────────────
    /** The only place that works out start, in and out. In the main layer clips sit end to end. */
    function withTimes(project, layer) {
        let frames = 0;
        const items = layer.items.map((item) => {
            const { fps } = mediaOf(project, item);
            const start = layer.main ? toMicroseconds(frames, project.output.fps) : item.start;
            frames += lengthOf(item);
            return { ...item, start, in: toMicroseconds(item.inFrame, fps), out: toMicroseconds(item.outFrame, fps) };
        });
        return { ...layer, items };
    }

    const replaceLayer = (project, old, layer) => ({ ...project, layers: project.layers.map(other => (other === old ? withTimes(project, layer) : other)) });

    /** One video, whole and in the main layer. media has no id yet. */
    function create(media) {
        const project = {
            version: VERSION, nextId: 4,
            output: { width: media.width, height: media.height, fps: media.fps },
            media: [{ ...media, id: 'm1', kind: 'video', duration: toMicroseconds(media.frames, media.fps) }],
            layers: [],
        };
        const layer = {
            id: 'l2', type: 'video', main: true, name: 'Video', muted: false, hidden: false, locked: false,
            items: [{ id: 'i3', mediaId: 'm1', inFrame: 0, outFrame: media.frames }],
        };
        return { ...project, layers: [withTimes(project, layer)] };
    }

    // ─── Edits ──────────────────────────────────────────────────────
    const refuse = (project, problem) => ({ project, problem });

    /** Find an item that may be changed. */
    function editable(project, itemId) {
        const found = find(project, itemId);
        if (!found) return { problem: 'This clip is not in the timeline.' };
        if (found.layer.locked) return { problem: `The layer ${found.layer.name} is locked.` };
        return found;
    }

    /** Move one end of a clip. edge: 'in' or 'out'. frame: in the source, moved into what is possible. */
    function trim(project, itemId, edge, frame) {
        const { problem, layer, item, media } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        if (item.inFrame >= media.frames) return refuse(project, 'This clip lies after the end of the video. Delete it.');
        if (!Number.isFinite(frame) || !['in', 'out'].includes(edge)) return refuse(project, 'This is not a place in the clip.');
        const wanted = Math.round(frame);
        const changed = edge === 'in'
            ? { ...item, inFrame: Math.max(0, Math.min(item.outFrame - 1, media.frames - 1, wanted)) }
            : { ...item, outFrame: Math.min(media.frames, Math.max(item.inFrame + 1, wanted)) };
        if (changed.inFrame === item.inFrame && changed.outFrame === item.outFrame) return refuse(project, null);
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.map(other => (other === item ? changed : other)) }), problem: null };
    }

    /** Cut a clip in two in front of a frame of the source. The first part keeps the id. */
    function split(project, itemId, frame) {
        const { problem, layer, index, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        if (!Number.isInteger(frame) || frame < item.inFrame || frame > item.outFrame) return refuse(project, 'The playhead is not inside this clip.');
        if (frame === item.inFrame || frame === item.outFrame) return refuse(project, 'There is nothing to split at the edge of a clip.');
        const parts = [{ ...item, outFrame: frame }, { ...item, id: `i${project.nextId}`, inFrame: frame }];
        const items = [...layer.items.slice(0, index), ...parts, ...layer.items.slice(index + 1)];
        return { project: { ...replaceLayer(project, layer, { ...layer, items }), nextId: project.nextId + 1 }, problem: null };
    }

    /** Take a clip out. In the main layer the clips after it move up. */
    function remove(project, itemId) {
        const { problem, layer, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.filter(other => other !== item) }), problem: null };
    }

    /** Give a clip another place in its layer. index: its place when it is done, 0 is the first. */
    function move(project, itemId, index) {
        const { problem, layer, index: old, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        if (!Number.isInteger(index)) return refuse(project, 'This is not a place in the timeline.');
        const place = Math.max(0, Math.min(layer.items.length - 1, index));
        if (place === old) return refuse(project, null);
        const items = layer.items.filter(other => other !== item);
        items.splice(place, 0, item);
        return { project: replaceLayer(project, layer, { ...layer, items }), problem: null };
    }

    // ─── Another numbering ──────────────────────────────────────────
    /** Clips that end after the last frame of their video. Only possible after renumber(). */
    const outsideOf = (project) => mainLayer(project).items.filter(item => item.outFrame > mediaOf(project, item).frames);

    /**
     * Fit a project to a video that was counted again: { project, change }. found: { frames, fps, numbering, ... }.
     * change is null if nothing is different, or says what: { before, after: { frames, fps }, outside: clips }.
     * Every clip stays. Its frames keep their numbers, or their times if the frame rate is another
     * one. What went up to the end of the video still does. A clip after the new end stays as it is.
     */
    function renumber(project, found) {
        const media = project.media[0];
        const keys = ['frames', 'numbering', 'fps', 'width', 'height', 'hasSound'];
        if (keys.every(key => media[key] === found[key])) return { project, change: null };
        const [old, now] = [parseFps(media.fps), parseFps(found.fps)];
        const [up, down] = [old.den * now.num, old.num * now.den];
        const place = (frame) => (up === down ? frame : Math.round(frame * up / down));
        const fit = (item) => {
            if (item.mediaId !== media.id) return item;
            const inFrame = place(item.inFrame);
            const toEnd = item.outFrame === media.frames && inFrame < found.frames;
            return { ...item, inFrame, outFrame: toEnd ? found.frames : Math.max(inFrame + 1, place(item.outFrame)) };
        };
        const { width, height, fps } = found;
        const next = {
            ...project, output: { width, height, fps },
            media: [{ ...media, ...Object.fromEntries(keys.map(key => [key, found[key]])), duration: toMicroseconds(found.frames, fps) }, ...project.media.slice(1)],
        };
        const result = { ...next, layers: project.layers.map(layer => withTimes(next, { ...layer, items: layer.items.map(fit) })) };
        return { project: result, change: { before: { frames: media.frames, fps: media.fps }, after: { frames: found.frames, fps }, outside: outsideOf(result).length } };
    }

    // ─── Undo and redo ──────────────────────────────────────────────
    // { past, present, future, dragStart }. dragStart: the project before a drag that has not ended.
    const createHistory = (project) => ({ past: [], present: project, future: [], dragStart: null });

    /** Show a change while the user drags. It is no step of its own. */
    const drag = (history, project) => ({ ...history, present: project, dragStart: history.dragStart || history.present });

    /** Finish an edit. A whole drag is one step, and an edit that changed nothing is none. */
    function commit(history, project = history.present) {
        const before = history.dragStart || history.present;
        if (project === before || JSON.stringify(project) === JSON.stringify(before)) return { ...history, present: before, dragStart: null };
        return { past: [...history.past, before], present: project, future: [], dragStart: null };
    }

    const cancelDrag = (history) => (history.dragStart ? { ...history, present: history.dragStart, dragStart: null } : history);

    function undo(history) {
        const { past, present, future, dragStart } = cancelDrag(history);
        if (!past.length) return { past, present, future, dragStart };
        return { past: past.slice(0, -1), present: past.at(-1), future: [present, ...future], dragStart };
    }

    function redo(history) {
        const { past, present, future, dragStart } = cancelDrag(history);
        if (!future.length) return { past, present, future, dragStart };
        return { past: [...past, present], present: future[0], future: future.slice(1), dragStart };
    }

    // ─── Export ─────────────────────────────────────────────────────
    /**
     * What the export keeps: [{ mediaId, in, out }] in frames of the source. Parts that touch
     * there, like after a split with nothing removed, are one part. So a split alone never
     * changes the picture, not even with filters that look at neighbouring frames.
     */
    function keptParts(project) {
        const parts = [];
        for (const { mediaId, inFrame, outFrame } of mainLayer(project).items) {
            const last = parts.at(-1);
            if (last && last.mediaId === mediaId && last.out === inFrame) last.out = outFrame;
            else parts.push({ mediaId, in: inFrame, out: outFrame });
        }
        return parts;
    }

    /** One whole video. It is exported without any cutting. */
    function isUnedited(project) {
        const parts = keptParts(project);
        return project.layers.length === 1 && parts.length === 1 && parts[0].in === 0 && parts[0].out === project.media.find(({ id }) => id === parts[0].mediaId).frames;
    }

    const ITEM_KEYS = ['id', 'mediaId', 'inFrame', 'outFrame', 'start', 'in', 'out'];

    /** Why this version cannot export a valid project, or null. Nothing is ever left out silently. */
    function exportProblem(project) {
        const main = mainLayer(project);
        const other = project.layers.find(layer => layer !== main && layer.items.length);
        if (other) return `This version cannot export the layer ${other.name}.`;
        if (main.hidden || main.muted) return 'This version cannot export a hidden or muted video layer.';
        if (outsideOf(project).length) return 'A clip lies after the end of its video. Trim or delete it first.';
        if (!main.items.length) return 'The timeline is empty, so there is nothing to export.';
        if (new Set(main.items.map(item => item.mediaId)).size > 1) return 'This version cannot join different videos.';
        const extra = main.items.flatMap(item => Object.keys(item)).find(key => !ITEM_KEYS.includes(key));
        if (extra) return `This version cannot export the clip setting ${extra}.`;
        const { width, height, fps } = mediaOf(project, main.items[0]);
        const { output } = project;
        if (output.width !== width || output.height !== height || output.fps !== fps) return 'This version cannot change the size or frame rate of a project.';
        return null;
    }

    // ─── Check a project from outside ───────────────────────────────
    const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    const isCount = (value, max = MAX_FRAMES) => Number.isInteger(value) && value >= 1 && value <= max;
    const isText = (value) => typeof value === 'string' && value.length > 0 && value.length < 5000;
    const isFps = (value) => typeof value === 'string' && /^\d{1,9}(\/\d{1,9})?$/.test(value) && parseFps(value).num > 0 && parseFps(value).den > 0;
    const isUnique = (list) => new Set(list.map(({ id }) => id)).size === list.length;

    /** Why this is not a valid project, or null. Its times are not trusted: see normalize(). allowOutside: see outsideOf(). */
    function validate(project, { allowOutside = false } = {}) {
        if (!isObject(project)) return 'This is not a project.';
        if (Number.isInteger(project.version) && project.version > VERSION) return 'This project was made with a newer VideoForge.';
        if (project.version !== VERSION) return 'The version of this project is not valid.';
        const { output, media, layers } = project;
        if (!isCount(project.nextId)) return 'The project is damaged.';
        if (!isObject(output) || !isCount(output.width, 100000) || !isCount(output.height, 100000) || !isFps(output.fps)) return 'The output size or frame rate of the project is not valid.';
        if (!Array.isArray(media) || !media.length || media.length > MAX_ITEMS || !media.every(isObject) || !isUnique(media)) return 'The list of videos in the project is not valid.';
        for (const { id, name, frames, numbering, fps, width, height } of media) {
            if (![id, name, numbering].every(isText) || !isCount(frames) || !isFps(fps) || !isCount(width, 100000) || !isCount(height, 100000)) return 'A video in the project is not valid.';
        }
        if (!Array.isArray(layers) || layers.length > MAX_ITEMS || !layers.every(isObject) || !isUnique(layers)) return 'The layers of the project are not valid.';
        if (layers.filter(layer => layer.main).length !== 1) return 'The project needs one main video layer.';
        for (const { id, type, main, name, items, ...rest } of layers) {
            if (!isText(id) || !isText(name) || !LAYER_TYPES.includes(type) || typeof main !== 'boolean' || (main && type !== 'video')) return 'A layer in the project is not valid.';
            if (![rest.muted, rest.hidden, rest.locked].every(value => typeof value === 'boolean')) return `The layer ${name} is not valid.`;
            if (!Array.isArray(items) || !items.every(isObject)) return `The layer ${name} is not valid.`;
        }
        const items = layers.flatMap(layer => layer.items);
        if (items.length > MAX_ITEMS) return `A project can have at most ${MAX_ITEMS} clips.`;
        if (!isUnique(items)) return 'Two clips in the project have the same id.';
        for (const item of items) {
            if (!isText(item.id)) return 'A clip in the project is not valid.';
            if (item.mediaId === undefined && !mainLayer(project).items.includes(item)) continue; // text or a shape
            const source = mediaOf(project, item);
            if (!source) return 'A clip in the project has no video.';
            const { inFrame, outFrame } = item;
            if (!Number.isInteger(inFrame) || !isCount(outFrame) || inFrame < 0 || outFrame <= inFrame || (outFrame > source.frames && !allowOutside)) return 'A clip in the project is outside its video.';
        }
        return null;
    }

    /** A valid project with every time calculated again from its frames. */
    const normalize = (project) => ({
        ...project, layers: project.layers.map(layer => (layer.items.every(item => mediaOf(project, item)) ? withTimes(project, layer) : layer)),
    });

    return {
        VERSION, LAYER_TYPES, MAX_ITEMS, toMicroseconds, toFrame, mainLayer, totalFrames, duration, find, frameAt,
        create, trim, split, remove, move, createHistory, drag, commit, cancelDrag, undo, redo, renumber, outsideOf,
        keptParts, isUnedited, exportProblem, validate, normalize,
    };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeProject;
