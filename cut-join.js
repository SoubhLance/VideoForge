/**
 * cut-join.js - Exports a timeline with clips from different files, or one file in another ratio.
 *
 * One FFmpeg after the other reads its clips and gives them the same size, shape, frame rate and
 * colours. They write straight into the input of one encoder: Node only passes the open pipe on, so
 * no picture goes through it. With 50 clips there are still only two programs at a time.
 * Only what happens between the clips is made in Node, see join-mixer.js. The readers do not know about it: they
 * send every kept picture once, and the ones that overlap are put together after that.
 *
 * Which picture is shown at which place is decided in public/project.js, see placeClips(). The
 * player asks the same function, so preview and export always agree.
 */
const fs = require('fs');
const path = require('path');
const project = require('./public/project');
const control = require('./job-control');
const { discardPart } = require('./storage');
const { run, stop, lastError, outputSize, placeFilter, barFilters } = require('./ai-upscaler');
const { sampleAt, secondsAt, parseRate } = require('./frame-map');
const { saveSound, soundInput } = require('./cut-sound');
const { encoderOptions } = require('./encoders');
const { viewFilters } = require('./crop');
const { steadyFilters, colourFilters } = require('./effect-export');
const { mixesOf, createMixer } = require('./join-mixer');
const { repeatFilters } = require('./image-copy');
const { REPORT_EVERY, lengthOf, anyOf, readings, pictureInput, firstFrame, readKept, expectedFrames, keptDamage, layerReaders } = require('./cut-export');

/*
 * join: { parts: see placedParts() in project.js, files: Map of media id → { file: { inputPath, inputExt }, map, studies: see project.js },
 *         size: { width, height } of the result, picture: 'fit', 'fill' or 'stretch', fps, sound: { sampleRate, layout, channels } or null }
 */
const totalOf = ({ parts }) => { const last = parts.at(-1); return last ? last.start + last.length : 0; };
/** How many pictures the readers send. More than the result has if clips overlap. */
const sentOf = ({ parts }) => parts.reduce((sum, { length }) => sum + length, 0);

/** Parts of one file that follow each other, go forward in it and look the same share one reading. Their times run on without a gap. at: counted in the pictures that are sent. */
function piecesOf(parts) {
    const pieces = [];
    let at = 0;
    for (const part of parts) {
        const { mediaId, in: from, out, length, shift, step } = part;
        const last = pieces.at(-1);
        if (last && last.mediaId === mediaId && from >= last.clips.at(-1).out && project.sameView(last.view, part)) {
            last.clips.push({ in: from, out });
            last.length += length;
        } else pieces.push({ mediaId, clips: [{ in: from, out }], at, length, shift, step, view: project.viewOf(part) });
        at += length;
    }
    return pieces;
}

/** Frame n of a piece is first shown at this place, counted from the start of the piece. */
const placeIn = ({ shift, step }, n) => Math.ceil((shift + n * step[0]) / step[1]);

/** Width and height of a file as people see it, cropped and turned: { displayWidth, displayHeight }. */
function seenSize(source, view) {
    const { width, height } = outputSize(source, 1, 'source').picture;
    return project.seen({ width: source.width, height: source.height, displayWidth: width, displayHeight: height }, view);
}

/** Where the picture of a clip is inside the result, see place() in project.js. */
const placeOf = ({ size, picture }, source, view) => project.place(size, seenSize(source, view), picture);

/** Colours of the result: players expect BT.709 for HD and BT.601 for less. */
function coloursOf({ size: { height }, fps }) {
    if (height >= 720) return { matrix: 'bt709', space: 'bt709', primaries: 'bt709', transfer: 'bt709' };
    const { num, den } = parseRate(fps);
    const isPal = [288, 576].includes(height) || (![240, 480].includes(height) && [25, 50].includes(num / den));
    const type = isPal ? 'bt470bg' : 'smpte170m';
    return { matrix: 'bt601', space: type, primaries: type, transfer: 'smpte170m' };
}

