/**
 * layer-export.js - Lays the videos on top over the pictures of the main video.
 *
 * The main video is read, cut, cleaned and enlarged exactly as without layers, in one pass. Its finished
 * pictures come through here one at a time, and what lies on top is drawn into them. So it does not
 * matter how many layers begin or end: the main video never notices.
 *
 * Every clip on top has an FFmpeg of its own that sends its pictures in their final size. They wait in
 * the pipe until their turn, so only one picture of each clip is in memory. If too many clips are seen
 * at once, the pictures of some are saved to the disk first. No program ever gets a list of all clips.
 *
 * Texts, shapes and drawings have no program. Each is one picture that the page has drawn, see text-export.js.
 * A blur box hides what is below it, see blur.js.
 */
const fs = require('fs');
const path = require('path');
const project = require('./public/project');
const control = require('./job-control');
const { freeSpace, gigabytes } = require('./storage');
const { run, stop, lastError } = require('./ai-upscaler');
const { viewFilters } = require('./crop');
const { steadyFilters, colourFilters } = require('./effect-export');
const { pictureInput } = require('./cut-export');
const { seenSize } = require('./cut-join');
const { createTexts, planesOf } = require('./text-export');
const { takeFrom, send, pump } = require('./join-mixer');
const { blurFilters, maskOf, blurInto } = require('./blur');
const images = require('./image-copy');

// live: clips that are read at the same time. images: the same for photos. titles: texts, shapes and blur boxes that FFmpeg puts on the video itself. Changed by the tests
const limits = { live: 8, images: 4, reserveBytes: 2e9, titles: 32 };
const MAX_TITLE_BYTES = 400e6; // of their pictures, which stay in memory
const OPEN_BEFORE = 50; // frames before its first picture, so a program has time to start
const REPORT_EVERY = 25;
const EDGE = 4; // pixels around a picture that is turned, so its edge does not become dark
const even = (n) => 2 * Math.ceil(n / 2);

// ─── Where a clip is ────────────────────────────────────────────────
/**
 * frame: { width, height: of the pictures, shown: the same as people see it, if its pixels are not square,
 *          matrix: bt601 or bt709, range: tv or pc }
 * box: see placeLayer() in project.js. Returns { left, top, width, height: even numbers, filters, light, colour }.
 * light and colour say how much of the clip is seen at every pixel, 0 to 255.
 */
function shapeOf(frame, box, matrix, extra = []) {
    const shown = frame.shown || frame;
    const across = frame.width / shown.width; // of a pixel
    const angle = box.angle * Math.PI / 180;
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    const isTurned = box.angle % 180 !== 0;
    const colours = `in_color_matrix=${matrix}:out_color_matrix=${frame.matrix}:out_range=${frame.range}`;
    const filters = [];
    let left, top, width, height, centreX, centreY, halfX;
    if (!isTurned) {
        const own = Math.max(2, Math.round(box.width * across));
        const [x, y] = [Math.round(box.x * across), box.y];
        [left, top] = [2 * Math.floor(x / 2), 2 * Math.floor(y / 2)];
        [width, height] = [even(x - left + own), even(y - top + box.height)];
        [centreX, centreY, halfX] = [x + own / 2, y + box.height / 2, own / 2];
        filters.push(`scale=${own}:${box.height}:flags=bicubic+accurate_rnd:${colours}`, 'setsar=1', 'format=yuv444p', ...(box.angle ? ['hflip', 'vflip'] : []),
            `pad=${width}:${height}:${x - left}:${y - top}`, `fillborders=${x - left}:${width - own - x + left}:${y - top}:${height - box.height - y + top}:smear`);
    } else {
        const [turnedX, turnedY] = [Math.abs(box.width * cos) + Math.abs(box.height * sin), Math.abs(box.width * sin) + Math.abs(box.height * cos)];
        const [ownX, ownY] = [even(turnedX * across) + 4, even(turnedY) + 4];
        [centreX, centreY, halfX] = [Math.round((box.x + box.width / 2) * across), Math.round(box.y + box.height / 2), box.width * across / 2];
        [left, top] = [2 * Math.floor((centreX - ownX / 2) / 2), 2 * Math.floor((centreY - ownY / 2) / 2)];
        const [x, y] = [centreX - ownX / 2 - left, centreY - ownY / 2 - top];
        [width, height] = [ownX + 2 * x, ownY + 2 * y];
        filters.push(`scale=${box.width}:${box.height}:flags=bicubic+accurate_rnd:${colours}`, 'setsar=1', 'format=yuv444p',
            `pad=${box.width + 2 * EDGE}:${box.height + 2 * EDGE}:${EDGE}:${EDGE}`, `fillborders=${EDGE}:${EDGE}:${EDGE}:${EDGE}:smear`,
            `rotate=${angle}:ow=${Math.round(ownX / across)}:oh=${ownY}`, `scale=${ownX}:${ownY}:flags=bicubic+accurate_rnd`, `pad=${width}:${height}:${x}:${y}`);
    }
    filters.push(...extra, 'format=yuv420p');

    const light = new Uint8Array(width * height);
    const [halfWidth, halfHeight, radius] = [halfX / across, box.height / 2, box.radius];
    for (let row = 0; row < height; row++) {
        if (top + row < 0 || top + row >= frame.height) continue;
        for (let column = Math.max(0, -left); column < Math.min(width, frame.width - left); column++) {
            const [dx, dy] = [(left + column + 0.5 - centreX) / across, top + row + 0.5 - centreY];
            const [x, y] = [Math.abs(dx * cos + dy * sin) - halfWidth + radius, Math.abs(dy * cos - dx * sin) - halfHeight + radius];
            const outside = Math.hypot(Math.max(x, 0), Math.max(y, 0)) + Math.min(Math.max(x, y), 0) - radius; // distance to the edge
            light[row * width + column] = Math.round(255 * box.opacity * Math.max(0, Math.min(1, 0.5 - outside)));
        }
    }
    const colour = new Uint8Array(width * height / 4);
    for (let row = 0; row < height; row += 2) {
        for (let column = 0; column < width; column += 2) {
            const at = row * width + column;
            colour[row / 2 * width / 2 + column / 2] = (light[at] + light[at + 1] + light[at + width] + light[at + width + 1] + 2) >> 2;
        }
    }
    return { left, top, width, height, filters, light: spansOf(light, width), colour: spansOf(colour, width / 2) };
}

