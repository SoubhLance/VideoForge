/**
 * text-export.js - Lays pictures of texts over the pictures of the video.
 *
 * The page draws every text with public/text.js, in the final size, and sends it as pixels: red, green, blue
 * and how solid it is. Here they become a list of the pixels that change, with what stays of the video and
 * what is added. So a frame costs only as much as its letters, and several texts can become one list.
 * Shapes and drawings are the same. If nothing but these lies on the video, FFmpeg gets them as pictures and lays them on itself.
 */
const zlib = require('zlib');

const ONE = 1 << 14; // all of a pixel
const HALF = ONE / 2;
const WEIGHTS = { bt601: [0.299, 0.114], bt709: [0.2126, 0.0722] };
const MAX_SIDE = 16384;
const MAX_KEPT = 400e6; // bytes of pictures that wait for their export

// ─── Pictures from the page ─────────────────────────────────────────
/**
 * Check what the page sent: { data: packed pixels, left, top, width, height, frameWidth, frameHeight: in pixels }.
 * Returns the picture, or throws.
 */
function readPicture(data, numbers) {
    const [left, top, width, height, frameWidth, frameHeight] = ['left', 'top', 'width', 'height', 'frameWidth', 'frameHeight'].map(key => (/^\d{1,5}$/.test(numbers[key]) ? Number(numbers[key]) : -1));
    const isInside = left >= 0 && top >= 0 && width > 0 && height > 0 && frameWidth <= MAX_SIDE && frameHeight <= MAX_SIDE && left + width <= frameWidth && top + height <= frameHeight;
    if (!isInside || !Buffer.isBuffer(data)) throw new Error('The picture of a text is not valid.');
    const picture = { data, left, top, width, height, frameWidth, frameHeight };
    unpack(picture); // now, not hours later in the queue
    return picture;
}

function unpack({ data, width, height }) {
    const bytes = width * height * 4;
    let pixels = null;
    try {
        pixels = zlib.gunzipSync(data, { maxOutputLength: bytes });
    } catch (err) { /* too large, or damaged */ }
    if (pixels?.length !== bytes) throw new Error('The picture of a text is not complete.');
    return pixels;
}

/** Pictures wait here until the export that they belong to is started. */
function createStore() {
    const kept = new Map();
    let next = 1;
    return {
        add(picture) {
            kept.set(`t${next}`, picture);
            let bytes = [...kept.values()].reduce((sum, { data }) => sum + data.length, 0);
            for (const [id, { data }] of kept) { // the page gave up on the oldest ones
                if (bytes <= MAX_KEPT) break;
                bytes -= data.length;
                kept.delete(id);
            }
            return `t${next++}`;
        },
        get: (id) => (typeof id === 'string' ? kept.get(id) : undefined),
        remove(ids) { for (const id of ids) kept.delete(id); },
    };
}

// ─── Lists of pixels ────────────────────────────────────────────────
/** A list for picture i420: { at: places in the frame, keep, add: of ONE }, in the order of their places. frame: see shapeOf() in layer-export.js. */
function listOf(picture, frame) {
    const { left, top, width, height } = picture;
    if (picture.frameWidth !== frame.width || picture.frameHeight !== frame.height) {
        throw new Error('The texts were drawn for another size of the result. Please start the export again.');
    }
    const pixels = unpack(picture);
    const [red, blue] = WEIGHTS[frame.matrix] || WEIGHTS.bt601;
    const green = 1 - red - blue;
    const [black, light, colour] = frame.range === 'pc' ? [0, 1, 1] : [16, 219 / 255, 224 / 255];
    const [half, size] = [frame.width / 2, frame.width * frame.height];
    const [firstColumn, firstRow] = [left >> 1, top >> 1];
    const across = ((left + width + 1) >> 1) - firstColumn;
    const down = ((top + height + 1) >> 1) - firstRow;
    const chroma = new Float32Array(across * down * 3); // how solid, and the two colours
    let count = 0;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) count++;
    const list = { at: new Int32Array(count + across * down * 2), keep: new Int32Array(count + across * down * 2), add: new Int32Array(count + across * down * 2) };
    let n = 0;
    for (let row = 0, i = 0; row < height; row++) {
        const line = (top + row) * frame.width + left;
        const under = (((top + row) >> 1) - firstRow) * across - firstColumn;
        for (let column = 0; column < width; column++, i += 4) {
            const solid = pixels[i + 3];
            if (!solid) continue;
            const part = solid / 255;
            const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
            const y = red * r + green * g + blue * b;
            list.at[n] = line + column;
            list.keep[n] = Math.round((1 - part) * ONE);
            list.add[n++] = Math.round(part * (black + y * light) * ONE);
            const c = (under + ((left + column) >> 1)) * 3;
            chroma[c] += part / 4;
            chroma[c + 1] += part / 4 * (128 + (b - y) / (2 * (1 - blue)) * colour);
            chroma[c + 2] += part / 4 * (128 + (r - y) / (2 * (1 - red)) * colour);
        }
    }
    for (const plane of [0, 1]) {
        for (let row = 0; row < down; row++) {
            const line = size + plane * size / 4 + (firstRow + row) * half + firstColumn;
            for (let column = 0; column < across; column++) {
                const c = (row * across + column) * 3;
                if (!chroma[c]) continue;
                list.at[n] = line + column;
                list.keep[n] = Math.round((1 - chroma[c]) * ONE);
                list.add[n++] = Math.round(chroma[c + 1 + plane] * ONE);
            }
        }
    }
    return { at: list.at.slice(0, n), keep: list.keep.slice(0, n), add: list.add.slice(0, n) };
}

