/**
 * project.js - The edit as one plain object, shared by the page and the server.
 *
 * The frame number is the truth: inFrame and outFrame say what a clip keeps, and outFrame is not
 * part of it. start, in and out are whole microseconds, always calculated from the frames.
 * Every edit is a pure function: it gets a project and returns { project, problem }. If it cannot
 * be done, problem says why and the project is the same object as before.
 *
 * Project: { version, nextId, output, media: [...], layers: [...] }
 * Output:  { width, height, fps, pickedSize, pickedFps, ratio, picture }. It follows the first clip, see outputFor().
 *          ratio and picture change the shape of the export, see frameSize() and place().
 * Media:   { id, path, name, kind, duration, width, height, fps, frames, numbering, hasSound, size, modified,
 *            displayWidth, displayHeight, sampleRate, channels, layout, hdr }. A sound file has no frames.
 * Layer:   { id, type, main, name, muted, hidden, locked, items: [...] }, front first
 * Item:    { id, mediaId, inFrame, outFrame, start, in, out }
 *
 * Clips from different files are a join. Its timeline counts frames of the output, and a clip with
 * another frame rate repeats or leaves out pictures. layout() is the only place that decides which.
 */
const VideoForgeProject = (() => {
    const VERSION = 3; // 1: one video, without the facts from displayWidth on. 2: without ratio and picture
    const RATIOS = { original: null, '16:9': 16 / 9, '1:1': 1, '9:16': 9 / 16, '2.35:1': 2.35 };
    const PICTURES = ['fit', 'fill', 'stretch'];
    const MAX_SIDE = 16384; // what the encoders can do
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
    const totalFrames = (project) => layout(project).total;
    const duration = (project) => toMicroseconds(totalFrames(project), project.output.fps);

    function find(project, itemId) {
        for (const layer of project.layers) {
            const index = layer.items.findIndex(item => item.id === itemId);
            if (index >= 0) return { layer, index, item: layer.items[index], media: mediaOf(project, layer.items[index]) };
        }
        return null;
    }

    // ─── Places of the clips ────────────────────────────────────────
    const divisor = (a, b) => (b ? divisor(b, a % b) : a);
    const upTo = (a, b) => (a > 0n ? (a + b - 1n) / b : -(-a / b)); // a / b, rounded up
    const placesOf = (fps) => { const { num, den } = parseFps(fps); return { num: BigInt(num), den: BigInt(den) }; };

    /**
     * Places clips end to end on the frames of the output. clips: [{ mediaId, inFrame, outFrame }].
     * Each frame of the output shows the source at the middle of its time, and that time is counted
     * exactly from the start of the timeline. So many joins never add up to an error, and a split
     * alone changes nothing. Adds to every clip:
     * start, length: in frames of the output. frameOf(place): the frame of the source that is shown there.
     * placeOf(frame): the first place of a frame of the source.
     * shift, step: frame n of the clip is first shown at start + ceil((shift + n * step[0]) / step[1])
     * early: seconds from the exact start of the clip to its first frame in the output
     */
    function placeClips(project, clips, outputFps) {
        const output = placesOf(outputFps);
        const rates = new Map([...new Set(clips.map(({ mediaId }) => mediaId))].map(id => [id, placesOf(project.media.find(media => media.id === id).fps)]));
        let base = output.num;
        for (const { num } of rates.values()) base = base / divisor(base, num) * num;
        base *= 2n; // so many parts of a second make everything a whole number
        const half = base * output.den / (2n * output.num);
        const placeAt = (time) => Number(upTo(time - half, 2n * half));
        let time = 0n;
        const placed = clips.map((clip) => {
            const { num, den } = rates.get(clip.mediaId);
            const step = base * den / num;
            const from = time;
            const start = placeAt(from);
            time += BigInt(lengthOf(clip)) * step;
            const shift = from - half - BigInt(start) * 2n * half;
            const common = divisor(divisor(shift < 0n ? -shift : shift, step), 2n * half);
            return {
                clip, start, length: placeAt(time) - start,
                shift: Number(shift / common), step: [Number(step / common), Number(2n * half / common)],
                early: Number(BigInt(start) * 2n * half - from) / Number(base),
                frameOf: (place) => Math.max(clip.inFrame, Math.min(clip.outFrame - 1, clip.inFrame + Number((BigInt(2 * place + 1) * half - from) / step))),
                placeOf: (frame) => placeAt(from + BigInt(frame - clip.inFrame) * step),
            };
        });
        return { clips: placed, total: placeAt(time) };
    }

    const layouts = new WeakMap();
    /** The main layer on the frames of the output: { clips: see placeClips(), total }. */
    function layout(project) {
        if (!layouts.has(project)) layouts.set(project, placeClips(project, mainLayer(project).items, project.output.fps));
        return layouts.get(project);
    }

    /** What the main layer shows at a frame of the timeline: { item, frame } in the source, or null after the end. */
    function frameAt(project, place) {
        const found = layout(project).clips.find(({ start, length }) => place >= start && place < start + length);
        return found ? { item: found.clip, frame: found.frameOf(place) } : null;
    }

    /** Where a clip is on the timeline: { start, length, frameOf, placeOf } */
    const placeOfItem = (project, itemId) => layout(project).clips.find(({ clip }) => clip.id === itemId) || null;

    // ─── Size, frame rate and sound of the export ───────────────────
    /** The files in the main layer, in the order of their first clip. */
    const usedMedia = (project) => [...new Set(mainLayer(project).items.map(({ mediaId }) => mediaId))].map(id => project.media.find(media => media.id === id));
    const isJoin = (project) => usedMedia(project).length > 1;
    const sizeText = ({ displayWidth, displayHeight }) => `${displayWidth}x${displayHeight}`;

    /**
     * One file keeps its own size and pixels. A join has square pixels, and the first clip decides,
     * unless the user picked the size or the rate of another clip that is still there.
     */
    function outputFor(project) {
        const used = usedMedia(project);
        const { output } = project;
        if (!used.length) return output;
        const [first] = used;
        if (used.length === 1) return { ...output, width: first.width, height: first.height, fps: first.fps };
        const { displayWidth: width, displayHeight: height } = used.find(media => sizeText(media) === output.pickedSize) || first;
        return { ...output, width, height, fps: used.some(({ fps }) => fps === output.pickedFps) ? output.pickedFps : first.fps };
    }

    const even = (n) => Math.max(2, Math.round(n / 2) * 2);

    /**
     * Where the picture of a file is inside the result, with the shape that people see: { size, width, height, x, y }.
     * fit: all of it, with black bars. fill: larger than the result, so x and y can be negative. stretch: another shape.
     */
    function place({ width, height }, { displayWidth, displayHeight }, picture = 'fit') {
        const middle = (space) => 2 * Math.floor(space / 4) || 0; // colours have half the size, so an odd place would blur the edge
        const size = { width, height };
        if (picture === 'stretch') return { size, width, height, x: 0, y: 0 };
        const shape = displayWidth / displayHeight;
        const limit = picture === 'fill' ? Math.max : Math.min;
        const fit = { width: limit(width, even(height * shape)), height: limit(height, even(width / shape)) };
        return { size, ...fit, x: middle(width - fit.width), y: middle(height - fit.height) };
    }

    /** The size before ratio and resolution: of the join, or of the only file as people see it. */
    function baseSize(project) {
        const used = usedMedia(project);
        if (used.length !== 1) return { width: project.output.width, height: project.output.height };
        return { width: used[0].displayWidth, height: used[0].displayHeight };
    }

    /**
     * Width and height of the exported picture. target: { resolution: 'source' or '1920x1080', scale: of the AI }.
     * Another ratio keeps every pixel of the first picture at its size: black bars or a stretch make the frame
     * larger, and fill makes it smaller. A resolution is the most that is allowed, turned upright for tall ratios.
     */
    function frameSize(project, { resolution = 'source', scale = 1 } = {}) {
        const ratio = RATIOS[project.output.ratio];
        const base = baseSize(project);
        const [width, height] = resolution === 'source' ? [base.width * scale, base.height * scale] : resolution.split('x').map(Number);
        if (!ratio) return { width, height };
        if (resolution !== 'source') {
            const box = ratio < 1 ? { width: Math.min(width, height), height: Math.max(width, height) } : { width, height };
            const inside = (n) => Math.max(2, 2 * Math.floor(n / 2 + 1e-6)); // never more than allowed
            return { width: Math.min(box.width, inside(box.height * ratio)), height: Math.min(box.height, inside(box.width / ratio)) };
        }
        const isWider = width / height > ratio;
        const keepsWidth = project.output.picture === 'fill' ? !isWider : isWider;
        return keepsWidth ? { width: even(width), height: even(width / ratio) } : { width: even(height * ratio), height: even(height) };
    }

    /** Do ratio and picture change anything for a single file? If not, it is exported like before there were any. */
    function isFramed(project, target = {}) {
        const { ratio, picture } = project.output;
        const used = usedMedia(project);
        if (used.length !== 1 || (ratio === 'original' && picture === 'fit')) return false;
        const [size, usual] = [frameSize(project, target), frameSize({ ...project, output: { ...project.output, ratio: 'original' } }, target)];
        return JSON.stringify(place(size, used[0], picture)) !== JSON.stringify(place(usual, used[0]));
    }

    /** One format for all the sound: { sampleRate, layout, channels }, or null without any. */
    function soundFor(project) {
        const heard = usedMedia(project).filter(({ hasSound }) => hasSound);
        if (!heard.length) return null;
        const [{ sampleRate, layout, channels }] = heard;
        return heard.every(media => media.sampleRate === sampleRate && media.layout === layout) ? { sampleRate, layout, channels } : { sampleRate: 48000, layout: 'stereo', channels: 2 };
    }

    /** What the user has to know about a join, or null if nothing differs. larger: a size that keeps more detail. */
    function differences(project) {
        const used = usedMedia(project);
        if (used.length < 2) return null;
        const { width, height, pickedSize } = project.output;
        const sizes = [...new Set(used.map(sizeText))];
        const rates = [...new Set(used.map(({ fps }) => fps))];
        const sound = soundFor(project);
        const lostSound = Boolean(sound) && used.some(({ hasSound, channels }) => hasSound && channels > sound.channels);
        if (sizes.length === 1 && rates.length === 1 && !lostSound) return null;
        const area = (media) => media.displayWidth * media.displayHeight;
        const largest = used.reduce((best, media) => (area(media) > area(best) ? media : best));
        return {
            sizes, rates, lostSound,
            larger: area(largest) > width * height ? sizeText(largest) : null,
            first: sizes.includes(pickedSize) && pickedSize !== sizes[0] ? sizes[0] : null,
        };
    }

    // ─── Make a project ─────────────────────────────────────────────
    /** The only place that works out the output, and start, in and out of every clip. */
    function settle(project) {
        const next = { ...project, output: outputFor(project) };
        const { clips } = layout(next);
        const timed = (item, start) => {
            const media = mediaOf(next, item);
            return media ? { ...item, start, in: toMicroseconds(item.inFrame, media.fps), out: toMicroseconds(item.outFrame, media.fps) } : item;
        };
        const layers = next.layers.map(layer => ({
            ...layer, items: layer.main ? clips.map(({ clip, start }) => timed(clip, toMicroseconds(start, next.output.fps))) : layer.items.map(item => timed(item, item.start)),
        }));
        return { ...next, layers };
    }

    const replaceLayer = (project, old, layer) => settle({ ...project, layers: project.layers.map(other => (other === old ? layer : other)) });

    /** Facts that a file has besides its frames. Other ones here never change a cut. */
    const FACTS = { displayWidth: 0, displayHeight: 0, sampleRate: 0, channels: 0, layout: '', hdr: false };
    const asMedia = (found, id) => {
        const known = Object.fromEntries(Object.entries(FACTS).map(([key, value]) => [key, found[key] ?? value]));
        return {
            ...found, ...known, id, kind: found.kind || 'video', displayWidth: known.displayWidth || found.width, displayHeight: known.displayHeight || found.height,
            duration: found.kind === 'sound' ? found.duration : toMicroseconds(found.frames, found.fps),
        };
    };

    /** One video, whole and in the main layer. media has no id yet. */
    function create(media) {
        return settle({
            version: VERSION, nextId: 4,
            output: { width: media.width, height: media.height, fps: media.fps, pickedSize: '', pickedFps: '', ratio: 'original', picture: 'fit' },
            media: [asMedia(media, 'm1')],
            layers: [{
                id: 'l2', type: 'video', main: true, name: 'Video', muted: false, hidden: false, locked: false,
                items: [{ id: 'i3', mediaId: 'm1', inFrame: 0, outFrame: media.frames }],
            }],
        });
    }

    /** A project of an older version, with what it did not know yet. */
    function upgrade(project) {
        if (![1, 2].includes(project.version)) return project;
        const picked = project.version === 1 ? { pickedSize: '', pickedFps: '' } : {};
        const media = project.version === 1 ? project.media.map(one => asMedia(one, one.id)) : project.media;
        return { ...project, version: VERSION, output: { ...project.output, ...picked, ratio: 'original', picture: 'fit' }, media };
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

    // ─── Several files ──────────────────────────────────────────────
    /** Put a whole video in the main layer. index: its place, the end if there is none. */
    function insert(project, mediaId, index = Infinity) {
        const layer = mainLayer(project);
        const media = project.media.find(({ id }) => id === mediaId);
        if (!media) return refuse(project, 'This file is not in Media.');
        if (media.kind === 'sound') return refuse(project, 'Sound layers are coming in a later version. This file cannot be added yet.');
        if (layer.locked) return refuse(project, `The layer ${layer.name} is locked.`);
        const items = [...layer.items];
        items.splice(Math.max(0, Math.min(items.length, index)), 0, { id: `i${project.nextId}`, mediaId, inFrame: 0, outFrame: media.frames });
        return { project: { ...replaceLayer(project, layer, { ...layer, items }), nextId: project.nextId + 1 }, problem: null };
    }

    /** The timeline has only this video now, whole. */
    const showOnly = (project, mediaId) => insert(replaceLayer(project, mainLayer(project), { ...mainLayer(project), items: [] }), mediaId);

    /** Take a file and all its clips out. */
    const removeMedia = (project, mediaId) => settle({
        ...project, media: project.media.filter(({ id }) => id !== mediaId),
        layers: project.layers.map(layer => ({ ...layer, items: layer.items.filter(item => item.mediaId !== mediaId) })),
    });

    /** Choose the size ("1280x720") or the rate of one of the clips. Empty: the one of the first clip. Also ratio and picture. */
    const pickOutput = (project, picked) => ({ project: settle({ ...project, output: { ...project.output, ...picked } }), problem: null });

    // ─── Another numbering ──────────────────────────────────────────
    /** Clips that end after the last frame of their video. Only possible after renumber(). */
    const outsideOf = (project) => mainLayer(project).items.filter(item => item.outFrame > mediaOf(project, item).frames);

    /**
     * Fit a project to a video of it that was counted again: { project, change }. found: { frames, fps, numbering, ... }.
     * change is null if nothing is different, or says what: { before, after: { frames, fps }, outside: clips }.
     * Every clip stays. Its frames keep their numbers, or their times if the frame rate is another
     * one. What went up to the end of the video still does. A clip after the new end stays as it is.
     */
    function renumber(project, mediaId, found) {
        const media = project.media.find(({ id }) => id === mediaId);
        const keys = ['frames', 'numbering', 'fps', 'width', 'height', 'hasSound'];
        const isSame = (key) => found[key] === undefined || media[key] === found[key];
        if ([...keys, ...Object.keys(FACTS)].every(isSame)) return { project, change: null };
        const counted = asMedia({ ...media, ...Object.fromEntries([...keys, ...Object.keys(FACTS)].filter(key => key in found).map(key => [key, found[key]])) }, mediaId);
        const withMedia = { ...project, media: project.media.map(other => (other === media ? counted : other)) };
        if (keys.every(isSame)) return { project: settle(withMedia), change: null };
        const [old, now] = [parseFps(media.fps), parseFps(found.fps)];
        const [up, down] = [old.den * now.num, old.num * now.den];
        const place = (frame) => (up === down ? frame : Math.round(frame * up / down));
        const fit = (item) => {
            if (item.mediaId !== mediaId) return item;
            const inFrame = place(item.inFrame);
            const toEnd = item.outFrame === media.frames && inFrame < found.frames;
            return { ...item, inFrame, outFrame: toEnd ? found.frames : Math.max(inFrame + 1, place(item.outFrame)) };
        };
        const result = settle({ ...withMedia, layers: project.layers.map(layer => ({ ...layer, items: layer.items.map(fit) })) });
        const outside = outsideOf(result).filter(item => item.mediaId === mediaId).length;
        return { project: result, change: { name: media.name, before: { frames: media.frames, fps: media.fps }, after: { frames: found.frames, fps: found.fps }, outside } };
    }

    // ─── Undo and redo ──────────────────────────────────────────────
    // { past, present, future, dragStart }. dragStart: the project before a drag that has not ended.
    const createHistory = (project) => ({ past: [], present: project, future: [], dragStart: null });

    /** Change what is no edit, such as the facts of a file, in every step. */
    const everywhere = (history, change) => ({
        past: history.past.map(change), present: change(history.present), future: history.future.map(change), dragStart: history.dragStart && change(history.dragStart),
    });

    /** A new file in Media. That is no step, so undo never takes it away: { history, id }. */
    function addMedia(history, media) {
        const next = Math.max(...[...history.past, history.present, ...history.future].map(({ nextId }) => nextId));
        const id = `m${next}`;
        return { id, history: everywhere(history, project => ({ ...project, nextId: next + 1, media: [...project.media, asMedia(media, id)] })) };
    }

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

    /**
     * How a join is put together, for the export and the player: the kept parts with their places,
     * see placeClips(). early: seconds from the exact start of a part to its first frame.
     */
    function placedParts(project) {
        const parts = keptParts(project);
        const placed = placeClips(project, parts.map(part => ({ mediaId: part.mediaId, inFrame: part.in, outFrame: part.out })), project.output.fps);
        return placed.clips.map(({ clip, ...place }, i) => ({ ...parts[i], ...place }));
    }

    /** Nothing that would be missed: one whole video, as after an import. Files that wait in Media do not count. */
    function isUntouched(project) {
        const { ratio, picture } = project.output;
        return mainLayer(project).items.length === 1 && isUnedited(project) && ratio === 'original' && picture === 'fit';
    }

    /** One whole video. It is exported without any cutting. Its ratio can be another one, see isFramed(). */
    function isUnedited(project) {
        const parts = keptParts(project);
        return project.layers.length === 1 && parts.length === 1 && parts[0].in === 0 && parts[0].out === project.media.find(({ id }) => id === parts[0].mediaId).frames;
    }

    const ITEM_KEYS = ['id', 'mediaId', 'inFrame', 'outFrame', 'start', 'in', 'out'];

    /** Why this version cannot export a valid project, or null. Nothing is ever left out silently. target: see frameSize(), or null if only the sound is exported. */
    function exportProblem(project, target = {}) {
        const main = mainLayer(project);
        const other = project.layers.find(layer => layer !== main && layer.items.length);
        if (other) return `This version cannot export the layer ${other.name}.`;
        if (main.hidden || main.muted) return 'This version cannot export a hidden or muted video layer.';
        if (outsideOf(project).length) return 'A clip lies after the end of its video. Trim or delete it first.';
        if (!main.items.length) return 'The timeline is empty, so there is nothing to export.';
        const extra = main.items.flatMap(item => Object.keys(item)).find(key => !ITEM_KEYS.includes(key));
        if (extra) return `This version cannot export the clip setting ${extra}.`;
        const wanted = outputFor(project);
        if (['width', 'height', 'fps'].some(key => project.output[key] !== wanted[key])) return 'This version cannot change the size or frame rate of a project.';
        if (!isJoin(project) && !(target && isFramed(project, target))) return null;
        const { width, height } = frameSize(project, target || {});
        if (target && Math.max(width, height) > MAX_SIDE) return `The result would be ${width} × ${height}, which is too large. Choose a Resolution under More options.`;
        const hdr = usedMedia(project).find(media => media.hdr);
        if (hdr && !isJoin(project)) return `${hdr.name} is an HDR video. This version cannot change its ratio or picture. Choose Original and Fit.`;
        if (hdr) return `${hdr.name} is an HDR video. This version cannot join HDR with other videos. Export it on its own.`;
        const short = placedParts(project).find(({ length }) => !length);
        if (short) return `A clip of ${project.media.find(({ id }) => id === short.mediaId).name} is too short for the frame rate of the export. Make it longer or delete it.`;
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
        const { pickedSize, pickedFps, ratio, picture } = output;
        if (typeof ratio !== 'string' || !Object.hasOwn(RATIOS, ratio) || !PICTURES.includes(picture)) return 'The ratio or picture setting of the project is not valid.';
        if (typeof pickedSize !== 'string' || !/^(\d{1,6}x\d{1,6})?$/.test(pickedSize) || (pickedFps !== '' && !isFps(pickedFps))) return 'The output size or frame rate of the project is not valid.';
        for (const { id, name, kind, frames, numbering, fps, width, height, displayWidth, displayHeight, sampleRate, channels, layout, hdr } of media) {
            if (kind === 'sound' && isText(id) && isText(name)) continue;
            if (![sampleRate, channels].every(value => Number.isInteger(value) && value >= 0) || typeof layout !== 'string' || !/^[\w.()]{0,60}$/.test(layout) || typeof hdr !== 'boolean') return 'A video in the project is not valid.';
            if (![displayWidth, displayHeight].every(value => isCount(value, 100000))) return 'A video in the project is not valid.';
            if (kind !== 'video' || ![id, name, numbering].every(isText) || !isCount(frames) || !isFps(fps) || !isCount(width, 100000) || !isCount(height, 100000)) return 'A video in the project is not valid.';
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
            if (!source || source.kind === 'sound') return 'A clip in the project has no video.';
            const { inFrame, outFrame } = item;
            if (!Number.isInteger(inFrame) || !isCount(outFrame) || inFrame < 0 || outFrame <= inFrame || (outFrame > source.frames && !allowOutside)) return 'A clip in the project is outside its video.';
        }
        return null;
    }

    /** A valid project with every time calculated again from its frames. */
    const normalize = (project) => settle(project);

    return {
        VERSION, RATIOS, PICTURES, LAYER_TYPES, MAX_ITEMS, toMicroseconds, toFrame, mainLayer, totalFrames, duration, find, frameAt, layout, placeOfItem,
        create, upgrade, trim, split, remove, move, insert, showOnly, removeMedia, pickOutput,
        createHistory, everywhere, addMedia, drag, commit, cancelDrag, undo, redo, renumber, outsideOf,
        usedMedia, isJoin, place, baseSize, frameSize, isFramed, soundFor, differences, keptParts, placedParts, isUnedited, isUntouched, exportProblem, validate, normalize,
    };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeProject;