/**
 * A picture that is not solid everywhere. Its colours lie on black, and alpha says how solid it is, made with the same filters.
 * Returns what draw() needs: { picture, light, colour }.
 */
function seeThrough(picture, alpha, { width, height, light, colour }) {
    const own = width * height;
    const result = Buffer.from(picture);
    const solid = new Float32Array(own); // 0 to 1
    for (let i = 0; i < own; i++) solid[i] = Math.max(0, Math.min(1, (alpha[i] - 16) / 219));
    const lightMask = new Uint8Array(own);
    const colourMask = new Uint8Array(own / 4);
    const plain = (value, black, part) => Math.max(0, Math.min(255, Math.round(black + (value - black) / part)));
    for (let i = 0; i < own; i++) {
        if (!solid[i]) continue;
        lightMask[i] = Math.round(light.mask[i] * solid[i]);
        result[i] = plain(picture[i], 16, solid[i]);
    }
    for (let row = 0; row < height; row += 2) for (let column = 0; column < width; column += 2) {
        const at = row * width + column;
        const i = row / 2 * width / 2 + column / 2;
        const part = (solid[at] + solid[at + 1] + solid[at + width] + solid[at + width + 1]) / 4;
        if (!part) continue;
        colourMask[i] = Math.round(colour.mask[i] * part);
        for (const from of [own, own * 5 / 4]) result[from + i] = plain(picture[from + i], 128, part);
    }
    return { picture: result, light: spansOf(lightMask, width), colour: spansOf(colourMask, width / 2) };
}

/** What is drawn in every row: { mask, rows: [{ row, from, to, solid: [from, to] which is copied as it is }] } */
function spansOf(mask, width) {
    const rows = [];
    for (let row = 0; row < mask.length / width; row++) {
        const line = mask.subarray(row * width, (row + 1) * width);
        const from = line.findIndex(value => value > 0);
        if (from < 0) continue;
        const to = line.findLastIndex(value => value > 0) + 1;
        const solid = line.indexOf(255);
        const hole = solid < 0 ? -1 : line.subarray(solid).findIndex(value => value < 255); // what comes after it is mixed too
        rows.push({ row, from, to, solid: solid < 0 ? [to, to] : [solid, hole < 0 ? width : solid + hole] });
    }
    return { mask, rows };
}