/** Filters that give the pictures of a piece the rate, size and colours of the result. */
function evenPictures(join, piece, source, after, dir) {
    const at = placeOf(join, source, piece.view);
    const { num, den } = parseRate(join.fps);
    const [from, to] = piece.step;
    // The fps filter repeats a picture until the next one, and of two at one place it takes the later one
    const rate = from === to ? [] : [
        `settb=${den}/${num}`, `setpts='ceil((${piece.shift}+N*${from})/${to})'`, `fps=${join.fps}:start_time=0`,
        `tpad=stop_mode=clone:stop=${Math.ceil(from / to) + 2}`,
    ];
    const colours = colourFilters(piece.view, dir, { matrix: source.matrix }); // from here on it is RGB, if there are any
    const size = [
        ...viewFilters(piece.view), ...colours,
        `scale=${at.width}:${at.height}:flags=bicubic+accurate_rnd${colours.length ? '' : `:in_color_matrix=${source.matrix}`}:out_color_matrix=${coloursOf(join).matrix}:out_range=tv`,
        'format=yuv420p', 'setsar=1', placeFilter(at), ...after,
    ];
    if (source.isImage) return [...size, ...repeatFilters(piece.length)];
    // The resize is the slow part, so it never works on repeated pictures
    return [...(from > to ? [...size, ...rate] : [...rate, ...size]), `trim=end_frame=${piece.length}`];
}

/** The sound of all parts in one file of plain samples. Where a clip has none, it is silent. */
async function joinSound(job, { parts, files, fps, sound }, { ffmpegPath, dir, watch }) {
    if (!sound) return null;
    fs.mkdirSync(dir, { recursive: true });
    const result = { ...parseRate(fps), ...sound };
    const all = [];
    for (const [mediaId, { file, map }] of files) {
        if (!map.source.hasAudio) continue;
        const source = { ...map.source, ...sound }; // everything becomes the same format
        const ranges = parts.filter(part => part.mediaId === mediaId).map((part) => {
            const at = sampleAt(result, part.start);
            const wanted = Math.round((secondsAt(source, part.in) + part.early) * sound.sampleRate); // a join lies between two frames of the source
            const first = Math.max(wanted, sampleAt(source, part.in));
            const end = Math.min(wanted + sampleAt(result, part.start + part.length) - at, sampleAt(source, part.out)); // never what was cut away
            return { in: part.in, out: part.out, first, length: end - first, at: at + first - wanted };
        }).filter(({ length }) => length > 0).sort((a, b) => a.in - b.in);
        for (const { clips, from, ...reading } of readings(file, { ...map, source }, ranges)) {
            all.push({ ...reading, source, ranges: clips.map(({ first, length, at }) => ({ first: first - sampleAt(source, from), length, at })) });
        }
    }
    return saveSound(job, ffmpegPath, sound, all, path.join(dir, 'sound.pcm'), watch, sampleAt(result, totalOf({ parts })));
}

/** Let one reading after the other write into the encoder. Stops when the encoder ends. */
async function readInto(writer, job, join, pieces, layers, mixer, { ffmpegPath, dir, filters: { perClip = [], after = [] } = {} }, onRead) {
    let ended = false;
    writer.done.then(() => { ended = true; });
    writer.proc.stdin.on('error', () => {}); // its exit code says why
    for (const [i, piece] of pieces.entries()) {
        control.throwIfCancelled(job);
        const { file, map, studies } = join.files.get(piece.mediaId);
        const folder = path.join(dir, `piece${i}`);
        const { inputs, outputs, graph } = pictureInput(file, map, piece.clips, {
            filters: { perClip, lead: (clips, own) => steadyFilters(piece.view, studies, clips, own), after: evenPictures(join, piece, map.source, after, folder) }, every: REPORT_EVERY, alone: true, dir: folder,
        });
        const reader = run(job, ffmpegPath, ['-hide_banner', '-nostats', '-v', 'level+info', '-nostdin', '-progress', 'pipe:2', ...inputs, ...outputs, ...graph,
            '-map', '[v]', '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1'], { stdio: ['ignore', layers || mixer ? 'pipe' : writer.proc.stdin, 'pipe'] });
        let sent = 0;
        reader.proc.stderr.on('data', (data) => {
            for (const [, n] of String(data).matchAll(/^frame=\s*(\d+)/gm)) sent = Number(n);
            onRead(data);
        });
        const drawn = layers ? layers.pump(reader.proc.stdout, writer, mixer) : mixer ? mixer.pump(job, reader.proc.stdout, writer) : Promise.resolve();
        drawn.catch(() => stop(reader));
        const code = await Promise.race([reader.done, writer.done.then(() => 'ended')]);
        if (!ended) await drawn;
        if (ended) return stop(reader);
        control.throwIfCancelled(job);
        if (code !== 0) throw new Error(`Reading the video failed: ${reader.startError?.message || lastError(reader.output) || `exit code ${code}`}`);
        if (sent !== piece.length) throw new Error(`Reading the video failed: ${sent} of ${piece.length} frames were found.`);
    }
    writer.proc.stdin.end();
}

