/**
 * image-copy.js - Makes a photo or another picture ready for editing.
 *
 * A picture can come from anybody, so its ending says nothing. Its first bytes decide what it is and how large it is, before any
 * program decodes it, and FFmpeg gets no other choice of format. It writes a plain copy: upright, not larger than an export
 * can use, and without anything else that was in the file. The player and the export only read this copy, never the original.
 *
 * To the rest of the app, a picture is a video that shows the same frame for a very long time. The export reads it once, and repeats it.
 */
const fs = require('fs');
const path = require('path');
const control = require('./job-control');
const storage = require('./storage');
const { run, lastError } = require('./ai-upscaler');
const { keyOf, makeRoom } = require('./preview-copy');
const projects = require('./public/project');

const NUMBERING = 'image/1'; // change this when the copies get another size
const EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.bmp'];
const MOST = { jpg: 220e6, other: 120e6 }; // pixels. A decoder needs up to 3 bytes for one of a JPG, and 8 for the others
const COPY = { side: 8192, pixels: 24.5e6 }; // the largest copy for the export. A usual phone photo keeps all of its pixels
const SMALL = 1920; // the longest side of the one for the player
const REFUSED = {
    svg: 'This is an SVG drawing, which VideoForge cannot open. Save it as a PNG first.',
    heic: 'This is a HEIC photo, which VideoForge cannot open. Save it as a JPG first.',
    avif: 'This is an AVIF picture, which VideoForge cannot open. Save it as a JPG or PNG first.',
    gif: 'This is a GIF, which VideoForge cannot open. Save it as a PNG or a video first.',
    tif: 'This is a TIFF picture, which VideoForge cannot open. Save it as a JPG or PNG first.',
    moving: 'This is a moving WebP, which VideoForge cannot open. Save it as a video first.',
};
const DAMAGED = 'This picture is damaged and cannot be opened.';
const isImage = (ext) => EXTS.includes(ext);
/** What to say about a file with this ending, or null if it is none of these. */
const whyNot = (ext) => REFUSED[{ '.svg': 'svg', '.svgz': 'svg', '.heic': 'heic', '.heif': 'heic', '.avif': 'avif', '.gif': 'gif', '.tif': 'tif', '.tiff': 'tif' }[ext]] || null;

// ─── What the file says about itself ────────────────────────────────
/** The way the camera was held, 1 to 8, from the block of facts that cameras write. 1 if it is not there or makes no sense. */
function orientationIn(data) {
    const start = data.toString('latin1', 0, 6) === 'Exif\0\0' ? 6 : 0;
    const isLittle = data.toString('latin1', start, start + 2) === 'II';
    const read = (at, size) => (at + size > data.length ? 0 : size === 2 ? (isLittle ? data.readUInt16LE(at) : data.readUInt16BE(at)) : isLittle ? data.readUInt32LE(at) : data.readUInt32BE(at));
    if (read(start + 2, 2) !== 42) return 1;
    const list = start + read(start + 4, 4);
    for (let i = 0, count = Math.min(200, read(list, 2)); i < count; i++) {
        const at = list + 2 + i * 12;
        if (read(at, 2) === 0x0112) return read(at + 8, 2) >= 1 && read(at + 8, 2) <= 8 ? read(at + 8, 2) : 1;
    }
    return 1;
}