/** Draw one plane of a picture into the same plane of the frame. */
function drawPlane(target, targetAt, targetWidth, picture, pictureAt, width, left, top, { mask, rows }) {
    for (const { row, from, to, solid } of rows) {
        const out = targetAt + (top + row) * targetWidth + left;
        const own = pictureAt + row * width;
        const blend = (start, end) => {
            for (let i = start; i < end; i++) {
                const part = mask[row * width + i];
                target[out + i] = (target[out + i] * (255 - part) + picture[own + i] * part + 127) / 255;
            }
        };
        blend(from, solid[0]);
        target.set(picture.subarray(own + solid[0], own + solid[1]), out + solid[0]); // solid has no holes, see shapeOf()
        blend(solid[1], to);
    }
}

function draw(target, frame, picture, { left, top, width, height, light, colour }) {
    const [size, own] = [frame.width * frame.height, width * height];
    drawPlane(target, 0, frame.width, picture, 0, width, left, top, light);
    for (const plane of [0, 1]) drawPlane(target, size + plane * size / 4, frame.width / 2, picture, own + plane * own / 4, width / 2, left / 2, top / 2, colour);
}

/** Copy a part of a picture into another one of the same size. */
function copyBox(from, to, frame, { x, y, width, height }) {
    const size = frame.width * frame.height;
    const copy = (at, line, left, top, wide, high) => {
        for (let row = top; row < top + high; row++) to.set(from.subarray(at + row * line + left, at + row * line + left + wide), at + row * line + left);
    };
    const box = { left: Math.max(0, x), top: Math.max(0, y) };
    const [wide, high] = [Math.min(frame.width, x + width) - box.left, Math.min(frame.height, y + height) - box.top];
    copy(0, frame.width, box.left, box.top, wide, high);
    for (const plane of [0, 1]) copy(size + plane * size / 4, frame.width / 2, box.left / 2, box.top / 2, wide / 2, high / 2);
}

/**
 * Two clips overlap, and something lies behind them. own: both of them mixed, with black where nothing of them is seen.
 * target: what lies behind. boxes: where each clip is, blend: see blendAt() in project.js.
 */
function copyMixed(own, target, frame, [first, second], { share, shift }) {
    const { width, height } = frame;
    const inside = ({ x, y, width: wide, height: high }) => ({ left: Math.max(0, x), top: Math.max(0, y), right: Math.min(width, x + wide), bottom: Math.min(height, y + high) });
    const [a, b] = [inside(first), inside(second)];
    if (shift !== undefined) {
        const copy = (left, { top, bottom }, right) => { if (right > left) copyBox(own, target, frame, { x: left, y: top, width: right - left, height: bottom - top }); };
        copy(Math.max(0, a.left - shift), a, a.right - shift);
        copy(b.left + width - shift, b, Math.min(width, b.right + width - shift));
        return;
    }
    const size = width * height;
    for (const [from, half, black] of [[0, 1, 16], [size, 2, 128], [size * 5 / 4, 2, 128]]) {
        const across = width / half;
        for (let y = 0, i = from; y < height / half; y++) {
            const [inA, inB] = [a, b].map(({ top, bottom }) => y * half >= top && y * half < bottom);
            for (let x = 0; x < across; x++, i++) {
                const open = (inA && x * half >= a.left && x * half < a.right ? 0 : 1 - share) + (inB && x * half >= b.left && x * half < b.right ? 0 : share);
                target[i] = open ? Math.max(0, Math.min(255, Math.round(own[i] + open * (target[i] - black)))) : own[i];
            }
        }
    }
}

// ─── The clips on top ───────────────────────────────────────────────
/**
 * Clips that share one reading: they follow each other in a layer and in the file, and look the same.
 * layered: { project, files: Map of media id → { file, map } }. mainBoxes: [{ start, length, box, join }], where the main video is seen.
 * join: how a clip overlaps with the one in front of it, see boxesOf() in cut-join.js.
 */