/** Where the main video is seen in the result, for layer-export.js. join: only of a part that overlaps with the one in front of it. */
const boxesOf = (join) => join.parts.map(({ mediaId, start, length, join: own, ...part }) => ({
    start, length, box: placeOf(join, join.files.get(mediaId).map.source, project.viewOf(part)), ...(own?.overlap && { join: own }),
}));

/** An export without AI. The options are those of exportCut(). filters.last: for the finished picture. join.isHidden: only the layers are seen. */
async function exportJoin(job, join, options) {
    const { ffmpegPath, format, settings, encoders, partPath, dir, filters: { last = [] } = {}, watch = control.noWatch } = options;
    const hasPicture = format === 'gif' || Boolean(settings.vcodec);
    const { mixed } = options;
    const sound = format === 'gif' ? null : await (mixed ? mixed.make() : joinSound(job, join, options));
    if (!hasPicture && !sound) throw new Error('These files have no sound to export.');
    const { width, height } = join.size;
    const pieces = join.isHidden ? [] : piecesOf(join.parts);
    const total = totalOf(join);
    const layers = hasPicture && options.layersFor ? options.layersFor({ width, height, matrix: coloursOf(join).matrix, range: 'tv' }, boxesOf(join)) : null;
    const titles = layers?.titles(join.fps); // the encoder can do these itself
    await layers?.prepare();
    const mixes = hasPicture && !join.isHidden ? mixesOf(join.parts) : [];
    const mixerOf = () => (mixes.length ? createMixer(join.size, mixes, dir) : null);
    mixerOf()?.check();
    const work = pieces.reduce((sum, { mediaId, clips }) => (join.files.get(mediaId).map.source.isImage ? sum : sum + clips.at(-1).out - firstFrame(join.files.get(mediaId).map, clips[0])), 0); // frames to read
    const rate = parseRate(join.fps);
    const expected = hasPicture ? expectedFrames(format, rate, total) : null;
    const { space, primaries, transfer } = coloursOf(join);

    for (const [i, encoder] of encoders.entries()) {
        control.throwIfCancelled(job);
        options.onEncoder?.(encoder);
        const picture = hasPicture ? [
            '-f', 'rawvideo', '-pixel_format', 'yuv420p', '-video_size', `${width}x${height}`, '-framerate', join.fps, '-i', 'pipe:0'] : [];
        const params = [`setparams=range=tv:field_mode=prog:color_primaries=${primaries}:color_trc=${transfer}:colorspace=${space}`, 'setsar=1'];
        const output = !hasPicture ? [] : titles ? ['-filter_complex', `[0:v:0]${[...params, titles.filter(sound ? 2 : 1), ...last].join(',')}[v]`, '-map', '[v]']
            : ['-map', '0:v:0', '-vf', [...params, ...last].join(',')];
        if (format === 'gif') output.push('-loop', '0');
        else if (hasPicture) output.push('-c:v', encoder, ...encoderOptions(encoder, format, settings));
        if (sound) output.push('-map', `${hasPicture ? 1 : 0}:a:0`, '-c:a', settings.acodec, ...(hasPicture && format !== '3gp' ? ['-b:a', settings.audioBitrate] : []));
        const writer = run(job, ffmpegPath, ['-y', '-hide_banner', '-nostats', ...(hasPicture ? [] : ['-nostdin']), '-v', 'level+info', '-progress', 'pipe:1',
            ...picture, ...(sound ? soundInput(mixed?.format || join.sound, sound) : []), ...(titles?.inputs || []), ...output, ...settings.extraArgs, partPath], { stdio: [hasPicture ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        let written = 0;
        let read = 0;
        let seconds = 0;
        let lastFrame = { written: 0, at: Date.now(), shown: 0 };
        const report = () => {
            const now = Date.now();
            if (written !== lastFrame.written) lastFrame = { ...lastFrame, written, at: now };
            if (now - lastFrame.shown < 250) return;
            lastFrame.shown = now;
            const share = hasPicture ? (Math.min(read, work) + Math.min(written, total)) / (work + total) : seconds / secondsAt(rate, total);
            options.onProgress?.({ seconds, share, skipping: hasPicture && read < work && written < total && now - lastFrame.at > 1000 });
        };
        writer.proc.stdout.on('data', (data) => {
            for (const [, name, value] of String(data).matchAll(/^(frame|out_time_us|total_size)=\s*(\d+)/gm)) {
                watch.progress(name, value);
                if (name === 'frame') written = Number(value);
                if (name === 'out_time_us') seconds = Number(value) / 1e6;
            }
            report();
        });
        if (hasPicture) {
            const mixer = mixerOf();
            try {
                if (join.isHidden) {
                    writer.proc.stdin.on('error', () => {}); // its exit code says why
                    await layers.pumpBlack(writer, total);
                    writer.proc.stdin.end();
                } else await readInto(writer, job, join, pieces, titles ? null : layers, mixer, options, (data) => {
                    read += (String(data).split('pts_time:').length - 1) * REPORT_EVERY;
                    watch.progress('read', {});
                    report();
                });
            } catch (err) {
                await stop(writer);
                throw err;
            } finally {
                await mixer?.close();
                await layers?.restart();
            }
        }
        const code = await writer.done;
        control.throwIfCancelled(job);
        if (code === 0) {
            if (expected !== null && written !== expected) throw new Error(`The export is missing frames: ${written} of ${expected} were saved.`);
            return;
        }
        const problem = writer.startError?.message || lastError(writer.output) || `exit code ${code}`;
        if (i === encoders.length - 1) throw Object.assign(new Error(`ffmpeg stopped: ${problem}`), { output: problem });
        console.warn(`[Convert] ${encoder} failed, trying ${encoders[i + 1]}: ${problem}`);
        discardPart(partPath);
    }
}

/**
 * What processVideoWithAI needs to know about a join. Every reading has a segment, which says how its
 * pictures get into the result: { source, view: crop and turn, fit: see placeOf(), plain: large enough without AI }.
 */
async function aiJoin(job, join, options) {
    const { parts, files, size, fps } = join;
    const { mixed } = options;
    const sound = await (mixed ? mixed.make() : joinSound(job, join, options));
    const pieces = piecesOf(parts).map((piece) => {
        const { map: { source } } = files.get(piece.mediaId);
        const fit = placeOf(join, source, piece.view);
        const own = seenSize(source, piece.view);
        return { ...piece, segment: { source, view: piece.view, fit, plain: files.size > 1 && own.displayWidth >= fit.width && own.displayHeight >= fit.height } };
    });
    const readOf = ({ segment, clips }) => (segment.source.isImage ? 1 : lengthOf(clips)); // pictures that are read
    const bars = new Map(); // the light grain must not lie on the black bars
    for (const { at, length, segment: { fit } } of pieces) {
        const key = [fit.width, fit.height, fit.x, fit.y].join();
        if (fit.width < size.width || fit.height < size.height) bars.set(key, { fit, when: [...(bars.get(key)?.when || []), `between(n,${at},${at + length - 1})`] });
    }
    const mixes = mixesOf(parts);
    async function* readers(onStart) {
        for (const [i, piece] of pieces.entries()) {
            const { file, map, studies } = files.get(piece.mediaId);
            const last = readOf(piece) - 1;
            let n = 0;
            const repeat = piece.segment.source.isImage ? () => piece.length : () => {
                const place = placeIn(piece, n);
                return (n++ === last ? piece.length : placeIn(piece, n)) - place; // 0: left out, before the AI works on it
            };
            for await (const reading of readKept(job, map, piece.clips, { ...options, file, view: piece.view, studies, dir: path.join(options.dir, `piece${i}`) }, onStart)) yield { ...reading, segment: piece.segment, repeat };
        }
    }
    return {
        source: { fps, ...size }, size, dir: options.dir, total: sentOf(join), overlap: sentOf(join) - totalOf(join), read: pieces.reduce((sum, piece) => sum + readOf(piece), 0),
        sound: sound && soundInput(mixed?.format || join.sound, sound), readers, boxes: boxesOf(join), layersFor: options.layersFor, layerReaders: layerReaders(job, options),
        mixer: mixes.length ? createMixer(size, mixes, options.dir) : null,
        damaged: parts.flatMap((part) => {
            const at = secondsAt(parseRate(fps), part.start);
            return keptDamage(files.get(part.mediaId).map, [part]).map(({ from, to }) => ({ from: at + from, to: at + to }));
        }),
        bars: [...bars.values()].flatMap(({ fit, when }) => barFilters(fit, `:enable='${anyOf(when)}'`)),
    };
}

module.exports = { piecesOf, placeOf, seenSize, coloursOf, exportJoin, aiJoin };
