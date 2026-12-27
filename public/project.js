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
 *          An image does too, and shows the same picture in all of them. It belongs in the layers of videos, see layerTypeOf().
 * Layer:   { id, type, main, name, muted, hidden, locked, items: [...] }, front first
 *          The main layer is the video itself: its clips lie end to end, and it decides the length.
 * Item:    { id, mediaId, inFrame, outFrame, start, in, out }. In the other layers start is the truth, and
 *          they also have the settings of LOOKS. What lies after the end of the main layer stays, but is not exported.
 *          A video can have crop: { x, y, width, height } in pixels of the file, before it is turned, and turn: 90, 180 or 270
 *          degrees to the right. Without them, all of the picture is seen. seen() is the only place that knows its new shape.
 *          A video can also have effects: a list, see effects.js. What a study found is not in the clip but in
 *          studies: [{ mediaId, kind, in, out, ... }] of the project. Those are facts about a file, so they are no step for undo.
 * Join:    joins: [{ from, to, kind, length }] of the project, only if there are any: what happens where the clip "from" of the main
 *          layer ends and "to" begins, see JOINS. length: what the user wants, in thousandths of a second. fitJoins() decides what
 *          there is room for, and settle() drops a join when its clips do not meet any more. Everything else is a plain cut.
 *          A text has no mediaId. It has the settings of TEXT and STYLE, and counts thousandths of a second like a sound.
 *          How it looks is only decided in text.js, for the player and the export.
 *          A shape and a drawing are made like a text: see STYLES_OF. Strokes of a drawing are [x, y, x, y, ...], from 0 to
 *          SPAN across its own box. A shape that is a blur has no picture. It changes what lies below it, see placeBlur().
 *
 * Clips from different files are a join. Its timeline counts frames of the output, and a clip with
 * another frame rate repeats or leaves out pictures. placeClips() is the only place that decides which,
 * for every layer. placeLayer() is the only place that decides where a layer is in the picture.
 */