function piecesOf({ project: edit, files }, frame, mainBoxes, isMainHidden) {
    const total = project.totalFrames(edit);
    const main = edit.layers.findIndex(layer => layer.main);
    const shown = frame.shown || frame;
    const covers = (box) => box.x <= 0 && box.y <= 0 && box.x + box.width >= frame.width && box.y + box.height >= frame.height;
    const pieces = [];
    let layer = null;
    for (const clip of project.shownLayers(edit)) {
        const order = edit.layers.indexOf(clip.layer);
        const isBehind = order > main && !isMainHidden;
        const end = Math.min(total, clip.start + clip.length);
        if (isBehind && mainBoxes.filter(({ start, length }) => start < end && start + length > clip.start).every(({ box }) => covers(box))) continue; // nobody can see it
        const media = clip.media;
        const box = project.placeLayer(shown, media, clip.item);
        const part = { start: clip.start, end, in: clip.frameOf(clip.start), out: clip.frameOf(end - 1) + 1, frameOf: clip.frameOf };
        const view = project.lookOf(edit, clip.item);
        const key = JSON.stringify([media.id, box, view]);
        const last = pieces.at(-1);
        if (last && layer === clip.layer && last.key === key && part.in >= last.parts.at(-1).out) last.parts.push(part);
        else pieces.push({ key, box, view, order, isBehind, parts: [part], ...files.get(media.id) });
        layer = clip.layer;
    }
    return pieces.map(piece => ({ ...piece, start: piece.parts[0].start, end: piece.parts.at(-1).end, frames: piece.map.source.isImage ? 1 : piece.parts.reduce((sum, part) => sum + part.out - part.in, 0) }))
        .sort((a, b) => b.order - a.order || a.start - b.start); // the one in front is drawn last
}

/** Texts, shapes and blur boxes as pieces without a program: [{ id, picture or blur, order, isBehind, start, end }]. pictures: Map of clip id → picture. */
function textsOf({ project: edit, texts: pictures }, frame, isMainHidden) {
    const total = project.totalFrames(edit);
    const main = edit.layers.findIndex(layer => layer.main);
    const place = ({ layer, start, length }) => {
        const order = edit.layers.indexOf(layer);
        return { order, isBehind: order > main && !isMainHidden, start, end: Math.min(total, start + length) };
    };
    const drawn = project.shownDrawn(edit).map((one) => {
        const { id } = one.item;
        if (!pictures?.has(id)) throw new Error('A text or a shape was not drawn for this export. Please start the export again.');
        return { id, picture: pictures.get(id), ...place(one) };
    });
    const blurs = project.shownBlurs(edit).map(one => ({ id: one.item.id, blur: project.placeBlur(frame, one.item), ...place(one) }));
    return [...drawn, ...blurs].filter(({ picture, blur }) => picture || blur); // the others lie outside of the frame
}

/** Which pieces are saved to the disk first, so never too many are read at once. The smallest ones go there. */
function chooseSaved(pieces) {
    const live = [];
    const saved = [];
    for (const piece of pieces.filter(({ map }) => !map?.source.isImage).sort( // a picture is read once, at its start
        (a, b) => b.bytes * b.frames - a.bytes * a.frames)) {
        const [from, to] = [piece.start - OPEN_BEFORE, piece.end];
        const others = live.filter(other => other.start - OPEN_BEFORE < to && other.end > from);
        const most = Math.max(0, ...[from, ...others.map(({ start }) => Math.max(from, start - OPEN_BEFORE))].map(at => others.filter(other => other.start - OPEN_BEFORE <= at && other.end > at).length));
        (most < limits.live ? live : saved).push(piece);
    }
    return saved;
}

/**
 * Draws all layers into the pictures of the main video.
 * layered: { project, files, texts: see textsOf() }. frame: see shapeOf(). mainBoxes: see piecesOf().
 * options: { ffmpegPath, dir, watch, filters: { perClip, after }: the clean up, which is the same for all clips,
 *            enlarge: makes the pictures of a clip that is too small for its place, see aiLayer() in ai-upscaler.js }
 */
