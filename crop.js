/**
 * crop.js - The filters that crop and turn a clip, and the search for black borders.
 *
 * What a clip shows is decided in public/project.js, see seen(). A view is { crop, turn } of a clip, and
 * crop is in pixels of the picture as FFmpeg gives it, so an upright phone video is already upright.
 */
const { spawn } = require('child_process');
const projects = require('./public/project');

const TURNS = { 90: ['transpose=clock'], 180: ['hflip', 'vflip'], 270: ['transpose=cclock'] };

/** Filters for all that is seen of a clip. Its pixels keep their shape, so a resize has to follow. */
const viewFilters = ({ crop, turn } = {}) => [...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []), ...(TURNS[turn] || [])];

/** The same for a picture of another size, such as the copy for the player. */
const shareFilters = ({ width, height }, { crop, turn } = {}) => [
    ...(crop ? [`crop=iw*${crop.width}/${width}:ih*${crop.height}/${height}:iw*${crop.x}/${width}:ih*${crop.y}/${height}`] : []), ...(TURNS[turn] || []),
];

/** For the AI: some pixels more than the crop, and not turned yet. trimFilters() takes them away. */
function roomFilters(source, { crop } = {}) {
    if (!crop) return [];
    const { x, y, width, height } = projects.roomyCrop(source, crop);
    return [`crop=${width}:${height}:${x}:${y}:exact=1`];
}

/** After the AI, at any scale: only the crop is left, and it is turned. */
function trimFilters(source, { crop, turn } = {}) {
    if (!crop) return TURNS[turn] || [];
    const room = projects.roomyCrop(source, crop);
    const part = (side, value, all) => `i${side}*${value}/${all}`;
    return [`crop=${part('w', crop.width, room.width)}:${part('h', crop.height, room.height)}:${part('w', crop.x - room.x, room.width)}:${part('h', crop.y - room.y, room.height)}:exact=1`, ...(TURNS[turn] || [])];
}

// ─── Black borders ──────────────────────────────────────────────────
const PLACES = 12;     // pictures of a clip that are looked at
const DARK = 36;       // brightness, 0 to 255. Black is 16, and old tapes have some noise in it.
const BRIGHT_PART = 0.015; // of a line. More bright pixels than this, and it is no border any more.
const AGREE = 0.34;    // part of the pictures that have to show the same border

/** The part of one picture that is not black: { left, top, right, bottom } counted from each side, or null if it is all dark. */
function contentOf(light, width, height) {
    const isSeen = (count, of) => count > of * BRIGHT_PART;
    const rows = new Uint32Array(height);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (light[y * width + x] > DARK) rows[y]++;
    const top = rows.findIndex(count => isSeen(count, width));
    if (top < 0) return null;
    const last = rows.findLastIndex(count => isSeen(count, width));
    const columns = new Uint32Array(width);
    for (let y = top; y <= last; y++) for (let x = 0; x < width; x++) if (light[y * width + x] > DARK) columns[x]++;
    const left = columns.findIndex(count => isSeen(count, last - top + 1));
    if (left < 0) return null;
    return { left, top, right: width - 1 - columns.findLastIndex(count => isSeen(count, last - top + 1)), bottom: height - 1 - last };
}

/**
 * The borders that all pictures have: { left, top, right, bottom }, or null if there are none. A dark picture seems
 * to have large borders, so the smallest one counts, and only if enough other pictures show the same.
 */
function commonBorders(contents, width, height) {
    const found = contents.filter(one => one && (width - one.left - one.right) * (height - one.top - one.bottom) >= width * height * 0.1);
    if (!found.length) return null;
    const sideOf = (side, all) => {
        const least = Math.min(...found.map(one => one[side]));
        const same = found.filter(one => one[side] - least <= Math.max(2, all * 0.01)).length;
        return least > 1 && same >= Math.max(1, found.length * AGREE) ? least : 0;
    };
    const borders = { left: sideOf('left', width), top: sideOf('top', height), right: sideOf('right', width), bottom: sideOf('bottom', height) };
    return Object.values(borders).some(Boolean) ? borders : null;
}

/** The brightness of one picture, or null if it cannot be read. */
function lightAt(ffmpegPath, file, seconds, bytes, onStart) {
    const proc = spawn(ffmpegPath, ['-v', 'error', '-nostdin', '-threads', '1', '-ss', Math.max(0, seconds).toFixed(6), '-i', file, '-map', '0:V:0', '-frames:v', '1',
        '-vf', 'format=yuv420p,extractplanes=y', '-f', 'rawvideo', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    onStart(proc);
    return new Promise((resolve) => {
        const parts = [];
        proc.stdout.on('data', part => parts.push(part));
        proc.on('error', () => resolve(null));
        proc.on('close', () => { const data = Buffer.concat(parts); resolve(data.length === bytes ? data : null); });
    });
}

/**
 * Look for black borders in the frames from "in" to "out". file: what the player shows, size: its width and height, null if they are those of the original,
 * source: width and height of the original, num and den: its rate. Returns a crop for the original, or null.
 */
async function findBorders({ ffmpegPath, file, size: own, source, num, den, in: from, out }, onStart = () => {}) {
    const size = own || source;
    const count = Math.min(PLACES, out - from);
    const left = Array.from({ length: count }, (_, i) => from + Math.floor((i + 0.5) * (out - from) / count));
    const contents = [];
    const work = async () => {
        for (let frame; (frame = left.shift()) !== undefined;) {
            const light = await lightAt(ffmpegPath, file, (frame - 0.4) * den / num, size.width * size.height, onStart);
            if (light) contents.push(contentOf(light, size.width, size.height));
        }
    };
    await Promise.all([work(), work(), work(), work()]);
    if (!contents.length) throw new Error('No picture of this clip could be read.');
    const borders = commonBorders(contents, size.width, size.height);
    if (!borders) return null;
    // The edge of a border is often soft, so one pixel more goes with it
    const inside = (border, all, whole) => (border ? 2 * Math.ceil((Math.ceil(border * whole / all) + 1) / 2) : 0);
    const [x, y] = [inside(borders.left, size.width, source.width), inside(borders.top, size.height, source.height)];
    const crop = projects.fitCrop(source, {
        x, y, width: source.width - x - inside(borders.right, size.width, source.width), height: source.height - y - inside(borders.bottom, size.height, source.height),
    });
    return crop;
}

module.exports = { viewFilters, shareFilters, roomFilters, trimFilters, contentOf, commonBorders, findBorders };