/** Two lists as one: over lies on under. */
function merge(under, over) {
    const [a, b] = [under.at.length, over.at.length];
    const list = { at: new Int32Array(a + b), keep: new Int32Array(a + b), add: new Int32Array(a + b) };
    let [i, k, n] = [0, 0, 0];
    for (; i < a || k < b; n++) {
        const place = Math.min(i < a ? under.at[i] : Infinity, k < b ? over.at[k] : Infinity);
        let [keep, add] = [ONE, 0];
        if (i < a && under.at[i] === place) {
            [keep, add] = [under.keep[i], under.add[i]];
            i++;
        }
        if (k < b && over.at[k] === place) {
            add = Math.round(add * over.keep[k] / ONE) + over.add[k];
            keep = Math.round(keep * over.keep[k] / ONE);
            k++;
        }
        list.at[n] = place;
        list.keep[n] = keep;
        list.add[n] = add;
    }
    return { at: list.at.slice(0, n), keep: list.keep.slice(0, n), add: list.add.slice(0, n) };
}

/** A picture for the overlay filter of FFmpeg: { left, top, width, height: even numbers, data: yuva420p }. */
function planesOf(picture, frame) {
    const { at, keep, add } = listOf(picture, frame);
    const [left, top] = [picture.left & ~1, picture.top & ~1];
    const [width, height] = [(picture.left + picture.width + 1 & ~1) - left, (picture.top + picture.height + 1 & ~1) - top];
    const [size, own, half] = [frame.width * frame.height, width * height, frame.width / 2];
    const data = Buffer.alloc(own * 5 / 2);
    data.fill(128, own, own * 3 / 2);
    for (let i = 0; i < at.length; i++) {
        const solid = ONE - keep[i];
        if (!solid) continue;
        const value = Math.min(255, Math.round(add[i] / solid));
        if (at[i] < size) {
            const place = (Math.floor(at[i] / frame.width) - top) * width + at[i] % frame.width - left;
            data[place] = value;
            data[own * 3 / 2 + place] = Math.round(255 * solid / ONE);
        } else {
            const plane = at[i] < size * 5 / 4 ? 0 : 1;
            const inside = at[i] - size - plane * size / 4;
            data[own + plane * own / 4 + (Math.floor(inside / half) - top / 2) * width / 2 + inside % half - left / 2] = value;
        }
    }
    return { left, top, width, height, data };
}

/** Lay a list over a frame. */
function blend(target, { at, keep, add }) {
    for (let i = 0; i < at.length; i++) {
        const place = at[i];
        target[place] = (target[place] * keep[i] + add[i] + HALF) >> 14;
    }
}

/**
 * Keeps the lists of the texts that are seen now. Texts that lie directly on each other become one list, which is
 * made again when one of them starts or ends.
 */
function createTexts(frame) {
    const single = new Map(); // text → its list
    let groups = new Map();   // ids of a group → its list
    let used = new Map();
    const one = (text) => {
        if (!single.has(text)) single.set(text, listOf(text.picture, frame));
        return single.get(text);
    };
    return {
        /** texts: [{ id, picture }], the one behind first. */
        draw(target, texts) {
            const key = texts.map(({ id }) => id).join();
            let list = groups.get(key) || used.get(key);
            if (!list) { // often only the last one has just started
                const before = groups.get(texts.slice(0, -1).map(({ id }) => id).join());
                list = before ? merge(before, one(texts.at(-1))) : texts.map(one).reduce(merge);
            }
            used.set(key, list);
            blend(target, list);
        },
        /** After each frame: forget the groups that were not used in it. */
        next() { [groups, used] = [used, new Map()]; },
        forget(text) { single.delete(text); },
    };
}

module.exports = { readPicture, createStore, listOf, planesOf, merge, blend, createTexts };