const VideoForgeProject = (() => {
    const { FONTS } = typeof module === 'undefined' ? VideoForgeFonts : require('./fonts');
    const effectsOf = typeof module === 'undefined' ? VideoForgeEffects : require('./effects');
    const VERSION = 10; // 1: one video, without the facts from displayWidth on. 2: without ratio and picture. 3: only the main layer. 4: without crop and turn. 5: without text. 6: without shapes and drawings. 7: without effects. 8: without joins. 9: without images
    const RATIOS = { original: null, '16:9': 16 / 9, '1:1': 1, '9:16': 9 / 16, '2.35:1': 2.35 };
    const PICTURES = ['fit', 'fill', 'stretch'];
    /** Between two clips. overlaps: both are seen at the same time, so the video gets shorter. */
    const JOINS = { dissolve: { name: 'Dissolve', overlaps: true }, black: { name: 'Fade to black', overlaps: false }, slide: { name: 'Slide', overlaps: true } };
    const JOIN_LENGTH = [100, 2000, 500]; // smallest, largest, at the start
    const MAX_SIDE = 16384; // what the encoders can do
    const LAYER_TYPES = ['video', 'text', 'shape', 'drawing', 'sound'];
    const SOUND_FPS = '1000/1';
    /** Settings of a clip outside the main layer: [smallest, largest, at the start]. x, y and w are percent of the frame. The x and y of a text are its middle. */
    const LOOKS = {
        video: { x: [-200, 200, 66], y: [-200, 200, 6], w: [1, 400, 28], angle: [-180, 180, 0], round: [0, 100, 0], opacity: [0, 100, 100], volume: [0, 100, 0] },
        sound: { volume: [0, 100, 100], fadeIn: [0, 3600, 0], fadeOut: [0, 3600, 0] },
        text: { x: [-50, 150, 50], y: [-50, 150, 50], size: [1, 100, 12], angle: [-180, 180, 0], opacity: [0, 100, 100] },
        // Also the middle. A blur box moves with its clip, so it can end up far outside. strength: only of a blur box
        shape: { x: [-10000, 10000, 50], y: [-10000, 10000, 50], w: [0.1, 10000, 30], h: [0.1, 10000, 30], angle: [-180, 180, 0], round: [0, 100, 0], opacity: [0, 100, 100], strength: [0, 100, 75] },
        drawing: { x: [-10000, 10000, 50], y: [-10000, 10000, 50], w: [0.1, 10000, 30], h: [0.1, 10000, 30], angle: [-180, 180, 0], opacity: [0, 100, 100] },
    };
    /** The four paints of a text, a shape and a drawing: [smallest, largest, when it is added] of their numbers. A paint is null if there is none, and hidden with its eye. */
    const PAINTS = {
        fill: { opacity: [0, 100, 100], turn: [0, 360, 180] }, // to: a second colour, or empty. turn: of the gradient, 180 is downwards
        outline: { opacity: [0, 100, 100], width: [1, 30, 6] }, // width and soft are percent of the letters. For shapes see shape.js
        shadow: { opacity: [0, 100, 80], soft: [0, 40, 8] },
        background: { opacity: [0, 100, 100] },
    };
    const COLOURS = { fill: '#ffffff', outline: '#111111', shadow: '#000000', background: '#f9b17a' };
    const ALIGNS = ['left', 'centre', 'right'];
    const TEXT_KEYS = ['text', 'align', 'font', 'bold', 'italic', ...Object.keys(PAINTS)];
    const MAX_TEXT = 2000; // letters
    const SHAPES = { box: 'Box', circle: 'Circle', arrow: 'Arrow', blur: 'Blur box' };
    const SPAN = 10000;
    const MAX_POINTS = 20000; // of all strokes of a drawing
    const TEXT_SECONDS = 5;
    const TEXT_START = 5e7; // the first frame of a new text, so its start can be pulled to the left too
    /** What a text, a shape or a drawing is cut from. They have no file. */
    const drawnMedia = (kind, name) => ({ id: undefined, kind, name, isDrawn: true, fps: SOUND_FPS, frames: 1e8, duration: 1e11, hasSound: false, hdr: false });
    const DRAWN = { text: drawnMedia('text', 'Text'), shape: drawnMedia('shape', 'Shape'), drawing: drawnMedia('drawing', 'Drawing') };

    /** An image has no length of its own. A new clip lies in the middle, so both of its ends can be pulled as far as anybody wants. */
    const IMAGE = { fps: SOUND_FPS, frames: 1e8, start: TEXT_START, length: TEXT_SECONDS * 1000 };
    /** The size and rate of an export with nothing but images in the main layer. */
    const IMAGE_OUTPUT = { width: 1920, height: 1080, fps: '30/1' };

    const paint = (kind, more = {}) => ({
        color: COLOURS[kind], ...Object.fromEntries(Object.entries(PAINTS[kind]).map(([key, [, , usual]]) => [key, usual])), ...(kind === 'fill' ? { to: '' } : {}), hidden: false, ...more,
    });
    const style = (name, font, bold, fill, { outline = null, shadow = null, background = null } = {}) => ({
        name, style: {
            font, bold, italic: false, fill: paint('fill', fill), outline: outline && paint('outline', outline),
            shadow: shadow && paint('shadow', shadow), background: background && paint('background', background),
        },
    });
    /** The looks of a text, one click each. They never change the words, the size or the place. */
    const STYLES = {
        golden: style('Golden', 'playfairdisplay', true, { color: '#fff0c9', to: '#e8873a' }, { shadow: { color: '#000000', opacity: 75, soft: 8 } }),
        clean: style('Clean', 'montserrat', true, { color: '#ffffff' }, { shadow: { color: '#000000', opacity: 80, soft: 8 } }),
        subtitle: style('Subtitle', 'opensans', true, { color: '#ffd84d' }, { outline: { color: '#111111', width: 6 } }),
        ticket: style('Ticket', 'bebasneue', false, { color: '#24140a' }, { background: { color: '#f9b17a' } }),
        sticker: style('Sticker', 'poppins', true, { color: '#c8402f' }, { outline: { color: '#ffffff', width: 11 }, shadow: { color: '#000000', opacity: 60, soft: 10 } }),
        diary: style('Diary', 'caveat', true, { color: '#ffffff' }, { shadow: { color: '#101828', opacity: 90, soft: 12 } }),
    };
    const TURNS = [90, 180, 270];
    const LEAST_CROP = 32; // pixels that stay at least, on every side
    const CROP_ROOM = 16;  // pixels around a crop that the AI sees too, so it does not invent an edge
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
    const kindOf = (item) => (typeof item.text === 'string' ? 'text' : typeof item.shape === 'string' ? 'shape' : Array.isArray(item.strokes) ? 'drawing' : null);
    const mediaOf = (project, item) => DRAWN[kindOf(item)] || project.media.find(media => media.id === item.mediaId);
    const isImage = (media) => media?.kind === 'image';
    /** The type of the layers that a file belongs in. */
    const layerTypeOf = ({ kind }) => (kind === 'image' ? 'video' : kind);
    /** What a new clip of a file keeps. */
    const wholeRange = (media) => (isImage(media) ? { inFrame: IMAGE.start, outFrame: IMAGE.start + IMAGE.length } : { inFrame: 0, outFrame: media.frames });
    /** How many different pictures of a file are read for a part of it. */
    const picturesIn = (media, length) => (isImage(media) ? 1 : length);
    const isBlur = (item) => item.shape === 'blur';
    /** What a clip is called: its file, the first line of a text, or the kind of a shape. */
    const nameOf = (item, media) => (typeof item.text === 'string' ? item.text.trim().split('\n')[0].slice(0, 60).trim() || 'Empty text' : SHAPES[item.shape] || media.name);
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

    // ─── Crop and turn ──────────────────────────────────────────────
    const isCut = ({ crop, turn }) => Boolean(crop || turn);
    /** Only crop, turn and fx, and only if there are any. For comparing, and for the parts of a clip. A clip has no fx itself: see lookOf(). */
    const viewOf = ({ crop, turn, fx }) => ({ ...(crop && { crop }), ...(turn && { turn }), ...(fx && { fx }) });
    const studiesOf = (project, mediaId) => (project.studies || []).filter(study => study.mediaId === mediaId);
    /** The view of a clip with what its effects really do, see active() in effects.js. */
    const lookOf = (project, item) => {
        const fx = item.effects && effectsOf.active(item.effects, studiesOf(project, item.mediaId));
        return { ...viewOf(item), ...(fx && { fx }) };
    };
    const sameView = (a, b) => JSON.stringify(viewOf(a)) === JSON.stringify(viewOf(b));
    const wholeOf = ({ width, height }) => ({ x: 0, y: 0, width, height });

    /** A file as a clip of it is seen: displayWidth and displayHeight are those of the cropped and turned picture. */
    function seen(media, { crop, turn } = {}) {
        if (!crop && !turn) return media;
        const cut = crop || wholeOf(media);
        const side = (size, part, all) => (part === all ? size : even(size * part / all));
        const size = [side(media.displayWidth, cut.width, media.width), side(media.displayHeight, cut.height, media.height)];
        if (turn === 90 || turn === 270) size.reverse();
        return { ...media, displayWidth: size[0], displayHeight: size[1] };
    }

    /** A part of a picture, after the picture was turned. size: of the picture before that. */
    function turnRect({ x, y, width, height }, size, turn) {
        if (turn === 90) return { x: size.height - y - height, y: x, width: height, height: width };
        if (turn === 180) return { x: size.width - x - width, y: size.height - y - height, width, height };
        if (turn === 270) return { x: y, y: size.width - x - width, width: height, height: width };
        return { x, y, width, height };
    }

    /** Move a crop into what is possible: even numbers, inside the picture, not too small. null: all of the picture. */
    function fitCrop(media, crop) {
        if (!crop) return null;
        const along = (from, length, all) => {
            const least = Math.min(all, LEAST_CROP);
            const start = Math.max(0, Math.min(all - least, from));
            const end = Math.min(all, Math.max(start + least, from + length));
            const first = 2 * Math.round(start / 2); // the colours have half the size
            return [first, all - end < 1 ? all : Math.min(all, Math.max(first + least, 2 * Math.round(end / 2)))];
        };
        const [left, right] = along(crop.x, crop.width, media.width);
        const [top, bottom] = along(crop.y, crop.height, media.height);
        const found = { x: left, y: top, width: right - left, height: bottom - top };
        return found.width === media.width && found.height === media.height ? null : found;
    }

    /** The part of the picture that is read for the AI: the crop with some room around it. */
    function roomyCrop({ width, height }, crop) {
        if (!crop) return wholeOf({ width, height });
        const [x, y] = [Math.max(0, crop.x - CROP_ROOM), Math.max(0, crop.y - CROP_ROOM)];
        return { x, y, width: Math.min(width, crop.x + crop.width + CROP_ROOM) - x, height: Math.min(height, crop.y + crop.height + CROP_ROOM) - y };
    }

    /** How much of a picture the AI works on, 0 to 1. */
    const shareOf = (media, { crop }) => { const { width, height } = roomyCrop(media, crop); return width * height / (media.width * media.height); };

    // ─── Places of the clips ────────────────────────────────────────
    const divisor = (a, b) => (b ? divisor(b, a % b) : a);
    const upTo = (a, b) => (a > 0n ? (a + b - 1n) / b : -(-a / b)); // a / b, rounded up
    const placesOf = (fps) => { const { num, den } = parseFps(fps); return { num: BigInt(num), den: BigInt(den) }; };

    /**
     * Places clips end to end on the frames of the output. clips: [{ mediaId, inFrame, outFrame }].
     * Each frame of the output shows the source at the middle of its time, and that time is counted
     * exactly from the start of the timeline. So many joins never add up to an error, and a split
     * alone changes nothing. overlaps: how many frames of the output each clip begins before the one in front of it ends. Adds to every clip:
     * start, length: in frames of the output. frameOf(place): the frame of the source that is shown there.
     * placeOf(frame): the first place of a frame of the source.
     * shift, step: frame n of the clip is first shown at start + ceil((shift + n * step[0]) / step[1])
     * early: seconds from the exact start of the clip to its first frame in the output
     */
    function placeClips(project, clips, outputFps, overlaps = []) {
        const output = placesOf(outputFps);
        const rates = new Map([...new Set(clips.map(({ mediaId }) => mediaId))].map(id => [id, placesOf((id === undefined ? DRAWN.text : project.media.find(media => media.id === id)).fps)]));
        let base = output.num;
        for (const { num } of rates.values()) base = base / divisor(base, num) * num;
        base *= 2n; // so many parts of a second make everything a whole number
        const half = base * output.den / (2n * output.num);
        const placeAt = (time) => Number(upTo(time - half, 2n * half));
        let time = 0n;
        const placed = clips.map((clip, i) => {
            const { num, den } = rates.get(clip.mediaId);
            const step = base * den / num;
            if (overlaps[i]) time -= BigInt(overlaps[i]) * 2n * half; // whole frames, so no clip gets another length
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

    /** What each of the two clips gives to a join of this length, in frames of the output. The two sides of a fade follow each other. */
    function sideOf({ kind, length }, fps) {
        const { num, den } = parseFps(fps);
        const frames = Math.max(1, Math.round(length * num / (1000 * den)));
        return JOINS[kind].overlaps ? frames : Math.max(1, Math.round(frames / 2));
    }

    /**
     * How long the joins can really be. lengths: of the clips, in frames of the output. A clip has only the frames that the user kept, for
     * the joins at both of its ends, and at least one frame is seen without any. A join without enough room is a plain cut.
     * Returns [{ index: of the second clip, join, side: see sideOf(), wanted: the side it should have, limit: the clip that is too short, or null }]
     */
    function fitJoins(items, lengths, joins, fps) {
        const byClip = new Map(joins.map(join => [join.to, join]));
        const all = items.map(({ id }, i) => { const join = byClip.get(id); return i && join?.from === items[i - 1].id ? join : null; });
        const wanted = all.map(join => (join ? sideOf(join, fps) : 0));
        const least = all.map(join => (join ? sideOf({ ...join, length: JOIN_LENGTH[0] }, fps) : 0));
        const wish = [...wanted];
        for (;;) {
            const got = [...wish];
            const limits = [];
            const limit = (i, side, clip) => { if (side < got[i]) [got[i], limits[i]] = [side, items[clip]]; };
            items.forEach((_, clip) => {
                const room = lengths[clip] - 1;
                const [head, tail] = [wish[clip], wish[clip + 1] || 0];
                if (head + tail <= room) return;
                const first = Math.min(head, Math.max(Math.floor(room / 2), room - tail)); // half for each, or what the other one leaves
                if (head) limit(clip, first, clip);
                if (tail) limit(clip + 1, Math.min(tail, room - first), clip);
            });
            let isRight = true;
            for (let i = 1; i < wish.length; i++) {
                if (!wish[i] || got[i] >= least[i]) continue;
                wish[i] = 0;
                isRight = false;
                i++; // the next one may have enough room now
            }
            if (isRight) return all.flatMap((join, index) => (got[index] ? [{ index, join, side: got[index], wanted: wanted[index], limit: limits[index] || null }] : []));
        }
    }

    /**
     * The joins of the timeline for an export in another rate, see atRate(). An overlap has only whole frames, so what one of them is too
     * short or too long goes into the next one. So nothing after 50 joins is away from its time by more than a part of a frame.
     */
    function rateJoins(project, lengths) {
        const { exportFps, ...output } = project.output;
        const [timeline, wanted] = [ownOutput(project).fps, exportFps].map(parseFps);
        const share = timeline.den * wanted.num / (timeline.num * wanted.den); // new frames for one of the timeline
        const [used, joins] = [[], []];
        let [exact, spent] = [0, 0];
        for (const one of layout({ ...project, output: { ...output, fps: ownOutput(project).fps } }).joins) {
            const { overlaps } = JOINS[one.join.kind];
            const { index } = one;
            if (overlaps) exact += one.side * share;
            const side = Math.min(Math.round(overlaps ? exact - spent : one.side * share), lengths[index - 1] - 1 - (used[index - 1] || 0), lengths[index] - 1);
            if (side < 1) continue; // there is no picture at this time
            used[index] = side;
            if (overlaps) spent += side;
            joins.push({ ...one, side, wanted: side, limit: null });
        }
        return joins;
    }

    const layouts = new WeakMap();
    /**
     * The main layer on the frames of the output: { clips, total, joins }. clips: see placeClips(), and also from and to: between them, a
     * clip is the one that the user sees and edits. In an overlap both have pictures, and the border is in the middle.
     * joins: see fitJoins(), and also { kind, start, length: in frames of the output, middle: the border, overlap: how much shorter the video is }
     */
    function layout(project) {
        if (layouts.has(project)) return layouts.get(project);
        const { items } = mainLayer(project);
        const { fps } = project.output;
        let { clips, total } = placeClips(project, items, fps);
        const lengths = clips.map(({ length }) => length);
        const joins = !project.joins?.length ? [] : project.output.exportFps ? rateJoins(project, lengths) : fitJoins(items, lengths, project.joins, fps);
        const overlaps = [];
        for (const { index, join, side } of joins) if (JOINS[join.kind].overlaps) overlaps[index] = side;
        if (overlaps.length) ({ clips, total } = placeClips(project, items, fps, overlaps));
        const borders = clips.map(({ start }, i) => start + Math.ceil((overlaps[i] || 0) / 2));
        const result = {
            total, clips: clips.map((clip, i) => ({ ...clip, from: borders[i], to: borders[i + 1] ?? total })),
            joins: joins.map((one) => {
                const { index, join: { kind }, side } = one;
                const overlap = overlaps[index] || 0;
                return { ...one, kind, overlap, start: clips[index].start - (overlap ? 0 : side), length: overlap || 2 * side, middle: borders[index] };
            }),
        };
        layouts.set(project, result);
        return result;
    }

    /** Does anything happen between the clips? */
    const hasJoins = (project) => layout(project).joins.length > 0;

    /**
     * What is seen at picture n of a join, for the player and the export. dissolve: { share: of the second clip, 0 to 1 }.
     * slide: { shift: how many pixels both clips are moved to the left, an even number }. black: { light: of the only clip, 0 to 1 }
     */
    function blendAt({ kind, length }, n, width = 0) {
        const share = (n + 0.5) / length;
        if (kind === 'dissolve') return { share };
        if (kind === 'slide') return { shift: 2 * Math.round(share * share * (3 - 2 * share) * width / 2) };
        const side = length / 2;
        return { light: (n < side ? side - 1 - n : n - side) / side };
    }

    /** What the main layer shows at a frame of the timeline: { item, frame } in the source, or null after the end. In an overlap it is the clip that is seen more. */
    function frameAt(project, place) {
        const found = layout(project).clips.find(({ from, to }) => place >= from && place < to);
        return found ? { item: found.clip, frame: found.frameOf(place) } : null;
    }

    /** Where a clip is on the timeline: { start, length, from, to, frameOf, placeOf }, see layout() */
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
                while (items[count] && items[count].mediaId === items[0].mediaId && items[count].inFrame === items[count - 1].outFrame) count++;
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

    const shownOf = (project, type) => placedLayers(project).filter(({ layer, item, start }) => layer.type === type && !layer.hidden && item.opacity > 0 && start < totalFrames(project));
    /** The videos that are seen above or below the main layer, front first. */
    const shownLayers = (project) => shownOf(project, 'video');
    /** The texts that are seen, front first. Nothing is seen of one without letters, or without any paint. */
    const shownTexts = (project) => shownOf(project, 'text').filter(({ item }) => item.text.trim() && hasPaint(item));
    const hasPaint = (item) => Object.keys(PAINTS).some(key => key !== 'shadow' && item[key] && !item[key].hidden && item[key].opacity > 0);
    /** Everything that is seen and is one drawn picture: texts, shapes and drawings, front first. */
    const shownDrawn = (project) => [...shownTexts(project), ...['shape', 'drawing'].flatMap(type => shownOf(project, type)).filter(({ item }) => !isBlur(item) && hasPaint(item))]
        .sort((a, b) => project.layers.indexOf(a.layer) - project.layers.indexOf(b.layer));
    /** The blur boxes, front first. Nothing but the eye of its layer switches one off. */
    const shownBlurs = (project) => placedLayers(project).filter(({ layer, item, start }) => layer.type === 'shape' && isBlur(item) && !layer.hidden && start < totalFrames(project));

    /**
     * Every sound of the result: [{ mediaId, in, out, start, length, early, volume: 0 to 1, fadeIn, fadeOut: in seconds, main }].
     * start and length are frames of the output, and the fades belong to the whole clip. joinIn, joinOut: seconds of the joins at its ends.
     */
    function heardSounds(project) {
        const main = mainLayer(project);
        const { num, den } = parseFps(project.output.fps);
        const own = main.muted ? [] : placedParts(project).map(({ mediaId, in: from, out, start, length, early, join }, i, parts) => ({
            mediaId, in: from, out, start, length, early, volume: 1, fadeIn: 0, fadeOut: 0, main: true,
            ...(join && { joinIn: join.side * den / num }), ...(parts[i + 1]?.join && { joinOut: parts[i + 1].join.side * den / num }),
        })).filter(({ mediaId }) => project.media.find(({ id }) => id === mediaId).hasSound);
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
        return hidden || muted || shownLayers(project).length > 0 || shownDrawn(project).length > 0 || shownBlurs(project).length > 0 || heardSounds(project).some(({ main }) => !main);
    }

    /** Only the main layer, with nothing switched off: the page shows no layers then. */
    const isPlain = ({ layers }) => layers.length === 1 && !layers[0].muted && !layers[0].hidden && !layers[0].locked;

    /**
     * Where a clip on top is in a picture of this size, in pixels: { width, height, x, y: before it is turned around
     * its middle, angle: in degrees, radius, opacity: 0 to 1 }. The player and the export both ask this.
     */
    function placeLayer(size, media, item) {
        const { displayWidth, displayHeight } = seen(media, item);
        const { x, y, w, angle, round, opacity } = item;
        const width = Math.max(2, Math.round(size.width * w / 100));
        const height = Math.max(2, Math.round(width * displayHeight / displayWidth));
        return {
            width, height, x: Math.round(size.width * x / 100), y: Math.round(size.height * y / 100),
            angle, radius: round / 100 * Math.min(width, height) / 2, opacity: opacity / 100,
        };
    }

    /**
     * What a blur box hides in a frame, always rounded outwards: { left, top, width, height: in pixels of the frame, columns, rows:
     * how many blocks it is averaged to, covers(x, y): is this pixel of the frame hidden? null if all of them are }, or null
     * outside of the frame. frame.shown: as people see it, if its pixels are not square. The number of blocks is the same at every size, so the
     * export never shows more than the player. They are measured from the box too, so enlarging the clip below shows nothing new.
     */
    function placeBlur(frame, { x, y, w, h, angle, strength }) {
        const shown = frame.shown || frame;
        const across = frame.width / shown.width;
        const [middleX, middleY, halfX, halfY] = [shown.width * x / 100, shown.height * y / 100, shown.width * w / 200, shown.height * h / 200];
        const [cos, sin] = [Math.cos(angle * Math.PI / 180), Math.sin(angle * Math.PI / 180)];
        const [wide, high] = [Math.abs(halfX * cos) + Math.abs(halfY * sin), Math.abs(halfX * sin) + Math.abs(halfY * cos)];
        const [from, to] = [[Math.max(0, middleX - wide), Math.max(0, middleY - high)], [Math.min(shown.width, middleX + wide), Math.min(shown.height, middleY + high)]];
        if (to[0] <= from[0] || to[1] <= from[1]) return null;
        const block = Math.max(2 * Math.min(halfX, halfY) / (10 - 0.08 * strength), Math.min(shown.width, shown.height) * (0.015 + 0.0003 * strength));
        const count = (length) => Math.max(1, Math.floor(length / block + 1e-6));
        const start = (place) => 2 * Math.floor(place / 2 + 1e-9); // the colours have half the size
        const end = (place, size) => Math.min(size, 2 * Math.ceil(place / 2 - 1e-9));
        const [left, top] = [start(from[0] * across), start(from[1])];
        const isTurned = angle % 90 !== 0;
        return {
            left, top, width: end(to[0] * across, frame.width) - left, height: end(to[1], frame.height) - top, columns: count(to[0] - from[0]), rows: count(to[1] - from[1]),
            corners: isTurned ? [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [a * (halfX + 2 / across), b * (halfY + 2)]).map(([a, b]) => [(middleX + a * cos - b * sin) * across, middleY + a * sin + b * cos]) : null,
            covers: isTurned ? (column, row) => {
                const [dx, dy] = [(column + 0.5) / across - middleX, row + 0.5 - middleY];
                return Math.abs(dx * cos + dy * sin) <= halfX + 2 / across && Math.abs(dy * cos - dx * sin) <= halfY + 2;
            } : null,
        };
    }

    /** Clips on top that the AI has to enlarge, because they have fewer pixels than they are shown with: [{ media, frames, share: see shareOf() }]. size: of the export. */
    const smallLayers = (project, size) => shownLayers(project).filter(({ media, item }) => {
        const { width, height } = placeLayer(size, media, item);
        const { displayWidth, displayHeight } = seen(media, item);
        return displayWidth < width || displayHeight < height;
    }).map(({ media, item }) => ({ media, frames: picturesIn(media, lengthOf(item)), share: shareOf(media, item) }));

    // ─── Size, frame rate and sound of the export ───────────────────
    /** The files in the main layer, in the order of their first clip. */
    const usedMedia = (project) => [...new Set(mainLayer(project).items.map(({ mediaId }) => mediaId))].map(id => project.media.find(media => media.id === id));
    /** The files in all layers. Those of the main layer come first. */
    const allUsed = (project) => [...new Set([mainLayer(project), ...project.layers].flatMap(({ items }) => items.map(({ mediaId }) => mediaId)))].map(id => project.media.find(media => media.id === id)).filter(Boolean);
    /** The clips of the main layer as they are seen, each shape of a file once: see seen(). */
    function shapes(project) {
        const found = new Map();
        for (const item of mainLayer(project).items) {
            const key = `${item.mediaId} ${JSON.stringify(viewOf(item))}`;
            if (!found.has(key)) found.set(key, seen(mediaOf(project, item), item));
        }
        return [...found.values()];
    }
    const isJoin = (project) => usedMedia(project).length > 1;
    /** Is any clip of the main layer cropped or turned? */
    const isCropped = (project) => mainLayer(project).items.some(isCut);
    const hasEffects = (project) => mainLayer(project).items.some(item => lookOf(project, item).fx);
    const sizeText = ({ displayWidth, displayHeight }) => `${displayWidth}x${displayHeight}`;

    /**
     * One file keeps its own size and pixels. A join has square pixels, and the first clip decides,
     * unless the user picked the size or the rate of another clip that is still there. An image never decides.
     */
    function ownOutput(project) {
        const used = usedMedia(project);
        const { output } = project;
        if (!used.length) return output;
        const videos = used.filter(media => !isImage(media));
        if (!videos.length) return { ...output, ...IMAGE_OUTPUT };
        const [first] = videos;
        if (used.length === 1) return { ...output, width: first.width, height: first.height, fps: first.fps };
        const all = shapes(project).filter(media => !isImage(media));
        const { displayWidth: width, displayHeight: height } = all.find(media => sizeText(media) === output.pickedSize) || all[0];
        return { ...output, width, height, fps: videos.some(({ fps }) => fps === output.pickedFps) ? output.pickedFps : first.fps };
    }

    /** The same, or in the frame rate that was chosen for one export, see atRate(). */
    function outputFor(project) {
        const { exportFps } = project.output;
        return exportFps ? { ...ownOutput(project), fps: exportFps } : ownOutput(project);
    }

    /** Can this be chosen as the rate of an export? As text like 30000/1001, from 1 to 120. */
    function isExportRate(text) {
        const [, num, den] = String(text).match(/^([1-9]\d{0,6})\/([1-9]\d{0,3})$/) || [];
        return Boolean(num) && num / den >= 1 && num / den <= 120;
    }

    const isSameRate = (a, b) => { const [one, other] = [parseFps(a), parseFps(b)]; return one.num * other.den === other.num * one.den; };

    /**
     * The project in another frame rate, only for an export. Everything keeps its time: frames are repeated or left out.
     * null, or the rate that it has: the project as it is.
     */
    function atRate(project, fps = null) {
        const { exportFps, ...output } = project.output;
        const plain = exportFps === undefined ? project : { ...project, output };
        return !fps || isSameRate(fps, project.output.fps) ? plain : settle({ ...plain, output: { ...output, exportFps: fps } });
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
        if (used.length !== 1 || isImage(used[0])) return { width: project.output.width, height: project.output.height };
        const [first] = shapes(project);
        return { width: first.displayWidth, height: first.displayHeight };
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

    /** Do ratio, picture, crop or turn change anything for a single file? If not, it is exported like before there were any. */
    function isFramed(project, target = {}) {
        const { ratio, picture } = project.output;
        const used = usedMedia(project);
        if (used.length !== 1) return false;
        if (isImage(used[0])) return true;
        if (isCropped(project) || hasEffects(project) || hasJoins(project)) return true;
        if (ratio === 'original' && picture === 'fit') return false;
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
        const used = usedMedia(project).filter(media => !isImage(media)); // an image always gets the size of the others
        if (used.length < 2) return null;
        const { width, height, pickedSize } = project.output;
        const all = shapes(project).filter(media => !isImage(media));
        const sizes = [...new Set(all.map(sizeText))];
        const rates = [...new Set(used.map(({ fps }) => fps))];
        const sound = soundFor(project);
        const lostSound = Boolean(sound) && used.some(({ hasSound, channels }) => hasSound && channels > sound.channels);
        if (sizes.length === 1 && rates.length === 1 && !lostSound) return null;
        const area = (media) => media.displayWidth * media.displayHeight;
        const largest = all.reduce((best, media) => (area(media) > area(best) ? media : best));
        return {
            sizes, rates, lostSound,
            larger: area(largest) > width * height ? sizeText(largest) : null,
            first: sizes.includes(pickedSize) && pickedSize !== sizes[0] ? sizes[0] : null,
        };
    }

    // ─── Make a project ─────────────────────────────────────────────
    /** Without the joins whose clips do not meet any more. */
    function withJoins({ joins, ...project }, isKept) {
        const { items } = mainLayer(project);
        const next = new Map(items.map(({ id }, i) => [id, items[i + 1]?.id]));
        const kept = (joins || []).filter(join => next.has(join.from) && next.get(join.from) === join.to && (!isKept || isKept(join)));
        return kept.length ? { ...project, joins: kept } : project;
    }

    /** The only place that works out the output, and start, in and out of every clip. */
    function settle(project) {
        const next = { ...(project.joins ? withJoins(project) : project), output: outputFor(project) };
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
        if (isImage(found)) return { ...found, ...known, id, fps: IMAGE.fps, frames: IMAGE.frames, duration: toMicroseconds(IMAGE.frames, IMAGE.fps), hasSound: false, displayWidth: known.displayWidth || found.width, displayHeight: known.displayHeight || found.height };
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
                items: [{ id: 'i3', mediaId: 'm1', ...wholeRange(media) }],
            }],
        });
    }

    /** A project of an older version, with what it did not know yet. */
    function upgrade(project) {
        if (![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(project.version)) return project;
        const picked = project.version === 1 ? { pickedSize: '', pickedFps: '' } : {};
        const shape = project.version >= 3 ? {} : { ratio: 'original', picture: 'fit' };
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
        // The join at its end belongs to the second part now
        const joined = project.joins ? { ...project, joins: project.joins.map(join => (join.from === itemId ? { ...join, from: parts[1].id } : join)) } : project;
        return { project: { ...replaceLayer(joined, layer, { ...layer, items }), nextId: project.nextId + 1 }, problem: null };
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

    /** What a new layer is besides its clips. */
    const newLayer = (project, type, name, more = {}) => ({ id: `l${project.nextId}`, type, main: false, name: name.slice(0, 60), muted: false, hidden: false, locked: false, ...more });

    /**
     * Take a clip to another layer of its kind. to: { layerId, place: where it starts, in frames of the output } or { index, place } for a
     * new layer at that place, 0 is in front, or { layerId: of the main one, border: 0 is in front of its first clip }. No other clip is
     * covered or cut: it takes the nearest free place. Returns also note: what the user has to know.
     */
    function toLayer(project, itemId, { layerId = null, index = 0, place: wanted = 0, border = 0 }) {
        const { problem, layer: old, item, media } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        const target = layerId === null ? null : project.layers.find(({ id }) => id === layerId);
        if (target === undefined) return refuse(project, 'This layer is not there any more.');
        if (target?.locked) return refuse(project, `The layer ${target.name} is locked.`);
        if (target && target.type !== old.type) return refuse(project, 'This clip does not belong in this layer.');
        if (![index, wanted, border].every(Number.isInteger)) return refuse(project, 'This is not a place in the timeline.');
        if (target === old) return old.main ? move(project, itemId, border > old.items.indexOf(item) ? border - 1 : border) : moveTo(project, itemId, wanted);
        const isAlone = old.items.length === 1;
        if (old.main && isAlone) return refuse(project, 'The main video needs at least one clip.');
        const at = project.layers.indexOf(old);
        if (!target && !old.main && isAlone && (index === at || index === at + 1)) return moveTo(project, itemId, wanted); // it is there already
        const { x, y, w, angle, round, opacity, volume, ...plain } = item;
        const isShown = old.type === 'video' && !old.main;
        const time = toMicroseconds(Math.max(0, wanted), project.output.fps);
        const layers = project.layers.map(layer => (layer === old ? { ...old, items: old.items.filter(other => other !== item) } : layer));
        if (target?.main) {
            const items = [...target.items];
            items.splice(Math.max(0, Math.min(items.length, border)), 0, isShown ? plain : item);
            const result = settle({ ...project, layers: layers.map(layer => (layer === target ? { ...target, items } : layer)).filter(layer => layer.main || layer.items.length) });
            const isReset = Object.entries({ x, y, w, angle, round, opacity, volume }).some(([key, value]) => value !== { x: 0, y: 0, w: 100, angle: 0, round: 0, opacity: 100, volume: 100 }[key]);
            return { project: result, problem: null, note: isReset ? 'The clip fills the main video now, so its place, size, opacity and volume were reset.' : '' };
        }
        // Without the clip, the output can have another size and rate
        const rest = settle({ ...project, layers });
        let changed = { ...item, start: time };
        if (old.main) {
            const frame = frameSize(rest);
            const { picture } = project.output;
            const box = place(frame, seen(media, item), picture === 'stretch' ? 'fit' : picture);
            const usual = Object.fromEntries(Object.entries(LOOKS.video).map(([key, [, , value]]) => [key, value]));
            const fit = (key, value) => Math.max(LOOKS.video[key][0], Math.min(LOOKS.video[key][1], Math.round(value * 10000) / 10000));
            changed = { ...changed, ...usual, x: fit('x', box.x / frame.width * 100), y: fit('y', box.y / frame.height * 100), w: fit('w', box.width / frame.width * 100), volume: old.muted && target ? 0 : 100 };
        }
        const { fps } = rest.output;
        const { length } = placeClips(rest, [changed], fps).clips[0];
        const last = Math.max(0, totalFrames(rest) - 1); // a clip nobody can see is hard to find again
        const start = Math.min(last, toFrame(time, fps));
        const taken = target ? placedLayers(rest).filter(one => one.layer.id === target.id) : [];
        changed.start = toMicroseconds(freePlace(taken, length, start), fps);
        const placed = target
            ? rest.layers.map(layer => (layer.id === target.id ? { ...layer, items: [...layer.items, changed].sort((a, b) => a.start - b.start) } : layer))
            : rest.layers.toSpliced(Math.max(0, Math.min(rest.layers.length, index)), 0, newLayer(project, old.type, nameOf(item, media), { hidden: old.hidden, muted: old.muted, items: [changed] }));
        const result = settle({ ...rest, layers: placed.filter(layer => layer.main || layer.items.length), nextId: project.nextId + (target ? 0 : 1) });
        return { project: result, problem: null, note: '' };
    }

    /** The place one layer up (-1) or down (1) for a clip: what toLayer() needs, or { problem }. In front of all others it gets a new layer. */
    function nextLayer(project, itemId, step) {
        const { layer: old, item } = find(project, itemId);
        const at = project.layers.indexOf(old);
        const others = (step < 0 ? project.layers.slice(0, at).reverse() : project.layers.slice(at + 1)).filter(({ type }) => type === old.type);
        const place = old.main ? placeOfItem(project, itemId).from : toFrame(item.start, project.output.fps);
        if (others.length && others[0].main) {
            const { clips } = layout(project);
            const borders = [...clips.map(({ from }) => from), totalFrames(project)];
            return { layerId: others[0].id, border: borders.reduce((best, one, i) => (Math.abs(one - place) < Math.abs(borders[best] - place) ? i : best), 0) };
        }
        if (others.length) return { layerId: others[0].id, place };
        if (step > 0 && old.type !== 'sound') return { problem: 'There is no layer of this kind below it.' };
        if (old.items.length === 1 && !old.main) return { problem: 'This clip already has a layer of its own there.' };
        return { index: step < 0 ? 0 : project.layers.length, place };
    }

    /** Add a file: as a new layer, or in the layer layerId. place: a frame of the output. The new clip is i{nextId}. */
    function addLayer(project, mediaId, place = 0, layerId = null) {
        const media = project.media.find(({ id }) => id === mediaId);
        if (!media) return refuse(project, 'This file is not in Media.');
        const type = layerTypeOf(media);
        const looks = Object.fromEntries(Object.entries(LOOKS[type]).map(([key, [, , usual]]) => [key, usual]));
        const start = Math.max(0, Math.round(place));
        const item = { id: `i${project.nextId}`, mediaId, ...wholeRange(media), start: toMicroseconds(start, project.output.fps), in: 0, out: 0, ...looks };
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

    /**
     * Add a text, a shape or a drawing at a frame of the output: in front, or in the layer of the clip beside: an id, if there is
     * room. The new clip is i{nextId}. style: see STYLES_OF. looks: some of LOOKS.
     */
    function addDrawn(project, type, style, place = 0, beside = null, looks = {}) {
        const { fps } = project.output;
        const start = Math.max(0, Math.round(place));
        const all = Object.fromEntries(Object.entries(LOOKS[type]).map(([key, [least, most, usual]]) => [key, looks[key] === undefined ? usual : rounded(Math.max(least, Math.min(most, looks[key])))]));
        const item = {
            id: `i${project.nextId}`, inFrame: TEXT_START, outFrame: TEXT_START + TEXT_SECONDS * 1000, start: toMicroseconds(start, fps), in: 0, out: 0,
            ...style, ...all,
        };
        if (!STYLES_OF[type].isValid(item)) return refuse(project, 'This cannot be drawn.');
        const next = { ...project, nextId: project.nextId + 2 };
        const layer = project.layers.find(({ type: own, locked, hidden, items }) => own === type && !locked && !hidden && items.some(({ id }) => id === beside));
        const { length } = placeClips(project, [item], fps).clips[0];
        const isFree = layer && placedLayers(project).every(one => one.layer !== layer || one.start >= start + length || one.start + one.length <= start);
        if (isFree) return { project: replaceLayer(next, layer, { ...layer, items: [...layer.items, item].sort((a, b) => a.start - b.start) }), problem: null };
        const added = { id: `l${project.nextId + 1}`, type, main: false, name: nameOf(item, DRAWN[type]).slice(0, 60), muted: false, hidden: false, locked: false, items: [item] };
        return { project: settle({ ...next, layers: [added, ...project.layers] }), problem: null };
    }

    /** words: what it says until the user types. */
    function addText(project, words, place, beside) {
        const { project: next, problem } = addDrawn(project, 'text', { text: words, align: 'centre', ...STYLES.clean.style }, place, beside);
        return { project: { ...next, layers: next.layers.map(layer => (project.layers.some(({ id }) => id === layer.id) ? layer : { ...layer, name: 'Text' })) }, problem };
    }

    /** shape: one of SHAPES. looks: x, y, w, h and angle. A box and a circle are only a line at first, so they do not hide what they show. */
    function addShape(project, shape, looks, place, beside) {
        const line = paint('outline', { color: COLOURS.background, width: 5 });
        return addDrawn(project, 'shape', { shape, fill: shape === 'arrow' ? paint('fill', { color: COLOURS.background }) : null, outline: ['box', 'circle'].includes(shape) ? line : null, shadow: null }, place, beside, looks);
    }

    // ─── Drawings ───────────────────────────────────────────────────
    const spin = (x, y, angle) => {
        const [cos, sin] = [Math.cos(angle * Math.PI / 180), Math.sin(angle * Math.PI / 180)];
        return [x * cos - y * sin, x * sin + y * cos];
    };
    const pairs = (points) => Array.from({ length: points.length / 2 }, (_, i) => [points[2 * i], points[2 * i + 1]]);

    /** Strokes in a box that fits around them: { strokes, x, y, w, h }. strokes: [[[x, y], ...]] in pixels from the point middle, before they are turned. */
    function boxed(strokes, middle, angle, frame) {
        const all = strokes.flat();
        const ends = [0, 1].map(i => all.reduce(([least, most], point) => [Math.min(least, point[i]), Math.max(most, point[i])], [Infinity, -Infinity]));
        const [centre, size] = [ends.map(([least, most]) => (least + most) / 2), ends.map(([least, most], i) => Math.max(most - least, [frame.width, frame.height][i] / 200))];
        const [dx, dy] = spin(...centre, angle);
        return {
            strokes: strokes.map(points => points.flatMap(point => point.map((value, i) => Math.round(((value - centre[i]) / size[i] + 0.5) * SPAN)))),
            x: (middle[0] + dx) / frame.width * 100, y: (middle[1] + dy) / frame.height * 100, w: size[0] / frame.width * 100, h: size[1] / frame.height * 100,
        };
    }

    /**
     * Add a line of the pen: to the drawing itemId, or as a new one at a frame of the output. points: [x, y, x, y, ...] in percent of the
     * frame. Everything that was drawn stays where it is.
     */
    function addStroke(project, points, { itemId = null, place = 0, frame = frameSize(project) } = {}) {
        if (points.length < 2 || points.length % 2 || !points.every(Number.isFinite)) return refuse(project, 'This is not a line.');
        const drawn = pairs(points).map(([x, y]) => [x / 100 * frame.width, y / 100 * frame.height]);
        if (itemId === null) {
            const { strokes, ...looks } = boxed([drawn.map(([x, y]) => [x - frame.width / 2, y - frame.height / 2])], [frame.width / 2, frame.height / 2], 0, frame);
            return addDrawn(project, 'drawing', { strokes, outline: paint('outline', { color: COLOURS.background, width: 5 }), shadow: null }, place, null, looks);
        }
        const { problem, layer, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        if (layer.type !== 'drawing') return refuse(project, 'This is not a drawing.');
        const middle = [item.x / 100 * frame.width, item.y / 100 * frame.height];
        const size = [item.w / 100 * frame.width, item.h / 100 * frame.height];
        const old = item.strokes.map(stroke => pairs(stroke).map(point => point.map((value, i) => (value / SPAN - 0.5) * size[i])));
        const { strokes, ...looks } = boxed([...old, drawn.map(([x, y]) => spin(x - middle[0], y - middle[1], -item.angle))], middle, item.angle, frame);
        const changed = { ...item, strokes, ...Object.fromEntries(Object.entries(looks).map(([key, value]) => [key, rounded(value)])) };
        if (!STYLES_OF.drawing.isValid(changed)) return refuse(project, 'This drawing is full. Start another one.');
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.map(other => (other === item ? changed : other)) }), problem: null };
    }

    // ─── Blur boxes stay on their clips ─────────────────────────────
    /** From the whole picture of a clip, 0 to 1 each way, to pixels of the frame: { to(x, y), from(x, y), holds(x, y): is this pixel of the frame in it? } */
    function lensOf(project, { layer, item, media }, frame) {
        const { crop, turn = 0 } = item;
        const cut = crop ? { x: crop.x / media.width, y: crop.y / media.height, width: crop.width / media.width, height: crop.height / media.height } : wholeOf({ width: 1, height: 1 });
        const box = layer.main ? place(frame, seen(media, item), project.output.picture) : placeLayer(frame, media, item);
        const angle = layer.main ? 0 : item.angle;
        const middle = [box.x + box.width / 2, box.y + box.height / 2];
        const isAcross = turn === 90 || turn === 270;
        const size = isAcross ? [box.height, box.width] : [box.width, box.height]; // before it was turned
        const inside = (x, y) => {
            const [dx, dy] = spin(x - middle[0], y - middle[1], -angle - turn);
            return [dx / size[0] + 0.5, dy / size[1] + 0.5];
        };
        return {
            to(x, y) {
                const [dx, dy] = spin(((x - cut.x) / cut.width - 0.5) * size[0], ((y - cut.y) / cut.height - 0.5) * size[1], angle + turn);
                return [middle[0] + dx, middle[1] + dy];
            },
            from(x, y) {
                const [u, v] = inside(x, y);
                return [cut.x + u * cut.width, cut.y + v * cut.height];
            },
            holds: (x, y) => inside(x, y).every(value => value > -1e-6 && value < 1 + 1e-6),
        };
    }

    /** The clips that a blur box lies on, at its middle and its corners, at any time: a list of ids. */
    function underBlur(project, { layer, item, start, length }) {
        const frame = frameSize(project);
        const main = mainLayer(project);
        const end = Math.min(totalFrames(project), start + length);
        const below = [
            ...shownLayers(project).map(one => ({ ...one, order: project.layers.indexOf(one.layer) })),
            ...(main.hidden ? [] : layout(project).clips.map(({ clip, ...one }) => ({ ...one, layer: main, item: clip, media: mediaOf(project, clip), order: project.layers.indexOf(main) }))),
        ].filter(one => one.order > project.layers.findIndex(({ id }) => id === layer.id) && one.start < end && one.start + one.length > start).sort((a, b) => a.order - b.order);
        const lenses = new Map(below.map(one => [one, lensOf(project, one, frame)]));
        const [halfX, halfY] = [frame.width * item.w / 200, frame.height * item.h / 200];
        const points = [[0, 0], [-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => spin(a * halfX * 0.999, b * halfY * 0.999, item.angle))
            .map(([x, y]) => [Math.max(0, Math.min(frame.width, frame.width * item.x / 100 + x)), Math.max(0, Math.min(frame.height, frame.height * item.y / 100 + y))]);
        const times = new Set([start, ...below.map(one => one.start), ...below.map(one => one.start + one.length)].filter(time => time >= start && time < end));
        const found = new Set();
        for (const time of times) {
            const now = below.filter(one => one.start <= time && one.start + one.length > time);
            for (const point of points) {
                const one = now.find(other => lenses.get(other).holds(...point));
                if (one) found.add(one.item.id);
            }
        }
        return [...found];
    }

    /**
     * After an edit that changes where a clip is in the picture: its blur boxes move with it, also in a locked layer, because what they
     * hide must stay hidden. Returns { project, check: a box lies on several clips, so the user has to look at it }.
     * grows: a box on several clips becomes large enough for all of them. If not, it stays.
     */
    function moveBlurs(before, after, grows = true) {
        const boxes = shownBlurs({ ...before, layers: before.layers.map(layer => ({ ...layer, hidden: layer.main ? layer.hidden : false })) });
        const [old, now] = [frameSize(before), frameSize(after)];
        const moved = new Map();
        let check = false;
        for (const box of boxes) {
            const { item } = box;
            if (find(after, item.id)?.item !== item && JSON.stringify(find(after, item.id)?.item) !== JSON.stringify(item)) continue;
            const under = underBlur(before, box).filter(id => find(after, id));
            const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => spin(a * old.width * item.w / 200, b * old.height * item.h / 200, item.angle)).map(([x, y]) => [old.width * item.x / 100 + x, old.height * item.y / 100 + y]);
            const places = under.map((id) => {
                const [from, to] = [lensOf(before, find(before, id), old), lensOf(after, find(after, id), now)];
                return corners.map(point => to.to(...from.from(...point)));
            });
            const isStill = (place) => place.every(([x, y], i) => Math.abs(x / now.width - corners[i][0] / old.width) < 1e-4 && Math.abs(y / now.height - corners[i][1] / old.height) < 1e-4);
            if (places.every(isStill)) continue;
            if (under.length > 1) check = true;
            if (under.length > 1 && !grows) continue;
            // As it lies on the first clip, and large enough for all
            const [[ax, ay], [bx, by]] = places[0];
            const turned = Math.atan2(by - ay, bx - ax) * 180 / Math.PI;
            const straight = Math.round(turned / 90) * 90;
            const angle = Math.abs(turned - straight) < 0.01 ? 0 : turned;
            const flat = places.flat().map(([x, y]) => spin(x, y, -angle));
            const ends = [0, 1].map(i => [Math.min(...flat.map(point => point[i])), Math.max(...flat.map(point => point[i]))]);
            const [x, y] = spin((ends[0][0] + ends[0][1]) / 2, (ends[1][0] + ends[1][1]) / 2, angle);
            const looks = { x: x / now.width * 100, y: y / now.height * 100, w: (ends[0][1] - ends[0][0]) / now.width * 100 + 0.02, h: (ends[1][1] - ends[1][0]) / now.height * 100 + 0.02, angle };
            moved.set(item.id, Object.fromEntries(Object.entries(looks).map(([key, value]) => [key, rounded(Math.max(LOOKS.shape[key][0], Math.min(LOOKS.shape[key][1], value)))])));
        }
        if (!moved.size) return { project: after, check };
        return { project: settle({ ...after, layers: after.layers.map(layer => (layer.type === 'shape' ? { ...layer, items: layer.items.map(item => (moved.has(item.id) ? { ...item, ...moved.get(item.id) } : item)) } : layer)) }), check };
    }

    /** An edit that takes the blur boxes along: { project, problem, check }. */
    const withBlurs = (edit, grows) => (project, ...more) => {
        const result = edit(project, ...more);
        if (result.project === project || !project.layers.some(({ items }) => items.some(isBlur))) return result;
        return { ...result, ...moveBlurs(project, result.project, grows) };
    };

    /** Change the words or the style of a text, a shape or a drawing, see STYLES_OF. */
    function setStyle(project, itemId, changes) {
        const { problem, layer, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        const changed = { ...item, ...changes };
        const kind = STYLES_OF[layer.type];
        if (!kind || !Object.keys(changes).every(key => kind.keys.includes(key)) || !kind.isValid(changed)) return refuse(project, `This ${layer.type} cannot be changed like this.`);
        if (JSON.stringify(changed) === JSON.stringify(item)) return refuse(project, null);
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.map(other => (other === item ? changed : other)) }), problem: null };
    }

    /** What is wrong with a paint is never repaired: it is not valid. */
    function isPaint(kind, value) {
        if (value === null) return true;
        const keys = ['color', 'hidden', ...(kind === 'fill' ? ['to'] : []), ...Object.keys(PAINTS[kind])];
        const isColour = (colour) => typeof colour === 'string' && /^#[0-9a-f]{6}$/.test(colour);
        return isObject(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)) && isColour(value.color) && typeof value.hidden === 'boolean'
            && (kind !== 'fill' || value.to === '' || isColour(value.to)) && Object.entries(PAINTS[kind]).every(([key, [least, most]]) => Number.isFinite(value[key]) && value[key] >= least && value[key] <= most);
    }

    const isStyled = ({ text, align, font, bold, italic, ...rest }) => typeof text === 'string' && text.length <= MAX_TEXT && ALIGNS.includes(align) && typeof font === 'string' && Object.hasOwn(FONTS, font)
        && typeof bold === 'boolean' && typeof italic === 'boolean' && Object.keys(PAINTS).every(kind => isPaint(kind, rest[kind]));

    const isStroke = (points) => Array.isArray(points) && points.length >= 2 && points.length % 2 === 0 && points.every(value => Number.isInteger(value) && value >= 0 && value <= SPAN);
    /** What a text, a shape and a drawing have besides the settings of LOOKS. */
    const STYLES_OF = {
        text: { keys: TEXT_KEYS, isValid: isStyled },
        shape: { keys: ['shape', 'fill', 'outline', 'shadow'], isValid: item => typeof item.shape === 'string' && Object.hasOwn(SHAPES, item.shape) && ['fill', 'outline', 'shadow'].every(kind => isPaint(kind, item[kind])) },
        drawing: {
            keys: ['strokes', 'outline', 'shadow'],
            isValid: ({ strokes, outline, shadow }) => Array.isArray(strokes) && strokes.length > 0 && strokes.length <= MAX_POINTS && strokes.reduce((sum, points) => sum + (points?.length || 0) / 2, 0) <= MAX_POINTS
                && strokes.every(isStroke) && outline !== null && isPaint('outline', outline) && isPaint('shadow', shadow),
        },
    };
    const rounded = (value) => Math.round(value * 100) / 100;

    /** Change settings of a clip, see LOOKS. Values are moved into what is possible. */
    function setLook(project, itemId, looks) {
        const { problem, layer, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        const changed = { ...item };
        for (const [key, value] of Object.entries(looks)) {
            const limit = !layer.main && LOOKS[layer.type]?.[key];
            if (!limit || !Number.isFinite(value)) return refuse(project, 'This clip does not have this setting.');
            changed[key] = rounded(Math.max(limit[0], Math.min(limit[1], value)));
        }
        if (Object.keys(looks).every(key => changed[key] === item[key])) return refuse(project, null);
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.map(other => (other === item ? changed : other)) }), problem: null };
    }

    /**
     * Crop and turn a clip: { crop, turn }, see the top. frame: the size of the result, see frameSize(). What is still
     * seen of a clip on top stays where it is, and as large as it was.
     */
    function setCrop(project, itemId, { crop = null, turn = 0 }, frame = frameSize(project)) {
        const { problem, layer, item, media } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        if (!['video', 'image'].includes(media?.kind) || ![0, ...TURNS].includes(turn) || (crop && !['x', 'y', 'width', 'height'].every(key => Number.isFinite(crop[key])))) return refuse(project, 'This clip cannot be cropped like this.');
        const view = viewOf({ crop: fitCrop(media, crop), turn });
        if (sameView(view, item)) return refuse(project, null);
        const { crop: oldCrop, turn: oldTurn, ...rest } = item;
        const changed = { ...rest, ...view };
        if (!layer.main) {
            const middleOf = (one) => { // from the middle of the whole picture, as it lies in the frame
                const cut = one.crop || wholeOf(media);
                const [dx, dy] = [((cut.x + cut.width / 2) / media.width - 0.5) * media.displayWidth, ((cut.y + cut.height / 2) / media.height - 0.5) * media.displayHeight];
                const angle = ((one.turn || 0) + item.angle) * Math.PI / 180;
                return { x: dx * Math.cos(angle) - dy * Math.sin(angle), y: dx * Math.sin(angle) + dy * Math.cos(angle) };
            };
            const [old, now, from, to] = [seen(media, item), seen(media, changed), middleOf(item), middleOf(changed)];
            const scale = frame.width * item.w / 100 / old.displayWidth;
            const middle = { x: frame.width * item.x / 100 + (old.displayWidth / 2 + to.x - from.x) * scale, y: frame.height * item.y / 100 + (old.displayHeight / 2 + to.y - from.y) * scale };
            const looks = { w: now.displayWidth * scale / frame.width * 100, x: (middle.x - now.displayWidth * scale / 2) / frame.width * 100, y: (middle.y - now.displayHeight * scale / 2) / frame.height * 100 };
            for (const [key, value] of Object.entries(looks)) changed[key] = Math.round(Math.max(LOOKS.video[key][0], Math.min(LOOKS.video[key][1], value)) * 100) / 100;
        }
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

    // ─── Effects ────────────────────────────────────────────────────
    /** Why a clip cannot have effects, or this one, or null. */
    function whyNoEffects({ layer, media }, kind = null) {
        if (layer.type !== 'video') return 'Effects work on video clips. Click one in the timeline first.';
        if (kind === 'steady' && isImage(media)) return 'A photo does not move, so there is nothing to hold still.';
        return media.hdr ? `${media.name} is an HDR video. This version cannot use effects on HDR.` : null;
    }

    /** Change the effects of a clip. change: gets the list, and returns the new one. */
    function setEffects(project, itemId, change) {
        const found = editable(project, itemId);
        const problem = found.problem || whyNoEffects(found);
        if (problem) return refuse(project, problem);
        const { layer, item } = found;
        const effects = change(item.effects || []);
        const unfit = effects.map(({ kind }) => whyNoEffects(found, kind)).find(Boolean);
        if (unfit) return refuse(project, unfit);
        if (JSON.stringify(effects) === JSON.stringify(item.effects || [])) return refuse(project, null);
        const wrong = effectsOf.problemOf(effects);
        if (wrong) return refuse(project, wrong);
        const { effects: old, ...rest } = item;
        const changed = effects.length ? { ...rest, effects } : rest;
        return { project: replaceLayer(project, layer, { ...layer, items: layer.items.map(other => (other === item ? changed : other)) }), problem: null };
    }

    const rangeOf = ({ inFrame, outFrame }) => ({ in: inFrame, out: outFrame });

    /** Add an effect. A look takes the place of the other look. Its study is for the clip as it is now. */
    const addEffect = (project, itemId, kind) => setEffects(project, itemId, (effects) => {
        const { KINDS, make } = effectsOf;
        if (effects.some(effect => effect.kind === kind)) return effects;
        const made = make(kind, rangeOf(find(project, itemId).item));
        const old = KINDS[kind].look ? effects.findIndex(effect => KINDS[effect.kind].look) : -1;
        return old < 0 ? [...effects, made] : effects.map((effect, i) => (i === old ? made : effect));
    });
    const removeEffect = (project, itemId, kind) => setEffects(project, itemId, effects => effects.filter(effect => effect.kind !== kind));
    /** Settings of an effect: its values, or on. again: it is studied for the clip as it is now. */
    const setEffect = (project, itemId, kind, changes, again = false) => setEffects(project, itemId, effects => effects.map((effect) => {
        if (effect.kind !== kind) return effect;
        const { values } = effectsOf.KINDS[kind];
        const moved = Object.fromEntries(Object.entries(changes).map(([key, value]) => [key, values[key] ? Math.round(Math.max(values[key][0], Math.min(values[key][1], value))) : value]));
        return { ...effect, ...moved, ...(again ? rangeOf(find(project, itemId).item) : {}) };
    }));

    /** Give every other clip that can have them the same effects. Each clip gets its own study. Returns also count: the clips that changed. */
    function copyEffects(project, itemId) {
        const { problem, item } = editable(project, itemId);
        if (problem) return refuse(project, problem);
        let next = project;
        let count = 0;
        let left = 0; // clips that could not get them
        for (const layer of project.layers.filter(({ type }) => type === 'video')) for (const { id } of layer.items) {
            if (id === itemId) continue;
            const found = find(next, id);
            if (layer.locked || whyNoEffects(found)) { left++; continue; }
            const own = (kind) => (found.item.effects || []).find(effect => effect.kind === kind);
            const copy = (item.effects || []).filter(({ kind }) => !whyNoEffects(found, kind)).map(effect => (effect.in === undefined ? effect : { ...effect, ...(own(effect.kind) ? { in: own(effect.kind).in, out: own(effect.kind).out } : rangeOf(found.item)) }));
            const changed = setEffects(next, id, () => copy).project;
            if (changed !== next) count++;
            next = changed;
        }
        return { project: next, problem: null, count, left };
    }

    /** What still has to be studied: [{ mediaId, kind, in, out }], each once. The effects that are off wait too, but not for this. */
    function missingStudies(project) {
        const found = new Map();
        for (const { items } of project.layers) for (const { mediaId, effects } of items) {
            if (!effects) continue;
            for (const effect of effectsOf.waiting(effects, studiesOf(project, mediaId))) found.set([mediaId, effect.kind, effect.in, effect.out].join(), { mediaId, kind: effect.kind, in: effect.in, out: effect.out });
        }
        return [...found.values()];
    }

    /** What a study found. It is no edit, so it goes into every step: see everywhere(). */
    function addStudy(project, mediaId, study) {
        if (!project.media.some(({ id }) => id === mediaId)) return project;
        const others = (project.studies || []).filter(one => !(one.mediaId === mediaId && one.kind === study.kind && one.in === study.in && one.out === study.out));
        return { ...project, studies: [...others, { mediaId, ...study }] };
    }

    /** Without the studies that no clip uses any more. For saving and for the export. */
    function tidy(project) {
        const { studies, ...rest } = project;
        if (!studies) return project;
        const used = new Set(project.layers.flatMap(({ items }) => items.flatMap(({ mediaId, effects = [] }) => effects.map(effect => [mediaId, effect.kind, effect.in, effect.out].join()))));
        const kept = studies.filter(study => used.has([study.mediaId, study.kind, study.in, study.out].join()));
        return kept.length ? { ...rest, studies: kept } : rest;
    }

    // ─── Between two clips ──────────────────────────────────────────
    /** The place where a clip meets the one in front of it: { index, from, to: the clips, join: what the user wants, used: see layout(), names } or null. */
    function borderOf(project, itemId) {
        const { items } = mainLayer(project);
        const index = items.findIndex(({ id }) => id === itemId);
        if (index < 1) return null;
        const [from, to] = [items[index - 1], items[index]];
        return {
            index, from, to, names: [from, to].map(item => mediaOf(project, item).name),
            join: (project.joins || []).find(join => join.to === to.id) || null, used: layout(project).joins.find(one => one.index === index) || null,
        };
    }

    /** Change what happens in front of a clip. kind: of JOINS, or null for a plain cut. length: in thousandths of a second. */
    function setJoin(project, itemId, { kind, length }) {
        const border = borderOf(project, itemId);
        const { locked, name } = mainLayer(project);
        if (!border) return refuse(project, 'Two clips have to meet here.');
        if (locked) return refuse(project, `The layer ${name} is locked.`);
        const old = border.join;
        const wanted = kind === undefined ? old?.kind : kind;
        if (wanted === undefined || (wanted !== null && !Object.hasOwn(JOINS, wanted)) || (length !== undefined && !Number.isFinite(length))) return refuse(project, 'This cannot be done between two clips.');
        const others = (project.joins || []).filter(join => join !== old);
        if (wanted === null) return old ? { project: settle({ ...project, joins: others }), problem: null } : refuse(project, null);
        const bright = [border.from, border.to].map(item => mediaOf(project, item)).find(({ hdr }) => hdr);
        if (bright) return refuse(project, `${bright.name} is an HDR video. This version can only make plain cuts there.`);
        const [least, most, usual] = JOIN_LENGTH;
        const changed = { from: border.from.id, to: itemId, kind: wanted, length: Math.round(Math.max(least, Math.min(most, length ?? old?.length ?? usual))) };
        if (old && JSON.stringify(changed) === JSON.stringify(old)) return refuse(project, null);
        const next = settle({ ...project, joins: [...others, changed] });
        if (borderOf(next, itemId).used) return { project: next, problem: null };
        const { clips } = layout(project);
        const short = clips[border.index].length < clips[border.index - 1].length ? 1 : 0;
        return refuse(project, `There is no room for this here. The clip of ${border.names[short]} is too short.`);
    }

    /** Use the join in front of a clip everywhere. Returns also count: the joins that changed, and left: where it was not possible. */
    function copyJoin(project, itemId) {
        const source = borderOf(project, itemId)?.join;
        let next = project;
        let [count, left] = [0, 0];
        for (const { id } of mainLayer(project).items.slice(1)) {
            if (id === itemId) continue;
            const { project: changed, problem } = setJoin(next, id, source ? { kind: source.kind, length: source.length } : { kind: null });
            if (problem) left++;
            if (changed !== next) count++;
            next = changed;
        }
        return { project: next, problem: null, count, left };
    }

    /**
     * What an edit did to the joins besides what was asked: [{ what: 'shorter', 'full': no room any more, or 'apart', kind, names, used }]. Not for a
     * clip that is gone. changed: the join that the user has just changed, see borderOf().
     */
    function joinChanges(before, after, changed = null) {
        return layout(before).joins.flatMap((old) => {
            const { names, join, from } = borderOf(before, old.join.to);
            if (join.to === changed || !find(after, join.to) || !find(after, join.from)) return [];
            const now = borderOf(after, join.to);
            if (now?.used) return now.join.kind === join.kind && now.join.length === join.length && now.used.side < old.side ? [{ what: 'shorter', kind: join.kind, names, used: now.used }] : [];
            const isRest = (item) => item.mediaId === from.mediaId && item.outFrame === from.outFrame && item.inFrame === find(after, join.from).item.outFrame; // it was split
            const isSame = now && (now.from.id === join.from || isRest(now.from));
            return [{ what: isSame ? 'full' : 'apart', kind: join.kind, names, used: null }];
        });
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
        items.splice(Math.max(0, Math.min(items.length, index)), 0, { id: `i${project.nextId}`, mediaId, ...wholeRange(media) });
        return { project: { ...replaceLayer(project, layer, { ...layer, items }), nextId: project.nextId + 1 }, problem: null };
    }

    /** The timeline has only this video now, whole. */
    const showOnly = (project, mediaId) => insert(replaceLayer(project, mainLayer(project), { ...mainLayer(project), items: [] }), mediaId);

    /** Take a file and all its clips out. */
    const removeMedia = (project, mediaId) => withBlurs(() => ({ project: settle(withoutMedia(project, mediaId)) }))(project).project;
    const withoutMedia = (project, mediaId) => ({
        ...project, media: project.media.filter(({ id }) => id !== mediaId), ...(project.studies && { studies: project.studies.filter(study => study.mediaId !== mediaId) }),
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
        if (project.studies) withMedia.studies = project.studies.filter(study => study.mediaId !== mediaId); // they counted other frames
        const [old, now] = [parseFps(media.fps), parseFps(found.fps)];
        const [up, down] = [old.den * now.num, old.num * now.den];
        const place = (frame) => (up === down ? frame : Math.round(frame * up / down));
        const [across, along] = [counted.width / media.width, counted.height / media.height];
        const cropFor = ({ x, y, width, height }) => fitCrop(counted, { x: x * across, y: y * along, width: width * across, height: height * along }) || undefined;
        const fit = (item) => {
            if (item.mediaId !== mediaId) return item;
            const inFrame = place(item.inFrame);
            const toEnd = item.outFrame === media.frames && inFrame < found.frames;
            const shaped = item.crop && (counted.width !== media.width || counted.height !== media.height) ? { crop: cropFor(item.crop) } : {};
            // The effects look at the same part, which has other numbers now
            const again = item.effects ? { effects: item.effects.map(effect => (effect.in === undefined ? effect : { ...effect, in: Math.min(found.frames - 1, place(effect.in)), out: Math.min(found.frames, Math.max(Math.min(found.frames - 1, place(effect.in)) + 1, place(effect.out))) })) } : {};
            return { ...item, ...shaped, ...again, inFrame, outFrame: toEnd ? found.frames : Math.max(inFrame + 1, place(item.outFrame)) };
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
    function commit(history, edited = history.present) {
        // A drag can take away the room of a join and give it back. When it ends, a join without room is a plain cut.
        const project = edited.joins ? withJoins(edited, ({ to }) => borderOf(edited, to).used) : edited;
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
     * What the export keeps: [{ mediaId, in, out }] in frames of the source, with crop, turn and fx if there are any, and with join: what
     * happens in front of it, { kind, side, length, overlap } of layout(). Parts that touch
     * there, like after a split with nothing removed, are one part. So a split alone never
     * changes the picture, not even with filters that look at neighbouring frames.
     */
    function keptParts(project) {
        const parts = [];
        const joins = new Map(project.joins ? layout(project).joins.map(({ index, kind, side, length, overlap }) => [index, { kind, side, length, overlap }]) : []);
        for (const [i, item] of mainLayer(project).items.entries()) {
            const { mediaId, inFrame, outFrame } = item;
            const last = parts.at(-1);
            const look = lookOf(project, item);
            if (joins.has(i)) parts.push({ mediaId, in: inFrame, out: outFrame, ...look, join: joins.get(i) });
            else if (last && last.mediaId === mediaId && last.out === inFrame && sameView(last, look)) last.out = outFrame;
            else parts.push({ mediaId, in: inFrame, out: outFrame, ...look });
        }
        return parts;
    }

    /**
     * How a join is put together, for the export and the player: the kept parts with their places,
     * see placeClips(). early: seconds from the exact start of a part to its first frame.
     */
    function placedParts(project) {
        const parts = keptParts(project);
        const placed = placeClips(project, parts.map(part => ({ mediaId: part.mediaId, inFrame: part.in, outFrame: part.out })), project.output.fps, parts.map(({ join }) => join?.overlap || 0));
        return placed.clips.map(({ clip, ...place }, i) => ({ ...parts[i], ...place }));
    }

    /** Nothing that would be missed: one whole video, as after an import. Files that wait in Media do not count. */
    function isUntouched(project) {
        const { ratio, picture } = project.output;
        const [first] = mainLayer(project).items;
        const media = first && mediaOf(project, first);
        const isWhole = isImage(media) ? first.inFrame === IMAGE.start && lengthOf(first) === IMAGE.length : first && isUnedited(project);
        return isPlain(project) && mainLayer(project).items.length === 1 && isWhole && !isCropped(project) && !mainLayer(project).items[0].effects && ratio === 'original' && picture === 'fit';
    }

    /** One whole video. It is exported without any cutting. Its ratio can be another one, and it can be cropped, see isFramed(). */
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
        const extra = project.layers.flatMap(layer => layer.items.flatMap(item => Object.keys(item).filter(key => !ITEM_KEYS.includes(key) && !(layer.type === 'video' && ['crop', 'turn', 'effects'].includes(key)) && (layer.main || !(LOOKS[layer.type][key] || STYLES_OF[layer.type]?.keys.includes(key)))))).at(0);
        if (extra) return `This version cannot export the clip setting ${extra}.`;
        for (const { item, media } of target ? [...(main.hidden ? [] : main.items.map(one => ({ item: one, media: mediaOf(project, one) }))), ...shownLayers(project)] : []) {
            const on = (item.effects || []).filter(effect => effect.on && !effectsOf.isZero(effect));
            if (on.length && media.hdr) return `${media.name} is an HDR video. This version cannot use effects on HDR. Remove or hide them.`;
            const [wait] = effectsOf.waiting(on, studiesOf(project, item.mediaId));
            if (wait) return `${effectsOf.KINDS[wait.kind].name} is still looking at a clip of ${media.name}. Wait until it is done, or hide the effect with its eye.`;
        }
        const wanted = outputFor(project);
        if (['width', 'height', 'fps'].some(key => project.output[key] !== wanted[key])) return 'This version cannot change the size or frame rate of a project.';
        if (isLayered(project)) {
            const shown = target ? [...shownLayers(project), ...shownDrawn(project), ...shownBlurs(project)] : [];
            if (target && main.hidden && !shown.some(({ item }) => !isBlur(item))) return 'Every video layer is hidden, so there is nothing to see. Show one of them, or export only the sound.';
            if (!target && !heardSounds(project).length) return 'Every sound is muted, so there is nothing to export.';
            const bright = shown.length && [...usedMedia(project), ...shown.map(({ media }) => media)].find(media => media.hdr);
            if (bright) return `${bright.name} is an HDR video. This version cannot combine HDR with something on top.`;
            const flash = shown.find(({ length }) => !length);
            if (flash) return `${flash.media.isDrawn ? `The ${flash.media.kind} ${nameOf(flash.item, flash.media)}` : `A clip of ${flash.media.name}`} is too short for the frame rate of the export. Make it longer or delete it.`;
        }
        const { exportFps } = project.output;
        if (!isJoin(project) && !(target && (isFramed(project, target) || main.hidden || exportFps))) return null;
        const { width, height } = frameSize(project, target || {});
        if (target && Math.max(width, height) > MAX_SIDE) return `The result would be ${width} × ${height}, which is too large. Choose a Resolution under More options.`;
        const hdr = usedMedia(project).find(media => media.hdr);
        if (hdr && hasJoins(project)) return `${hdr.name} is an HDR video. This version can only make plain cuts between its clips.`;
        if (hdr && !isJoin(project) && exportFps && !isFramed(project, target)) return `${hdr.name} is an HDR video. This version cannot change its frame rate. Choose Same as video.`;
        if (hdr && !isJoin(project)) return `${hdr.name} is an HDR video. This version cannot crop it or change its ratio or picture. ${isCropped(project) ? 'Reset the crop' : 'Choose Original and Fit'}.`;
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

    function isView(media, { crop, turn }) {
        if (!['video', 'image'].includes(media.kind) || (turn !== undefined && !TURNS.includes(turn))) return false;
        if (crop === undefined) return true;
        if (!isObject(crop) || Object.keys(crop).sort().join() !== 'height,width,x,y' || !Object.values(crop).every(Number.isInteger)) return false;
        const { x, y, width, height } = crop;
        return x >= 0 && y >= 0 && width >= Math.min(media.width, LEAST_CROP) && height >= Math.min(media.height, LEAST_CROP) && x + width <= media.width && y + height <= media.height;
    }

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
            if (kind === 'image' && (frames !== IMAGE.frames || fps !== IMAGE.fps)) return 'An image in the project is not valid.';
            if (!['video', 'image'].includes(kind) || ![id, name, numbering].every(isText) || !isCount(frames) || !isFps(fps) || !isCount(width, 100000) || !isCount(height, 100000)) return 'A video in the project is not valid.';
        }
        if (!Array.isArray(layers) || layers.length > MAX_ITEMS || !layers.every(isObject) || !isUnique(layers)) return 'The layers of the project are not valid.';
        if (layers.filter(layer => layer.main).length !== 1) return 'The project needs one main video layer.';
        for (const { id, type, main, name, items, ...rest } of layers) {
            if (!isText(id) || !isText(name) || !LAYER_TYPES.includes(type) || typeof main !== 'boolean' || (main && type !== 'video')) return 'A layer in the project is not valid.';
            if (![rest.muted, rest.hidden, rest.locked].every(value => typeof value === 'boolean')) return `The layer ${name} is not valid.`;
            if (!Array.isArray(items) || !items.every(isObject)) return `The layer ${name} is not valid.`;
        }
        const { studies = [] } = project;
        if (!Array.isArray(studies) || studies.length > MAX_ITEMS) return 'What was found out about a video is not valid.';
        for (const { mediaId, ...study } of studies.map(one => (isObject(one) ? one : {}))) {
            const problem = media.some(({ id, kind }) => id === mediaId && (kind === 'video' || (kind === 'image' && study.kind !== 'steady'))) ? effectsOf.problemOfStudy(study) : 'What was found out about a video is not valid.';
            if (problem) return problem;
        }
        const { joins = [] } = project;
        const main = layers.find(layer => layer.main).items;
        const places = new Map(main.map(({ id }, i) => [id, main[i + 1]?.id]));
        const isJoinRight = (join) => isObject(join) && Object.keys(join).sort().join() === 'from,kind,length,to' && Object.hasOwn(JOINS, join.kind) && Number.isInteger(join.length)
            && join.length >= JOIN_LENGTH[0] && join.length <= JOIN_LENGTH[1] && isText(join.to) && places.get(join.from) === join.to;
        if (!Array.isArray(joins) || !joins.every(isJoinRight) || new Set(joins.map(({ to }) => to)).size !== joins.length) return 'What happens between two clips of the project is not valid.';
        const items = layers.flatMap(layer => layer.items);
        if (items.length > MAX_ITEMS) return `A project can have at most ${MAX_ITEMS} clips.`;
        if (!isUnique(items)) return 'Two clips in the project have the same id.';
        for (const item of items) {
            if (!isText(item.id)) return 'A clip in the project is not valid.';
            const layer = layers.find(({ items: own }) => own.includes(item));
            if (!LOOKS[layer.type]) continue; // of a kind that exportProblem() refuses
            const own = STYLES_OF[layer.type];
            if (own ? item.mediaId !== undefined || !own.isValid(item) : ['text', 'shape', 'strokes'].some(key => item[key] !== undefined)) return `${own ? `A ${layer.type}` : 'A clip'} in the project is not valid.`;
            const source = mediaOf(project, item);
            if (!source || layerTypeOf(source) !== layer.type) return 'A clip in the project has no video.';
            if (!layer.main && (!Number.isInteger(item.start) || item.start < 0 || item.start > 1e13)) return 'A clip in the project has no place in the timeline.';
            if (!layer.main && Object.entries(LOOKS[layer.type]).some(([key, [least, most]]) => !Number.isFinite(item[key]) || item[key] < least || item[key] > most)) return 'A setting of a clip in the project is not valid.';
            const { inFrame, outFrame, crop, turn } = item;
            if ((crop !== undefined || turn !== undefined) && !isView(source, item)) return 'The crop of a clip in the project is not valid.';
            if (item.effects !== undefined) {
                const problem = layer.type !== 'video' ? 'Only a video can have effects.' : effectsOf.problemOf(item.effects) || (item.effects.some(({ kind }) => kind === 'steady') && isImage(source) ? 'A photo cannot have the effect Steady.' : null);
                if (problem) return problem;
            }
            if (!Number.isInteger(inFrame) || !isCount(outFrame) || inFrame < 0 || outFrame <= inFrame || (outFrame > source.frames && !allowOutside)) return 'A clip in the project is outside its video.';
        }
        return null;
    }

    /** A valid project with every time calculated again from its frames. */
    const normalize = (project) => settle(project);

    return {
        VERSION, atRate, isExportRate, isSameRate, IMAGE, isImage, layerTypeOf, picturesIn, RATIOS, PICTURES, LAYER_TYPES, LOOKS, PAINTS, ALIGNS, STYLES, TEXT_KEYS, MAX_TEXT, SOUND_FPS, SHAPES, SPAN, STYLES_OF, paint, isBlur, shownTexts, shownDrawn, shownBlurs, placeBlur, underBlur, addText, addShape, addStroke, setStyle, nameOf, MAX_ITEMS, toMicroseconds, toFrame, mainLayer, placedLayers, endOf, pastEnd, shownLayers, heardSounds, isLayered, isPlain,
        JOINS, JOIN_LENGTH, hasJoins, blendAt, borderOf, setJoin, copyJoin, joinChanges,
        studiesOf, lookOf, hasEffects, whyNoEffects, addEffect, removeEffect, setEffect, copyEffects, missingStudies, addStudy, tidy,
        seen, isCut, viewOf, sameView, turnRect, fitCrop, roomyCrop, shareOf, setCrop: withBlurs(setCrop), shapes, isCropped, placeLayer, smallLayers, allUsed, moveTo, toLayer: withBlurs(toLayer), nextLayer, addLayer, setLook: withBlurs(setLook, false), setLayer, moveLayer, whyKeepMedia, totalFrames, duration, find, frameAt, layout, placeOfItem,
        create, upgrade, trim, split, remove: withBlurs(remove), move: withBlurs(move), insert: withBlurs(insert), showOnly, removeMedia, pickOutput: withBlurs(pickOutput),
        createHistory, everywhere, addMedia, drag, commit, cancelDrag, undo, redo, renumber, outsideOf,
        usedMedia, isJoin, place, baseSize, frameSize, isFramed, soundFor, differences, keptParts, placedParts, isUnedited, isUntouched, exportProblem, validate, normalize,
    };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeProject;
