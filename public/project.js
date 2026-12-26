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
 *            displayWidth, displayHeight, sampleRate, channels, layout, hdr }. A sound file counts thousandths of a second.
 * Layer:   { id, type, main, name, muted, hidden, locked, items: [...] }, front first
 *          The main layer is the video itself: its clips lie end to end, and it decides the length.
 * Item:    { id, mediaId, inFrame, outFrame, start, in, out }. In the other layers start is the truth, and
 *          they also have the settings of LOOKS. What lies after the end of the main layer stays, but is not exported.
 *
 * Clips from different files are a join. Its timeline counts frames of the output, and a clip with
 * another frame rate repeats or leaves out pictures. placeClips() is the only place that decides which,
 * for every layer. placeLayer() is the only place that decides where a layer is in the picture.
 */
const VideoForgeProject = (() => {
    const VERSION = 4; // 1: one video, without the facts from displayWidth on. 2: without ratio and picture. 3: only the main layer
    const RATIOS = { original: null, '16:9': 16 / 9, '1:1': 1, '9:16': 9 / 16, '2.35:1': 2.35 };
    const PICTURES = ['fit', 'fill', 'stretch'];
    const MAX_SIDE = 16384; // what the encoders can do
    const LAYER_TYPES = ['video', 'text', 'shape', 'drawing', 'sound'];
    const SOUND_FPS = '1000/1';
    /** Settings of a clip outside the main layer: [smallest, largest, at the start]. x, y and w are percent of the frame. */
    const LOOKS = {
        video: { x: [-200, 200, 66], y: [-200, 200, 6], w: [1, 400, 28], angle: [-180, 180, 0], round: [0, 100, 0], opacity: [0, 100, 100], volume: [0, 100, 0] },
        sound: { volume: [0, 100, 100], fadeIn: [0, 3600, 0], fadeOut: [0, 3600, 0] },
    };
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
                sourceAt: (place) => clip.inFrame + Math.round(Number(BigInt(2 * place) * half - from) / Number(step)), // where a place begins in the source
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

    // ─── The other layers ───────────────────────────────────────────
    const overlays = new WeakMap();
    /**
     * The clips of the other layers on the frames of the output, front first: [{ layer, item, clip, media, start, length, frameOf, ... }],
     * see placeClips(). Clips that touch and go on in the source are counted together, so a split alone changes nothing.
     */
    function placedLayers(project) {
        if (overlays.has(project)) return overlays.get(project);
        const { fps } = project.output;
        const found = project.layers.filter(layer => !layer.main).flatMap((layer) => {
            const items = [...layer.items].filter(item => mediaOf(project, item)).sort((a, b) => a.start - b.start);
            const placed = [];
            while (items.length) {
                let count = 1;
                while (items[count]?.mediaId === items[0].mediaId && items[count].inFrame === items[count - 1].outFrame) count++;
                const from = toFrame(items[0].start, fps);
                const run = placeClips(project, items.slice(0, count), fps).clips;
                const other = run.findIndex(({ start }, i) => i > 0 && toFrame(items[i].start, fps) !== from + start);
                for (const one of other < 0 ? run : run.slice(0, other)) {
                    placed.push({
                        ...one, layer, item: one.clip, media: mediaOf(project, one.clip), start: from + one.start,
                        frameOf: place => one.frameOf(place - from), placeOf: frame => from + one.placeOf(frame), sourceAt: place => one.sourceAt(place - from),
                    });
                }
                items.splice(0, other < 0 ? run.length : other);
            }
            return placed;
        });
        overlays.set(project, found);
        return found;
    }

    /** The end of the last clip in any layer, in frames of the output. */
    const endOf = (project) => Math.max(totalFrames(project), ...placedLayers(project).map(({ start, length }) => start + length));
    /** Clips that lie after the end of the main layer, all or in part. */
    const pastEnd = (project) => placedLayers(project).filter(({ start, length }) => start + length > totalFrames(project));

    /** What is seen above or below the main layer, front first. */
    const shownLayers = (project) => placedLayers(project).filter(({ layer, item, start }) => layer.type === 'video' && !layer.hidden && item.opacity > 0 && start < totalFrames(project));

    /**
     * Every sound of the result: [{ mediaId, in, out, start, length, early, volume: 0 to 1, fadeIn, fadeOut: in seconds, main }].
     * start and length are frames of the output, and the fades belong to the whole clip.
     */
    function heardSounds(project) {
        const main = mainLayer(project);
        const own = main.muted ? [] : placedParts(project).filter(({ mediaId }) => project.media.find(({ id }) => id === mediaId).hasSound)
            .map(({ mediaId, in: from, out, start, length, early }) => ({ mediaId, in: from, out, start, length, early, volume: 1, fadeIn: 0, fadeOut: 0, main: true }));
        const others = placedLayers(project).filter(({ layer, item, media, start }) => !layer.muted && item.volume > 0 && media.hasSound && start < totalFrames(project))
            .map(({ item, start, length, early }) => ({
                mediaId: item.mediaId, in: item.inFrame, out: item.outFrame, start, length, early,
                volume: item.volume / 100, fadeIn: item.fadeIn || 0, fadeOut: item.fadeOut || 0, main: false,
            }));
        return [...own, ...others];
    }

    /** Is there anything besides the picture and the sound of the main layer? If not, the export does not know about layers. */
    function isLayered(project) {
        const { hidden, muted } = mainLayer(project);
        return hidden || muted || shownLayers(project).length > 0 || heardSounds(project).some(({ main }) => !main);
    }

    /** Only the main layer, with nothing switched off: the page shows no layers then. */
    const isPlain = ({ layers }) => layers.length === 1 && !layers[0].muted && !layers[0].hidden && !layers[0].locked;

    /**
     * Where a clip on top is in a picture of this size, in pixels: { width, height, x, y: before it is turned around
     * its middle, angle: in degrees, radius, opacity: 0 to 1 }. The player and the export both ask this.
     */
    function placeLayer(size, { displayWidth, displayHeight }, { x, y, w, angle, round, opacity }) {
        const width = Math.max(2, Math.round(size.width * w / 100));
        const height = Math.max(2, Math.round(width * displayHeight / displayWidth));
        return {
            width, height, x: Math.round(size.width * x / 100), y: Math.round(size.height * y / 100),
            angle, radius: round / 100 * Math.min(width, height) / 2, opacity: opacity / 100,
        };
    }

    /** Clips on top that the AI has to enlarge, because they have fewer pixels than they are shown with: [{ media, frames }]. size: of the export. */
    const smallLayers = (project, size) => shownLayers(project).filter(({ media, item }) => {
        const { width, height } = placeLayer(size, media, item);
        return media.displayWidth < width || media.displayHeight < height;
    }).map(({ media, item }) => ({ media, frames: lengthOf(item) }));

    // ─── Size, frame rate and sound of the export ───────────────────
    /** The files in the main layer, in the order of their first clip. */
    const usedMedia = (project) => [...new Set(mainLayer(project).items.map(({ mediaId }) => mediaId))].map(id => project.media.find(media => media.id === id));
    /** The files in all layers. Those of the main layer come first. */
    const allUsed = (project) => [...new Set([mainLayer(project), ...project.layers].flatMap(({ items }) => items.map(({ mediaId }) => mediaId)))].map(id => project.media.find(media => media.id === id)).filter(Boolean);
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
        const ids = new Set(isLayered(project) ? heardSounds(project).map(({ mediaId }) => mediaId) : usedMedia(project).map(({ id }) => id));
        const heard = allUsed(project).filter(({ id, hasSound }) => hasSound && ids.has(id));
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
            ...(found.kind === 'sound' ? { fps: SOUND_FPS, frames: found.frames || Math.max(1, Math.round(found.duration / 1000)) } : {}),
            duration: found.kind === 'sound' && !found.frames ? found.duration : toMicroseconds(found.frames, found.kind === 'sound' ? SOUND_FPS : found.fps),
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
        if (![1, 2, 3].includes(project.version)) return project;
        const picked = project.version === 1 ? { pickedSize: '', pickedFps: '' } : {};
        const shape = project.version === 3 ? {} : { ratio: 'original', picture: 'fit' };
        const media = project.media.map(one => (project.version === 1 || one.kind === 'sound' ? asMedia(one, one.id) : one));
        return { ...project, version: VERSION, output: { ...project.output, ...picked, ...shape }, media };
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
        if (!layer.main) return trimLayer(project, itemId, edge, frame);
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
        if (!layer.main) {
            const start = placedLayers(project).find(one => one.item === item).placeOf(frame);
            parts[1].start = toMicroseconds(start, project.output.fps);
            if (layer.type === 'sound') parts[0].fadeOut = parts[1].fadeIn = 0; // a fade belongs to the ends
        }
        const items = [...layer.items.slice(0, index), ...parts, ...layer.items.slice(index + 1)];
        return { project: { ...replaceLayer(project, layer, { ...layer, items }), nextId: project.nextId + 1 }, problem: null };
    }

    /** Take a clip out. In the main layer the clips after it move up. Another layer goes with its last clip. */
    function remove(project, itemId) {
        const { problem, layer, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        if (!layer.main && layer.items.length === 1) return { project: settle({ ...project, layers: project.layers.filter(other => other !== layer) }), problem: null };
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.filter(other => other !== item) }), problem: null };
    }

    /** Give a clip another place in its layer. index: its place when it is done, 0 is the first. */
    function move(project, itemId, index) {
        const { problem, layer, index: old, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        if (!Number.isInteger(index) || !layer.main) return refuse(project, 'This is not a place in the timeline.');
        const place = Math.max(0, Math.min(layer.items.length - 1, index));
        if (place === old) return refuse(project, null);
        const items = layer.items.filter(other => other !== item);
        items.splice(place, 0, item);
        return { project: replaceLayer(project, layer, { ...layer, items }), problem: null };
    }

    // ─── Edits of the other layers ──────────────────────────────────
    /** The room of a clip between its neighbours in the layer: { from, to } in frames of the output. */
    function roomOf(project, layer, item) {
        const others = placedLayers(project).filter(one => one.layer === layer);
        const at = others.findIndex(one => one.item === item);
        return { from: at > 0 ? others[at - 1].start + others[at - 1].length : 0, to: others[at + 1]?.start ?? Infinity };
    }

    function trimLayer(project, itemId, edge, frame) {
        const { layer, item, media } = find(project, itemId);
        if (!Number.isFinite(frame) || !['in', 'out'].includes(edge)) return refuse(project, 'This is not a place in the clip.');
        const placed = placedLayers(project).find(one => one.item === item);
        const { from, to } = roomOf(project, layer, item);
        const wanted = Math.round(frame);
        const changed = { ...item };
        if (edge === 'in') {
            changed.inFrame = Math.max(0, placed.sourceAt(from), Math.min(item.outFrame - 1, media.frames - 1, wanted));
            changed.start = toMicroseconds(placed.placeOf(changed.inFrame), project.output.fps);
        } else changed.outFrame = Math.min(media.frames, to === Infinity ? Infinity : Math.max(item.inFrame + 1, placed.sourceAt(to)), Math.max(item.inFrame + 1, wanted));
        if (changed.inFrame === item.inFrame && changed.outFrame === item.outFrame) return refuse(project, null);
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.map(other => (other === item ? changed : other)) }), problem: null };
    }

    /** The free place that is nearest to the wanted one. taken: [{ start, length }] in order. */
    function freePlace(taken, length, wanted) {
        const gaps = [...taken, { start: Infinity }].map((one, i) => ({ from: i ? taken[i - 1].start + taken[i - 1].length : 0, to: one.start - length }));
        const places = gaps.filter(({ from, to }) => to >= from).map(({ from, to }) => Math.max(from, Math.min(to, wanted)));
        return places.reduce((best, place) => (Math.abs(place - wanted) < Math.abs(best - wanted) ? place : best));
    }

    /** Put a clip of another layer at a frame of the output, or as near as its neighbours let it. */
    function moveTo(project, itemId, place) {
        const { problem, layer, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        if (layer.main || !Number.isFinite(place)) return refuse(project, 'This is not a place in the timeline.');
        const mine = placedLayers(project).filter(one => one.layer === layer);
        const { start: old, length } = mine.find(one => one.item === item);
        const last = Math.max(old, totalFrames(project) - 1, 0); // a clip nobody can see is hard to find again
        const start = freePlace(mine.filter(one => one.item !== item), length, Math.max(0, Math.min(last, Math.round(place))));
        if (start === old) return refuse(project, null);
        const changed = { ...item, start: toMicroseconds(start, project.output.fps) };
        const items = layer.items.map(other => (other === item ? changed : other)).sort((a, b) => a.start - b.start);
        return { project: replaceLayer(project, layer, { ...layer, items }), problem: null };
    }

    /** Add a file: as a new layer, or in the layer layerId. place: a frame of the output. The new clip is i{nextId}. */
    function addLayer(project, mediaId, place = 0, layerId = null) {
        const media = project.media.find(({ id }) => id === mediaId);
        if (!media) return refuse(project, 'This file is not in Media.');
        const type = media.kind;
        const looks = Object.fromEntries(Object.entries(LOOKS[type]).map(([key, [, , usual]]) => [key, usual]));
        const start = Math.max(0, Math.round(place));
        const item = { id: `i${project.nextId}`, mediaId, inFrame: 0, outFrame: media.frames, start: toMicroseconds(start, project.output.fps), in: 0, out: 0, ...looks };
        const next = { ...project, nextId: project.nextId + 2 };
        const layer = project.layers.find(({ id }) => id === layerId);
        if (!layer) {
            const added = { id: `l${project.nextId + 1}`, type, main: false, name: media.name, muted: false, hidden: false, locked: false, items: [item] };
            return { project: settle({ ...next, layers: type === 'sound' ? [...project.layers, added] : [added, ...project.layers] }), problem: null };
        }
        if (layer.locked) return refuse(project, `The layer ${layer.name} is locked.`);
        if (layer.main || layer.type !== type) return refuse(project, 'This file does not belong in this layer.');
        const { length } = placeClips(project, [item], project.output.fps).clips[0];
        item.start = toMicroseconds(freePlace(placedLayers(project).filter(one => one.layer === layer), length, start), project.output.fps);
        return { project: replaceLayer(next, layer, { ...layer, items: [...layer.items, item].sort((a, b) => a.start - b.start) }), problem: null };
    }

    /** Change settings of a clip, see LOOKS. Values are moved into what is possible. */
    function setLook(project, itemId, looks) {
        const { problem, layer, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        const changed = { ...item };
        for (const [key, value] of Object.entries(looks)) {
            const limit = !layer.main && LOOKS[layer.type]?.[key];
            if (!limit || !Number.isFinite(value)) return refuse(project, 'This clip does not have this setting.');
            changed[key] = Math.round(Math.max(limit[0], Math.min(limit[1], value)) * 100) / 100;
        }
        if (Object.keys(looks).every(key => changed[key] === item[key])) return refuse(project, null);
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.map(other => (other === item ? changed : other)) }), problem: null };
    }

    /** Hide, mute or lock: { hidden, muted, locked }. A locked layer can only be unlocked. */
    function setLayer(project, layerId, changes) {
        const layer = project.layers.find(({ id }) => id === layerId);
        if (!layer) return refuse(project, 'This layer is not there any more.');
        if (layer.locked && changes.locked !== false) return refuse(project, `The layer ${layer.name} is locked.`);
        return { project: settle({ ...project, layers: project.layers.map(other => (other === layer ? { ...layer, ...changes } : other)) }), problem: null };
    }

    /** Bring a layer to another place. index: 0 is in front of everything. */
    function moveLayer(project, layerId, index) {
        const layer = project.layers.find(({ id }) => id === layerId);
        if (!layer) return refuse(project, 'This layer is not there any more.');
        if (layer.locked) return refuse(project, `The layer ${layer.name} is locked.`);
        const place = Math.max(0, Math.min(project.layers.length - 1, index));
        if (project.layers.indexOf(layer) === place) return refuse(project, null);
        const layers = project.layers.filter(other => other !== layer);
        layers.splice(place, 0, layer);
        return { project: settle({ ...project, layers }), problem: null };
    }

    /** Why a file cannot be taken out, or null: a locked layer keeps its clips. */
    function whyKeepMedia(project, mediaId) {
        const layer = project.layers.find(({ locked, items }) => locked && items.some(item => item.mediaId === mediaId));
        return layer ? `The layer ${layer.name} is locked, and it uses this file.` : null;
    }

    // ─── Several files ──────────────────────────────────────────────
    /** Put a whole video in the main layer. index: its place, the end if there is none. */
    function insert(project, mediaId, index = Infinity) {
        const layer = mainLayer(project);
        const media = project.media.find(({ id }) => id === mediaId);
        if (!media) return refuse(project, 'This file is not in Media.');
        if (media.kind === 'sound') return refuse(project, 'A sound file cannot be a part of the video. Add it as a layer.');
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
        layers: project.layers.map(layer => ({ ...layer, items: layer.items.filter(item => item.mediaId !== mediaId) })).filter(layer => layer.main || layer.items.length),
    });

    /** Choose the size ("1280x720") or the rate of one of the clips. Empty: the one of the first clip. Also ratio and picture. */
    const pickOutput = (project, picked) => ({ project: settle({ ...project, output: { ...project.output, ...picked } }), problem: null });

    // ─── Another numbering ──────────────────────────────────────────
    /** Clips that end after the last frame of their video. Only possible after renumber(). */
    const outsideOf = (project) => project.layers.filter(({ type }) => type === 'video').flatMap(({ items }) => items).filter(item => item.outFrame > mediaOf(project, item).frames);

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
        return isPlain(project) && mainLayer(project).items.length === 1 && isUnedited(project) && ratio === 'original' && picture === 'fit';
    }

    /** One whole video. It is exported without any cutting. Its ratio can be another one, see isFramed(). */
    function isUnedited(project) {
        const parts = keptParts(project);
        return !isLayered(project) && parts.length === 1 && parts[0].in === 0 && parts[0].out === project.media.find(({ id }) => id === parts[0].mediaId).frames;
    }

    const ITEM_KEYS = ['id', 'mediaId', 'inFrame', 'outFrame', 'start', 'in', 'out'];

    /** Why this version cannot export a valid project, or null. Nothing is ever left out silently. target: see frameSize(), or null if only the sound is exported. */
    function exportProblem(project, target = {}) {
        const main = mainLayer(project);
        const other = project.layers.find(layer => layer !== main && layer.items.length && !LOOKS[layer.type]);
        if (other) return `This version cannot export the layer ${other.name}.`;
        if (outsideOf(project).length) return 'A clip lies after the end of its video. Trim or delete it first.';
        if (!main.items.length) return 'The timeline is empty, so there is nothing to export.';
        const extra = project.layers.flatMap(layer => layer.items.flatMap(item => Object.keys(item).filter(key => !ITEM_KEYS.includes(key) && (layer.main || !LOOKS[layer.type][key])))).at(0);
        if (extra) return `This version cannot export the clip setting ${extra}.`;
        const wanted = outputFor(project);
        if (['width', 'height', 'fps'].some(key => project.output[key] !== wanted[key])) return 'This version cannot change the size or frame rate of a project.';
        if (isLayered(project)) {
            const shown = target ? shownLayers(project) : [];
            if (target && main.hidden && !shown.length) return 'Every video layer is hidden, so there is nothing to see. Show one of them, or export only the sound.';
            if (!target && !heardSounds(project).length) return 'Every sound is muted, so there is nothing to export.';
            const bright = shown.length && [...usedMedia(project), ...shown.map(({ media }) => media)].find(media => media.hdr);
            if (bright) return `${bright.name} is an HDR video. This version cannot combine HDR with a video on top.`;
            const flash = shown.find(({ length }) => !length);
            if (flash) return `A clip of ${flash.media.name} is too short for the frame rate of the export. Make it longer or delete it.`;
        }
        if (!isJoin(project) && !(target && (isFramed(project, target) || main.hidden))) return null;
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
            if (kind === 'sound' && isText(id) && isText(name) && fps === SOUND_FPS && isCount(frames)) continue;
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
            const layer = layers.find(({ items: own }) => own.includes(item));
            if (!source || source.kind !== layer.type) return 'A clip in the project has no video.';
            if (!layer.main && (!Number.isInteger(item.start) || item.start < 0 || item.start > 1e13)) return 'A clip in the project has no place in the timeline.';
            if (!layer.main && Object.entries(LOOKS[layer.type]).some(([key, [least, most]]) => !Number.isFinite(item[key]) || item[key] < least || item[key] > most)) return 'A setting of a clip in the project is not valid.';
            const { inFrame, outFrame } = item;
            if (!Number.isInteger(inFrame) || !isCount(outFrame) || inFrame < 0 || outFrame <= inFrame || (outFrame > source.frames && !allowOutside)) return 'A clip in the project is outside its video.';
        }
        return null;
    }

    /** A valid project with every time calculated again from its frames. */
    const normalize = (project) => settle(project);

    return {
        VERSION, RATIOS, PICTURES, LAYER_TYPES, LOOKS, SOUND_FPS, MAX_ITEMS, toMicroseconds, toFrame, mainLayer, placedLayers, endOf, pastEnd, shownLayers, heardSounds, isLayered, isPlain,
        placeLayer, smallLayers, allUsed, moveTo, addLayer, setLook, setLayer, moveLayer, whyKeepMedia, totalFrames, duration, find, frameAt, layout, placeOfItem,
        create, upgrade, trim, split, remove, move, insert, showOnly, removeMedia, pickOutput,
        createHistory, everywhere, addMedia, drag, commit, cancelDrag, undo, redo, renumber, outsideOf,
        usedMedia, isJoin, place, baseSize, frameSize, isFramed, soundFor, differences, keptParts, placedParts, isUnedited, isUntouched, exportProblem, validate, normalize,
    };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeProject;