function createLayers(job, layered, frame, mainBoxes, { ffmpegPath, dir, watch = control.noWatch, filters: { perClip = [], after = [] } = {}, enlarge = null }) {
    const isMainHidden = project.mainLayer(layered.project).hidden;
    const pieces = piecesOf(layered, frame, mainBoxes, isMainHidden);
    const texts = createTexts(frame);
    const all = [...pieces, ...textsOf(layered, frame, isMainHidden)].sort((a, b) => b.order - a.order || a.start - b.start); // what is in front is drawn last
    const sorted = [...pieces].sort((a, b) => a.start - b.start);
    const frameBytes = frame.width * frame.height * 3 / 2;
    const open = new Set();
    const boxes = [...mainBoxes].sort((a, b) => a.start - b.start);
    let place = 0;
    let opened = 0;
    let loading = []; // images whose programs may still run
    let ready = null;

    for (const [i, piece] of pieces.entries()) {
        const own = seenSize(piece.map.source, piece.view);
        piece.isSmall = Boolean(enlarge) && (own.displayWidth < piece.box.width || own.displayHeight < piece.box.height);
        piece.shape = shapeOf(frame, piece.box, piece.isSmall ? 'bt709' : piece.map.source.matrix, piece.isSmall ? enlarge.extra : []);
        piece.bytes = piece.shape.width * piece.shape.height * 3 / 2;
        piece.dir = path.join(dir, `layer${i}`);
        piece.at = -1; // number of the picture it has now
        piece.isImage = Boolean(piece.map.source.isImage);
    }

    /** Start the program that sends the pictures of a piece. */
    function startReader(piece, output) {
        const { file, map, parts, shape, view, studies } = piece;
        const { inputs, outputs, graph } = pictureInput(file, map, parts.map(({ in: from, out }) => ({ in: from, out })), {
            filters: { perClip, lead: (clips, own) => steadyFilters(view, studies, clips, own), after: [...after, ...viewFilters(view), ...colourFilters(view, piece.dir, { matrix: map.source.matrix }), ...shape.filters] }, every: REPORT_EVERY, alone: true, dir: piece.dir,
        });
        const reader = run(job, ffmpegPath, ['-hide_banner', '-nostats', '-v', 'level+info', '-nostdin', '-y', ...inputs, ...outputs, ...graph,
            '-map', '[v]', '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-f', 'rawvideo', output], { stdio: ['ignore', 'pipe', 'pipe'] });
        let signs = 0;
        reader.proc.stderr.on('data', () => watch.progress(`layer ${piece.dir}`, ++signs));
        return reader;
    }

    /** Start the program that sends a picture once, or only how solid it is. The effects come before it is resized, like in the player. */
    function startImage(piece, isAlpha = false) {
        const { file, map: { source }, view } = piece;
        const { filters } = isAlpha && piece.isSmall ? shapeOf(frame, piece.box, 'bt709') : piece.shape;
        const lines = !source.hasAlpha ? [`[0:v:0]${['format=gbrp', ...after, ...viewFilters(view), ...colourFilters(view, piece.dir), ...filters].join(',')}[v]`]
            : isAlpha ? [`[0:v:0]${['format=gbrap', ...viewFilters(view), 'alphaextract', 'format=gbrp', ...filters].join(',')}[v]`]
                : [`[0:v:0]${['format=gbrap', ...viewFilters(view)].join(',')},split[c][a]`, `[c]${['format=gbrp', ...after, ...colourFilters(view, piece.dir), 'format=gbrp'].join(',')}[seen]`, '[a]alphaextract,format=gbrp[solid]', `[seen][solid]${[images.ON_BLACK, ...filters].join(',')}[v]`];
        fs.mkdirSync(piece.dir, { recursive: true });
        const graph = path.join(piece.dir, isAlpha ? 'solid.txt' : 'picture.txt');
        fs.writeFileSync(graph, lines.join(';\n'));
        return run(job, ffmpegPath, ['-hide_banner', '-nostats', '-v', 'level+error', '-nostdin', ...images.inputArgs(file.inputPath), '-/filter_complex', graph, '-map', '[v]', '-frames:v', '1', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1'],
            { stdio: ['ignore', 'pipe', 'pipe'] });
    }

    const failed = (reader, code) => new Error(`Reading a layer failed: ${reader.startError?.message || lastError(reader.output) || `exit code ${code}`}`);

    /** Save the pictures of what cannot be read during the export. */
    async function prepare() {
        const saved = chooseSaved(pieces);
        const bytes = saved.reduce((sum, piece) => sum + piece.bytes * piece.frames, 0);
        if (saved.length && freeSpace(dir) < bytes + limits.reserveBytes) {
            throw new Error(`Too many layers are seen at the same time for the free space on this disk. It needs ${gigabytes(bytes + limits.reserveBytes)} in ${dir} until the export is done. Free some space, or hide some layers.`);
        }
        const left = [...saved];
        const work = async () => {
            for (let piece; (piece = left.shift());) {
                control.throwIfCancelled(job);
                fs.mkdirSync(piece.dir, { recursive: true });
                piece.saved = path.join(piece.dir, 'pictures.yuv');
                const isSmall = piece.isSmall;
                const reader = isSmall ? enlarge.start(piece, piece.saved) : startReader(piece, piece.saved);
                reader.proc.stdout?.resume();
                const code = await reader.done;
                control.throwIfCancelled(job);
                if (code !== 0) throw failed(reader, code);
            }
        };
        await Promise.all([work(), work(), work()]);
    }

    function openPiece(piece) {
        open.add(piece);
        if (piece.saved) piece.disk = fs.promises.open(piece.saved, 'r');
        else piece.reader = piece.isSmall ? enlarge.start(piece, 'pipe:1') : piece.isImage ? startImage(piece) : startReader(piece, 'pipe:1');
        if (piece.reader) piece.take = takeFrom(piece.reader.proc.stdout); // its exit code says why it failed
        if (piece.isImage && piece.map.source.hasAlpha) {
            piece.solid = startImage(piece, true);
            piece.takeSolid = takeFrom(piece.solid.proc.stdout);
        }
    }

    async function closePiece(piece) {
        open.delete(piece);
        if (piece.disk) {
            const disk = piece.disk;
            piece.disk = null;
            await (await disk).close(); // the file stays, because another encoder may need it again
        }
        piece.reader?.proc.stdout.removeAllListeners('readable').resume(); // it only ends when nothing is left in its pipe
        piece.solid?.proc.stdout.removeAllListeners('readable').resume();
        for (const reader of [piece.reader, piece.solid]) if (reader) await stop(reader);
        piece.picture = piece.reader = piece.solid = piece.seen = null;
    }

    /** The picture of a piece at a place of the result, or null where it has none. */
    async function pictureAt(piece) {
        let before = 0; // pictures of the parts in front
        const part = piece.parts.find((one) => {
            if (place < one.end) return true;
            before += one.out - one.in;
            return false;
        });
        if (place < part.start) return null;
        if (piece.isImage) {
            await loadImage(piece);
            return piece.picture;
        }
        const wanted = before + part.frameOf(place) - part.in;
        if (piece.disk) {
            if (piece.at === wanted) return piece.picture;
            const disk = await piece.disk;
            piece.picture ||= Buffer.alloc(piece.bytes);
            for (let done = 0; done < piece.bytes;) {
                const { bytesRead } = await disk.read(piece.picture, done, piece.bytes - done, wanted * piece.bytes + done);
                if (!bytesRead) throw new Error('The saved pictures of a layer are not complete.');
                done += bytesRead;
            }
            piece.at = wanted;
            return piece.picture;
        }
        for (; piece.at < wanted; piece.at++) {
            const data = await piece.take(piece.bytes);
            if (data?.length === piece.bytes) {
                piece.picture = data;
                continue;
            }
            const code = await piece.reader.done;
            control.throwIfCancelled(job);
            throw code ? failed(piece.reader, code) : new Error(`Reading a layer failed: ${piece.at + 1} of ${piece.frames} frames were found.`);
        }
        return piece.picture;
    }

    /** Wait for the only picture of an image. */
    async function loadImage(piece) {
        if (piece.at === 0 || !open.has(piece)) return;
        const take = async (from, reader) => {
            const data = await from(piece.bytes);
            if (data?.length === piece.bytes) return data;
            const code = await reader.done;
            control.throwIfCancelled(job);
            throw failed(reader, code);
        };
        piece.picture = await take(piece.take, piece.reader);
        if (piece.solid) {
            piece.seen = seeThrough(piece.picture, await take(piece.takeSolid, piece.solid), piece.shape);
            piece.picture = piece.seen.picture;
        }
        piece.at = 0;
    }

    /** Draw everything that is seen at the next place into the picture. */
    async function drawNext(target) {
        for (; opened < sorted.length && sorted[opened].start <= place + OPEN_BEFORE; opened++) {
            openPiece(sorted[opened]);
            if (sorted[opened].isImage && loading.push(sorted[opened]) > limits.images) await loadImage(loading.shift()); // large photos need a lot of memory
        }
        let own = null; // the main video, while something is drawn behind it
        let waiting = []; // texts with nothing between them are drawn together
        const drawTexts = () => {
            if (waiting.length) texts.draw(target, waiting);
            waiting = [];
        };
        const giveBack = () => {
            drawTexts();
            while (boxes.length > 1 && place >= boxes[0].start + boxes[0].length) boxes.shift();
            const [box, next] = boxes;
            if (next?.join && place >= next.start) copyMixed(own, target, frame, [box.box, next.box], project.blendAt(next.join, place - next.start, frame.width));
            else copyBox(own, target, frame, box.box);
            own = null;
        };
        for (const piece of all) {
            const isText = !piece.parts;
            if (place < piece.start || place >= piece.end || (!isText && !open.has(piece))) continue;
            const picture = isText ? piece.picture : await pictureAt(piece);
            if ((picture || piece.blur) && piece.isBehind) own ||= Buffer.from(target);
            else if (own && !piece.isBehind) giveBack();
            if (piece.blur) {
                drawTexts();
                blurInto(target, frame, piece.blur);
            } else if (isText) waiting.push(piece);
            else if (picture) {
                drawTexts();
                draw(target, frame, picture, piece.seen ? { ...piece.shape, ...piece.seen } : piece.shape);
            }
        }
        if (own) giveBack();
        drawTexts();
        texts.next();
        place++;
        for (const piece of all) if (!piece.parts && place === piece.end) texts.forget(piece);
        for (const piece of [...open]) if (place >= piece.end) await closePiece(piece);
    }

    /**
     * Pictures in a pipe cost time for every frame, also for those with nothing on them. If there are only texts,
     * shapes and blur boxes in front of the main video, the encoder puts them on it, and all other frames go through as they are.
     * Returns null if that is not possible, or { inputs, filter(first): for a chain of filters, first: number of the first input }.
     */
    function titles(fps) {
        const own = all.filter(piece => !piece.parts);
        const bytes = own.reduce((sum, { picture, blur }) => sum + (picture ? picture.width * picture.height * 5 / 2 : blur.covers ? blur.width * blur.height : 0), 0);
        if (pieces.length || isMainHidden || frame.range !== 'tv' || own.length > limits.titles || bytes > MAX_TITLE_BYTES || own.some(({ isBehind }) => isBehind)) return null;
        fs.mkdirSync(dir, { recursive: true });
        let count = 0; // of inputs
        const placed = own.map(({ picture, blur, start, end }, i) => {
            const enable = `between(n,${start},${end - 1})`;
            const { data, ...box } = picture ? planesOf(picture, frame) : { ...blur, data: blur.covers && maskOf(blur) };
            if (!data) return { blur, enable };
            const file = path.join(dir, `text${i}.yuv`);
            fs.writeFileSync(file, data);
            return { ...box, blur, file, format: picture ? 'yuva420p' : 'gray', input: count++, enable };
        });
        return {
            inputs: placed.filter(({ file }) => file).flatMap(({ file, format, width, height }) => ['-f', 'rawvideo', '-pixel_format', format, '-video_size', `${width}x${height}`, '-framerate', fps, '-i', file]),
            filter: first => ['format=yuv420p', ...placed.map(({ blur, left, top, input, enable }, i) => (blur
                ? `null[under${i}];${blurFilters(blur, { from: `under${i}`, name: `soft${i}`, enable, mask: blur.covers ? first + input : null })}`
                : `null[under${i}];[under${i}][${first + input}:v:0]overlay=${left}:${top}:eval=init:format=yuv420:enable='${enable}'`))].join(','),
        };
    }

    return {
        titles,
        count: pieces.length,
        enlarged: pieces.reduce((sum, piece) => sum + (piece.isSmall ? piece.frames : 0), 0), // frames that need AI
        prepare: () => (ready ||= prepare()),
        /** Take the pictures of the main video from a stream, and send them with all layers to the encoder. mixer: see join-mixer.js. Resolves to their number. */
        pump: (stream, writer, mixer = null) => pump(job, stream, writer, frameBytes, { mixer, draw: drawNext }),
        /** The main video is hidden: draw on black. */
        async pumpBlack(writer, total) {
            for (let count = 0; count < total; count++) {
                control.throwIfCancelled(job);
                const picture = Buffer.alloc(frameBytes, 128);
                picture.fill(frame.range === 'pc' ? 0 : 16, 0, frame.width * frame.height);
                await drawNext(picture);
                if (!await send(writer, picture)) return;
            }
        },
        async close() { await Promise.all([...open].map(closePiece)); },
        /** Begin again, for another encoder. */
        async restart() {
            await this.close();
            for (const piece of pieces) piece.at = -1;
            place = opened = 0;
            loading = [];
            boxes.splice(0, boxes.length, ...[...mainBoxes].sort((a, b) => a.start - b.start));
        },
    };
}

module.exports = { createLayers, shapeOf, draw, piecesOf, chooseSaved, limits };