/** { type, width, height, orientation, hasAlpha } from the first bytes. Throws with a message for the user. Nothing is decoded. */
function describe(file) {
    const handle = fs.openSync(file, 'r');
    try {
        const read = (at, length) => {
            const data = Buffer.alloc(length);
            return data.subarray(0, fs.readSync(handle, data, 0, length, at));
        };
        const need = (at, length) => {
            const data = read(at, length);
            if (data.length < length) throw new Error(DAMAGED);
            return data;
        };
        const head = read(0, 1024);
        const text = head.toString('latin1');
        if (head[0] === 0xff && head[1] === 0xd8) {
            let orientation = 1;
            for (let at = 2, count = 0; count < 2000; count++) {
                const [mark, kind] = need(at, 2);
                if (mark !== 0xff) throw new Error(DAMAGED);
                if (kind === 0xff) { at++; continue; } // filled up
                if (kind === 0xd9 || kind === 0xda) break; // the picture begins without a size
                const length = need(at + 2, 2).readUInt16BE();
                if (length < 2) break;
                if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) {
                    const size = need(at + 5, 4);
                    return { type: 'jpg', width: size.readUInt16BE(2), height: size.readUInt16BE(0), orientation, hasAlpha: false };
                }
                if (kind === 0xe1 && orientation === 1) orientation = orientationIn(read(at + 4, length - 2));
                at += 2 + length;
            }
            throw new Error(DAMAGED);
        }
        if (text.startsWith('\x89PNG\r\n\x1a\n')) {
            if (text.slice(12, 16) !== 'IHDR' || head.length < 33) throw new Error(DAMAGED);
            const found = { type: 'png', width: head.readUInt32BE(16), height: head.readUInt32BE(20), orientation: 1, hasAlpha: [4, 6].includes(head[25]) };
            for (let at = 33, count = 0; count < 2000; count++) {
                const part = need(at, 8);
                const [length, name] = [part.readUInt32BE(), part.toString('latin1', 4)];
                if (name === 'IDAT' || name === 'IEND') break;
                if (name === 'tRNS') found.hasAlpha = true;
                if (name === 'eXIf') found.orientation = orientationIn(read(at + 8, Math.min(length, 65536)));
                at += 12 + length;
            }
            return found;
        }
        if (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP') {
            if (head.length < 30) throw new Error(DAMAGED);
            const kind = text.slice(12, 16);
            if (kind === 'VP8 ') return { type: 'webp', width: head.readUInt16LE(26) & 0x3fff, height: head.readUInt16LE(28) & 0x3fff, orientation: 1, hasAlpha: false };
            if (kind === 'VP8L') {
                const bits = head.readUInt32LE(21);
                return { type: 'webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, orientation: 1, hasAlpha: Boolean(bits >>> 28 & 1) };
            }
            if (kind !== 'VP8X') throw new Error(DAMAGED);
            if (head[20] & 0x02) throw new Error(REFUSED.moving);
            const found = { type: 'webp', width: head.readUIntLE(24, 3) + 1, height: head.readUIntLE(27, 3) + 1, orientation: 1, hasAlpha: Boolean(head[20] & 0x10) };
            const { size } = fs.fstatSync(handle);
            for (let at = 30, count = 0; head[20] & 0x08 && at + 8 <= size && count < 2000; count++) {
                const part = need(at, 8);
                const length = part.readUInt32LE(4);
                if (part.toString('latin1', 0, 4) === 'EXIF') { found.orientation = orientationIn(read(at + 8, Math.min(length, 65536))); break; }
                at += 8 + length + length % 2;
            }
            return found;
        }
        if (text.startsWith('BM') && head.length >= 30) {
            const isOld = head.readUInt32LE(14) === 12;
            return { type: 'bmp', width: isOld ? head.readUInt16LE(18) : head.readInt32LE(18), height: isOld ? head.readUInt16LE(20) : Math.abs(head.readInt32LE(22)), orientation: 1, hasAlpha: false };
        }
        if (text.slice(4, 8) === 'ftyp') {
            const brands = text.slice(8, 64);
            if (/avi[fs]/.test(brands)) throw new Error(REFUSED.avif);
            if (/hei[cxmsf]|hev[cxms]|mif1|msf1/.test(brands)) throw new Error(REFUSED.heic);
        }
        if (/<svg[\s>]/i.test(text) || /^\W*<\?xml/i.test(text)) throw new Error(REFUSED.svg);
        if (text.startsWith('GIF8')) throw new Error(REFUSED.gif);
        if (/^(II\*\0|MM\0\*)/.test(text)) throw new Error(REFUSED.tif);
        throw new Error('This is not a picture that VideoForge knows. It can open JPG, PNG, WebP and BMP.');
    } finally {
        fs.closeSync(handle);
    }
}

