/**
 * cut-join.js - Exports a timeline with clips from different files.
 *
 * One FFmpeg after the other reads its clips and gives them the same size, shape, frame rate and
 * colours. They write straight into the input of one encoder: Node only passes the open pipe on, so
 * no picture goes through it. With 50 clips there are still only two programs at a time.
 *
 * Which picture is shown at which place is decided in public/project.js, see placeClips(). The
 * player asks the same function, so preview and export always agree.
 */
const fs = require('fs');
const path = require('path');
const project = require('./public/project');
const control = require('./job-control');
const { discardPart } = require('./storage');
const { run, stop, lastError, outputSize } = require('./ai-upscaler');
const { sampleAt, secondsAt, parseRate } = require('./frame-map');
const { saveSound, soundInput } = require('./cut-sound');
const { encoderOptions } = require('./encoders');
const { REPORT_EVERY, lengthOf, anyOf, readings, pictureInput, firstFrame, readKept, expectedFrames, keptDamage } = require('./cut-export');

/*
 * join: { parts: see placedParts() in project.js, files: Map of media id → { file: { inputPath, inputExt }, map },
 *         size: { width, height } of the result, fps, sound: { sampleRate, layout, channels } or null }
 */
const totalOf = ({ parts }) => parts.reduce((sum, { length }) => sum + length, 0);

/** Parts of one file that follow each other and go forward in it share one reading. Their times run on without a gap. */
function piecesOf(parts) {
    const pieces = [];
    for (const { mediaId, in: from, out, start, length, shift, step } of parts) {
        const last = pieces.at(-1);
        if (last && last.mediaId === mediaId && from >= last.clips.at(-1).out) {
            last.clips.push({ in: from, out });
            last.length += length;
        } else pieces.push({ mediaId, clips: [{ in: from, out }], start, length, shift, step });
    }
    return pieces;
}

/** Frame n of a piece is first shown at this place, counted from the start of the piece. */
const placeIn = ({ shift, step }, n) => Math.ceil((shift + n * step[0]) / step[1]);

/** The picture of a file inside the result, with the shape that people see: { width, height, x, y } */
function fitInto(size, source) {
    const { width, height } = outputSize(source, 1, 'source').picture; // as people see it
    return project.fitInto(size, { displayWidth: width, displayHeight: height });
}

/** Colours of the result: players expect BT.709 for HD and BT.601 for less. */
function coloursOf({ size: { height }, fps }) {
    if (height >= 720) return { matrix: 'bt709', space: 'bt709', primaries: 'bt709', transfer: 'bt709' };
    const { num, den } = parseRate(fps);
    const isPal = [288, 576].includes(height) || (![240, 480].includes(height) && [25, 50].includes(num / den));
    const type = isPal ? 'bt470bg' : 'smpte170m';
    return { matrix: 'bt601', space: type, primaries: type, transfer: 'smpte170m' };
}