/** The same, and it is small enough to be opened. The size is the one of the upright picture. */
function check(file) {
    const found = describe(file);
    const { type, width, height, orientation } = found;
    if (!(width > 0 && height > 0)) throw new Error(DAMAGED);
    const most = MOST[type] || MOST.other;
    if (width * height > most) throw new Error(`This picture is too large: ${width} × ${height}. VideoForge can open ${type === 'jpg' ? 'a JPG' : 'one like this'} with up to ${most / 1e6} megapixels.`);
    return { ...found, ...(orientation >= 5 ? { width: height, height: width } : {}) };
}

// ─── The copies ─────────────────────────────────────────────────────
const UPRIGHT = { 2: ['hflip'], 3: ['hflip', 'vflip'], 4: ['vflip'], 5: ['transpose=0'], 6: ['transpose=1'], 7: ['transpose=3'], 8: ['transpose=2'] };
const DECODERS = { jpg: 'jpeg_pipe', png: 'png_pipe', webp: 'webp_pipe', bmp: 'bmp_pipe' };
const even = (n) => Math.max(2, 2 * Math.round(n / 2));
/** Even numbers, because the colours of a video have half the size. */
const sizeWithin = ({ width, height }, factor) => ({ width: even(width * factor), height: even(height * factor) });

/** The file that is read: the one for the player, or the one for the export. */
const copyPath = (dir, { key, small }, isSmall = false) => path.join(dir, `${key}${isSmall && small ? '.small' : ''}.png`);

const isMap = (map, key) => map?.numbering === NUMBERING && map.key === key && map.source?.isImage === true && Number.isInteger(map.source.width) && Number.isInteger(map.source.height);

function findMap(dir, key) {
    try {
        const map = JSON.parse(fs.readFileSync(path.join(dir, `${key}.json`), 'utf8'));
        if (!isMap(map, key)) return null;
        const now = new Date();
        for (const file of [path.join(dir, `${key}.json`), copyPath(dir, map), copyPath(dir, map, true)]) fs.utimesSync(file, now, now); // used now
        return map;
    } catch (e) {
        return null; // not made yet, or damaged
    }
}

/** Make the copies of a picture. task and options: like prepare() in preview-copy.js, and it resolves to the same kind of map. */
async function prepare(task, { ffmpegPath, dir, keepKeys = [], watch = control.noWatch }) {
    const key = await keyOf(task.inputPath, ffmpegPath);
    const saved = findMap(dir, key);
    if (saved) return saved;
    const found = check(task.inputPath);
    const { type, orientation, hasAlpha } = found;
    const size = sizeWithin(found, Math.min(1, COPY.side / Math.max(found.width, found.height), Math.sqrt(COPY.pixels / (found.width * found.height))));
    const small = Math.max(size.width, size.height) > SMALL ? sizeWithin(size, SMALL / Math.max(size.width, size.height)) : null;
    makeRoom(dir, size.width * size.height * 5, [key, ...keepKeys]);

    const parts = [`${key}.${storage.ownerTag()}.part.png`, `${key}.small.${storage.ownerTag()}.part.png`].map(name => path.join(dir, name));
    const across = ({ width, height }) => (orientation >= 5 ? `${height}:${width}` : `${width}:${height}`);
    const isResized = size.width !== found.width || size.height !== found.height;
    // What cannot be seen gets black, so it never shines through at an edge. The colours are resized together with how solid they are.
    const resize = (wanted, isNeeded) => (isNeeded ? [`scale=${across(wanted)}:flags=area+accurate_rnd+full_chroma_int`] : []);
    const solid = hasAlpha ? ['format=gbrap', 'premultiply=inplace=1'] : [];
    const last = [...(hasAlpha ? ['unpremultiply=inplace=1', 'format=rgba'] : ['format=rgb24']), 'sidedata=delete', 'setparams=range=unknown:color_primaries=unknown:color_trc=unknown:colorspace=unknown', 'setsar=1'];
    // Resized first and turned after that, because the smaller picture needs less memory
    const start = `[0:v:0]${[...solid, ...resize(size, isResized), ...(UPRIGHT[orientation] || []), 'null'].join(',')}`;
    const graph = small ? `${start},split[a][b];[a]${last.join(',')}[large];[b]scale=${small.width}:${small.height}:flags=area+accurate_rnd+full_chroma_int,${last.join(',')}[small]` : `${start},${last.join(',')}[large]`;
    const output = (name, file) => ['-map', `[${name}]`, '-frames:v', '1', '-map_metadata', '-1', '-c:v', 'png', '-compression_level', '3', '-f', 'image2pipe', file];
    try {
        const maker = run(task, ffmpegPath, ['-hide_banner', '-nostats', '-nostdin', '-y', '-v', 'level+error', '-protocol_whitelist', 'file', '-threads', '1', '-noautorotate', '-f', DECODERS[type], '-i', task.inputPath,
            '-filter_complex', graph, ...output('large', parts[0]), ...(small ? output('small', parts[1]) : [])], { stdio: ['ignore', 'ignore', 'pipe'] });
        maker.proc.stderr.on('data', () => watch.progress('read', {}));
        const code = await maker.done;
        control.throwIfCancelled(task);
        const isMade = [[parts[0], size], ...(small ? [[parts[1], small]] : [])].every(([file, wanted]) => {
            if (!fs.existsSync(file)) return false;
            const { width, height } = describe(file);
            return width === wanted.width && height === wanted.height;
        });
        if (maker.startError) throw maker.startError;
        if (code !== 0 || !isMade || lastError(maker.output)) {
            console.error('[Image]', maker.output.trim().split('\n').at(-1));
            throw new Error(DAMAGED);
        }
        if (await keyOf(task.inputPath, ffmpegPath) !== key) throw new Error('The file changed while it was being read. Please try again.');
        const map = {
            key, numbering: NUMBERING, frames: projects.IMAGE.frames, direct: false, reason: 'a picture', damaged: [], small,
            source: {
                isImage: true, hasAlpha, ...size, shape: size.width / size.height, matrix: 'bt709', hdr: false, fps: projects.IMAGE.fps, num: 1000, den: 1, codec: 'png', clock: null,
                isMpeg: false, steadyClock: false, hasAudio: false, sampleRate: 48000, layout: 'stereo', channels: 2, maxGap: 0, packets: null, duration: 0,
            },
        };
        fs.renameSync(parts[0], copyPath(dir, map));
        if (small) fs.renameSync(parts[1], copyPath(dir, map, true));
        const temp = path.join(dir, `${key}.${storage.ownerTag()}.part.json`);
        fs.writeFileSync(temp, JSON.stringify(map));
        fs.renameSync(temp, path.join(dir, `${key}.json`));
        return map;
    } finally {
        for (const file of parts) fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 100, recursive: true });
    }
}

/**
 * Two pictures, the colours and how solid they are, become one on black. Not with the filter premultiply: it leaves a mark on the picture,
 * and FFmpeg takes that as a reason to undo it when the result is written as a PNG.
 */
const ON_BLACK = 'blend=all_mode=multiply';

/** How a copy is opened. */
const inputArgs = (file) => ['-f', 'png_pipe', '-i', file];

/**
 * One picture on black, as the main video and the AI get it: FFmpeg options up to a stream called [v], like pictureInput() in
 * cut-export.js. Filters that look at neighbouring pictures have nothing to do here.
 */
function pictureInput({ inputPath }, { hasAlpha }, after, dir) {
    fs.mkdirSync(dir, { recursive: true });
    const graph = path.join(dir, 'picture.txt');
    fs.writeFileSync(graph, hasAlpha ? ['[0:v:0]format=gbrap,split[c][a]', '[c]format=gbrp[seen]', '[a]alphaextract,format=gbrp[solid]', `[seen][solid]${[ON_BLACK, ...after].join(',')}[v]`].join(';\n')
        : `[0:v:0]${['format=gbrp', ...after].join(',')}[v]`);
    return { inputs: inputArgs(inputPath), outputs: [], count: 1, graph: ['-/filter_complex', graph] };
}

/** Show one picture for so many frames. */
const repeatFilters = (length) => ['loop=loop=-1:size=1:start=0', 'setpts=N/(25*TB)', `trim=end_frame=${length}`];

module.exports = { ON_BLACK, EXTS, MOST, NUMBERING, isImage, whyNot, describe, check, prepare, copyPath, inputArgs, pictureInput, repeatFilters };