/** Filters that give the pictures of a piece the rate, size and colours of the result. */
function evenPictures(join, piece, source, after) {
    const { width, height, x, y } = fitInto(join.size, source);
    const { num, den } = parseRate(join.fps);
    const [from, to] = piece.step;
    // The fps filter repeats a picture until the next one, and of two at one place it takes the later one
    const rate = from === to ? [] : [
        `settb=${den}/${num}`, `setpts='ceil((${piece.shift}+N*${from})/${to})'`, `fps=${join.fps}:start_time=0`,
        `tpad=stop_mode=clone:stop=${Math.ceil(from / to) + 2}`,
    ];
    const size = [
        `scale=${width}:${height}:flags=bicubic+accurate_rnd:in_color_matrix=${source.matrix}:out_color_matrix=${coloursOf(join).matrix}:out_range=tv`,
        'format=yuv420p', 'setsar=1', `pad=${join.size.width}:${join.size.height}:${x}:${y}`, ...after,
    ];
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
async function readInto(writer, job, join, pieces, { ffmpegPath, dir, filters: { perClip = [], after = [] } = {} }, onRead) {
    let ended = false;
    writer.done.then(() => { ended = true; });
    writer.proc.stdin.on('error', () => {}); // its exit code says why
    for (const [i, piece] of pieces.entries()) {
        control.throwIfCancelled(job);
        const { file, map } = join.files.get(piece.mediaId);
        const { inputs, outputs, graph } = pictureInput(file, map, piece.clips, {
            filters: { perClip, after: evenPictures(join, piece, map.source, after) }, every: REPORT_EVERY, alone: true, dir: path.join(dir, `piece${i}`),
        });
        const reader = run(job, ffmpegPath, ['-hide_banner', '-nostats', '-v', 'level+info', '-nostdin', '-progress', 'pipe:2', ...inputs, ...outputs, ...graph,
            '-map', '[v]', '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1'], { stdio: ['ignore', writer.proc.stdin, 'pipe'] });
        let sent = 0;
        reader.proc.stderr.on('data', (data) => {
            for (const [, n] of String(data).matchAll(/^frame=\s*(\d+)/gm)) sent = Number(n);
            onRead(data);
        });
        const code = await Promise.race([reader.done, writer.done.then(() => 'ended')]);
        if (ended) return stop(reader);
        control.throwIfCancelled(job);
        if (code !== 0) throw new Error(`Reading the video failed: ${reader.startError?.message || lastError(reader.output) || `exit code ${code}`}`);
        if (sent !== piece.length) throw new Error(`Reading the video failed: ${sent} of ${piece.length} frames were found.`);
    }
    writer.proc.stdin.end();
}

/** An export without AI. The options are those of exportCut(). filters.last: for the finished picture. */
async function exportJoin(job, join, options) {
    const { ffmpegPath, format, settings, encoders, partPath, dir, filters: { last = [] } = {}, watch = control.noWatch } = options;
    const hasPicture = format === 'gif' || Boolean(settings.vcodec);
    const sound = format === 'gif' ? null : await joinSound(job, join, options);
    if (!hasPicture && !sound) throw new Error('These files have no sound to export.');
    const { width, height } = join.size;
    const pieces = piecesOf(join.parts);
    const total = totalOf(join);
    const work = pieces.reduce((sum, { mediaId, clips }) => sum + clips.at(-1).out - firstFrame(join.files.get(mediaId).map, clips[0]), 0); // frames to read
    const rate = parseRate(join.fps);
    const expected = hasPicture ? expectedFrames(format, rate, total) : null;
    const { space, primaries, transfer } = coloursOf(join);

    for (const [i, encoder] of encoders.entries()) {
        control.throwIfCancelled(job);
        options.onEncoder?.(encoder);
        const picture = hasPicture ? [
            '-f', 'rawvideo', '-pixel_format', 'yuv420p', '-video_size', `${width}x${height}`, '-framerate', join.fps, '-i', 'pipe:0'] : [];
        const output = hasPicture ? ['-map', '0:v:0', '-vf', [`setparams=range=tv:field_mode=prog:color_primaries=${primaries}:color_trc=${transfer}:colorspace=${space}`, 'setsar=1', ...last].join(',')] : [];
        if (format === 'gif') output.push('-loop', '0');
        else if (hasPicture) output.push('-c:v', encoder, ...encoderOptions(encoder, format, settings));
        if (sound) output.push('-map', `${hasPicture ? 1 : 0}:a:0`, '-c:a', settings.acodec, ...(hasPicture && format !== '3gp' ? ['-b:a', settings.audioBitrate] : []));
        const writer = run(job, ffmpegPath, ['-y', '-hide_banner', '-nostats', ...(hasPicture ? [] : ['-nostdin']), '-v', 'level+info', '-progress', 'pipe:1',
            ...picture, ...(sound ? soundInput(join.sound, sound) : []), ...output, ...settings.extraArgs, partPath], { stdio: [hasPicture ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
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
            try {
                await readInto(writer, job, join, pieces, options, (data) => {
                    read += (String(data).split('pts_time:').length - 1) * REPORT_EVERY;
                    watch.progress('read', {});
                    report();
                });
            } catch (err) {
                await stop(writer);
                throw err;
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
 * pictures get into the result: { source, fit: see fitInto(), plain: large enough without AI }.
 */
async function aiJoin(job, join, options) {
    const { parts, files, size, fps } = join;
    const sound = await joinSound(job, join, options);
    const pieces = piecesOf(parts).map((piece) => {
        const { map: { source } } = files.get(piece.mediaId);
        const fit = fitInto(size, source);
        const own = outputSize(source, 1, 'source').picture;
        return { ...piece, segment: { source, fit, plain: own.width >= fit.width && own.height >= fit.height } };
    });
    const bars = new Map(); // the light grain must not lie on the black bars
    for (const { start, length, segment: { fit } } of pieces) {
        const key = [fit.width, fit.height, fit.x, fit.y].join();
        if (fit.width < size.width || fit.height < size.height) bars.set(key, { fit, when: [...(bars.get(key)?.when || []), `between(n,${start},${start + length - 1})`] });
    }
    async function* readers(onStart) {
        for (const [i, piece] of pieces.entries()) {
            const { file, map } = files.get(piece.mediaId);
            const last = lengthOf(piece.clips) - 1;
            let n = 0;
            const repeat = () => {
                const place = placeIn(piece, n);
                return (n++ === last ? piece.length : placeIn(piece, n)) - place; // 0: left out, before the AI works on it
            };
            for await (const reading of readKept(job, map, piece.clips, { ...options, file, dir: path.join(options.dir, `piece${i}`) }, onStart)) yield { ...reading, segment: piece.segment, repeat };
        }
    }
    return {
        source: { fps, ...size }, size, dir: options.dir, total: totalOf(join), read: pieces.reduce((sum, { clips }) => sum + lengthOf(clips), 0),
        sound: sound && soundInput(join.sound, sound), readers,
        damaged: parts.flatMap((part) => {
            const at = secondsAt(parseRate(fps), part.start);
            return keptDamage(files.get(part.mediaId).map, [part]).map(({ from, to }) => ({ from: at + from, to: at + to }));
        }),
        bars: [...bars.values()].flatMap(({ fit, when }) => {
            const { x, y, width, height } = fit;
            const boxes = [[0, 0, x, size.height], [x + width, 0, size.width - x - width, size.height], [0, 0, size.width, y], [0, y + height, size.width, size.height - y - height]];
            return boxes.filter(([, , w, h]) => w > 0 && h > 0).map(([left, top, w, h]) => `drawbox=${left}:${top}:${w}:${h}:black:fill:enable='${anyOf(when)}'`);
        }),
    };
}

module.exports = { piecesOf, fitInto, coloursOf, exportJoin, aiJoin };
