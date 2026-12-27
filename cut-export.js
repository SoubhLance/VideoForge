/**
 * cut-export.js - Exports only the kept parts of a file.
 *
 * Pictures are chosen by the numbers from frame-map.js, and sound by the samples that belong to
 * them. A clip is { in, out } in frames, and out is not part of it. FFmpeg gets its filters from
 * a file, so the number of clips does not change the length of the command.
 *
 * Clips in the order of the source are read by the FFmpeg that also writes the export. Clips that
 * were moved need more readings. All of them in one FFmpeg would take several GB of memory, so
 * each reading is an FFmpeg of its own, and their pictures go to the encoder one after the other.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const control = require('./job-control');
const { discardPart } = require('./storage');
const { run, stop, lastError, probeColours } = require('./ai-upscaler');
const { inputArgs, grid, readBoth, sampleAt, secondsAt, parseRate } = require('./frame-map');
const { saveSound, soundInput } = require('./cut-sound');
const { roomFilters } = require('./crop');
const { steadyFilters } = require('./effect-export');
const { encoderOptions } = require('./encoders');
const images = require('./image-copy');

const SEEK_BEFORE = 5; // seconds in front of the first clip, enough for every picture to be complete
const REPORT_EVERY = 25; // frames between two signs of life of a reading that starts again
const FAR = 60; // seconds between two clips that are worth a reading of their own, see planOf()
const isSmall = ({ width, height }) => width * height <= 720 * 576; // as on a disc
const COPIES = { front: 3, back: 1 }; // see isolateParts()
const MPEG_RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60];

const lengthOf = (clips) => clips.reduce((sum, clip) => sum + clip.out - clip.in, 0);

/** Clips that go forward in the file share one reading. Footage that comes again needs another one. */
function passesOf(clips) {
    const passes = [];
    for (const clip of clips) {
        const last = passes.at(-1);
        if (last && clip.in >= last.at(-1).out) last.push(clip);
        else passes.push([clip]);
    }
    return passes;
}

/** First frame to read. Only files that were proven safe can be opened in the middle. */
function firstFrame({ direct, source }, clip) {
    const from = clip.in - Math.ceil(SEEK_BEFORE * source.num / source.den);
    return direct && source.maxGap < SEEK_BEFORE - 1 && from > 0 ? from : 0;
}

/** a+b+c+d as ((a+b)+(c+d)). FFmpeg refuses a long sum that is nested to one side. */
function anyOf(parts) {
    if (parts.length === 1) return parts[0];
    const half = parts.length >> 1;
    return `(${anyOf(parts.slice(0, half))}+${anyOf(parts.slice(half))})`;
}

/** Give pictures the times of a steady rate. Rounded, because 27.9999 would become 27 and hide another picture. */
const evenTimes = (fps, place = 'N') => `setpts='round(${place}/(${fps})/TB)'`;

/** One entry for each reading: { clips, from: first frame, input: FFmpeg options, start, end: seconds } */
const readings = (job, map, clips) => passesOf(clips).map((pass) => {
    const from = firstFrame(map, pass[0]);
    const start = secondsAt(map.source, from);
    return {
        clips: pass, from, start, end: secondsAt(map.source, pass.at(-1).out) + 1,
        input: [...(from ? ['-copyts', '-ss', start.toFixed(6)] : []), ...inputArgs(job, map.source)],
    };
});

/**
 * Filters that look at neighbouring pictures, for many parts in one chain. A chain for each part
 * would be simpler, but FFmpeg keeps the memory of all of them until the export has ended.
 *
 * Every part gets copies of its own first and last picture around it, so deinterlacing never sees
 * another part. On the copies in front, noise reduction forgets what it saw before. There are
 * three, because FFmpeg can send it a command one picture too early. At the end all copies are
 * taken out again.
 */
function isolateParts(perClip, clips, fps) {
    const parts = [];
    let kept = 0; // pictures before this part
    let slot = 0; // the same with the copies
    for (const clip of clips) {
        const length = clip.out - clip.in;
        parts.push({ kept, slot, length });
        kept += length;
        slot += COPIES.front + length + COPIES.back;
    }
    // The first picture comes early and the next part late. The fps filter fills empty places
    // with the picture in front of them, and that makes the copies.
    const partNumber = `(${anyOf(parts.map(part => `gte(N,${part.kept})`))}-1)`;
    const isFirst = anyOf(parts.map(part => `eq(N,${part.kept})`));
    const place = `N+${COPIES.front + COPIES.back}*${partNumber}+${COPIES.front}*(1-${isFirst})`;
    const { num, den } = parseRate(fps);
    const seconds = (place) => (place * den / num).toFixed(6);
    const filters = perClip.flatMap((filter) => {
        const strength = filter.match(/^hqdn3d=[\d.]+:[\d.]+:([\d.]+):([\d.]+)$/);
        if (!strength) return [filter];
        const set = (when, luma, chroma) => `[${when}] hqdn3d luma_tmp ${luma}, [${when}] hqdn3d chroma_tmp ${chroma}`;
        const commands = parts.map(part => `${seconds(Math.max(0, part.slot - 0.5))}-${seconds(part.slot + COPIES.front - 0.5)} ${set('enter', 0.0001, 0.0001)}, ${set('leave', strength[1], strength[2])}`);
        return [`sendcmd=c='${commands.join(';')}'`, filter];
    });
    return [
        evenTimes(fps, `(${place})`), `fps=${fps}:start_time=0`, ...filters,
        `select='${anyOf(parts.map(part => `between(n,${part.slot + COPIES.front},${part.slot + COPIES.front + part.length - 1})`))}'`,
    ];
}

/** The kept pictures: FFmpeg options up to a stream called [v]. filters: see splitFilters() in server.js. alone: no other reading runs. */
function pictureInput(job, map, clips, { filters: { perClip = [], lead = () => [], after = [] } = {}, dir, every = 1, alone = false }) {
    const { source } = map;
    if (source.isImage) return images.pictureInput(job, source, after, dir);
    const passes = readings(job, map, clips);
    // Several readings of a small picture at the same time are a third faster if each has only a few threads
    const threads = every > 1 && !alone && !source.oneThread && isSmall(source) ? ['-threads', '2'] : [];
    const lines = passes.map(({ clips: pass, from }, i) => {
        const kept = anyOf(pass.map(clip => `between(n,${clip.in - from},${clip.out - from - 1})`));
        // Naming every frame costs a third of the speed, so a reading that starts again names only some
        const signs = every === 1 ? ['showinfo=checksum=0'] : [`split[r${i}][s${i}];[s${i}]select='not(mod(n,${every}))',showinfo=checksum=0,nullsink;[r${i}]null`];
        return `[${i}:V:0]${[...signs, ...grid(source, from), `trim=end_frame=${pass.at(-1).out - from}`, `select='${kept}'`, evenTimes(source.fps)].join(',')}[q${i}]`;
    });
    const isolated = perClip.length ? isolateParts(perClip, clips, source.fps) : [];
    lines.push(`${passes.map((_, i) => `[q${i}]`).join('')}concat=n=${passes.length}:v=1:a=0,${[evenTimes(source.fps), ...isolated, ...(isolated.length ? [evenTimes(source.fps)] : []), `fps=${source.fps}`, ...lead(clips, dir), ...after].join(',')}[v]`);

    fs.mkdirSync(dir, { recursive: true });
    const graph = path.join(dir, 'picture.txt');
    fs.writeFileSync(graph, lines.join(';\n'));
    return {
        inputs: passes.flatMap(({ input }) => [...threads, ...input]), count: passes.length,
        outputs: passes.flatMap(({ end }, i) => readBoth(source, { picture: true }, end, i)),
        graph: ['-/filter_complex', graph],
    };
}

// ─── Clips that were moved ──────────────────────────────────────────
/** One FFmpeg for each reading. What they send, put together, is the whole result. */
function startReading(job, map, pass, i, { ffmpegPath, dir, filters, every, file = job }, output, stdio) {
    const { inputs, outputs, graph } = pictureInput(file, map, pass, { filters, every, dir: path.join(dir, `part${i}`) });
    return run(job, ffmpegPath, ['-hide_banner', '-nostats', '-v', 'level+info', '-nostdin', ...inputs, ...outputs, ...graph, '-map', '[v]', ...output, 'pipe:1'], { stdio });
}

/**
 * Which clips are read together, and how many readings may start before their turn.
 * A disc is read from its start every time. A reading that has sent its first clip waits for its
 * turn, and only then goes on to the next one. So clips that are far apart get their own readings,
 * which find their place at the same time. Not too many, because all of that is read again.
 */
function planOf(map, clips) {
    const { num, den } = map.source;
    const passes = passesOf(clips);
    const ahead = map.direct || !isSmall(map.source) ? 1 : Math.max(1, Math.min(4, Math.floor(os.cpus().length / 4)));
    if (passes.length === 1 || map.direct) return { passes, ahead };
    const gaps = passes.flatMap(pass => pass.slice(1).map((clip, i) => ({ clip, frames: clip.in - pass[i].out })))
        .filter(({ frames }) => frames > FAR * num / den).sort((a, b) => b.frames - a.frames);
    const starts = new Set(gaps.slice(0, Math.max(0, 2 * (ahead + 1) - passes.length)).map(({ clip }) => clip));
    const plan = [];
    for (const pass of passes) {
        pass.forEach((clip, i) => { if (!i || starts.has(clip)) plan.push([clip]); else plan.at(-1).push(clip); });
    }
    return { passes: plan, ahead };
}

/**
 * Readings that start later and are asked for one after the other: yields { reader, pictures, length }.
 * A disc has to be read from its start every time. So the next readings already begin, go to
 * their first picture and wait there. A waiting FFmpeg needs no processor.
 */
async function* inTurn(job, map, clips, options, output, onStart = () => {}) {
    const { passes, ahead } = planOf(map, clips);
    const every = passes.length > 1 ? REPORT_EVERY : 1;
    const waiting = [];
    let next = 0;
    try {
        while (next < passes.length || waiting.length) {
            for (; next < passes.length && waiting.length <= ahead; next++) {
                const reader = startReading(job, map, passes[next], next, { ...options, every }, output, ['ignore', 'pipe', 'pipe']);
                onStart(reader, every);
                // Node drops what a program wrote if it ends before anybody listens, as with a very short clip
                const pictures = reader.proc.stdout.pipe(new PassThrough());
                waiting.push({ reader, pictures, length: lengthOf(passes[next]) });
            }
            yield waiting[0];
            waiting.shift();
        }
    } finally {
        await Promise.all(waiting.map(({ reader }) => stop(reader)));
    }
}

/** What an FFmpeg has to know about pictures that come without any header. ownFormat: if they are not those of the source. */
async function describeRaw(job, { source }, perClip, ownFormat = format => format) {
    const { format: found, range, space, primaries, transfer, fields, shape } = await probeColours(job.inputPath);
    const format = ownFormat(found);
    const params = { range, colorspace: space, color_primaries: primaries, color_trc: transfer, field_mode: perClip.some(filter => filter.startsWith('yadif')) ? 'prog' : fields };
    // A new resolution belongs to these filters if noise reduction comes after it. See videoFilters() in server.js.
    const [, width, height] = perClip.join().match(/pad=(\d+):(\d+)/) || [null, source.width, source.height];
    const pixel = width !== source.width ? '1/1' : shape && `${shape[0] * height}/${shape[1] * width}`;
    const known = Object.entries(params).filter(([, value]) => value).map(([name, value]) => `${name}=${value}`);
    return {
        format, isFull: range === 'pc' || format === 'yuvj420p', width: Number(width), height: Number(height),
        input: ['-f', 'rawvideo', '-pixel_format', format, '-video_size', `${width}x${height}`, '-framerate', source.fps, '-i', 'pipe:0'],
        filters: [known.length && `setparams=${known.join(':')}`, pixel && `setsar=r=${pixel}:max=10000`, `fps=${source.fps}`].filter(Boolean),
    };
}

/** Send the pictures of all readings to the encoder. Stops when the encoder ends. layers: what is drawn on them, see layer-export.js */
async function sendReadings(job, readings, writer, layers) {
    const { stdin } = writer.proc;
    stdin.on('error', () => {}); // its exit code says why
    let ended = false;
    writer.done.then(() => { ended = true; });
    let frameBytes = 0;
    for await (const { reader, pictures, length } of readings) {
        let bytes = 0;
        if (layers) {
            const count = await layers.pump(pictures, writer);
            if (ended) return;
            if (count !== length) {
                const problem = lastError(reader.output);
                throw new Error(`Reading the video failed: ${problem || `${count} of ${length} frames were found`}`);
            }
            [bytes, frameBytes] = [length, 1]; // counted there
        } else for await (const data of pictures) {
            if (ended) return;
            bytes += data.length;
            if (!stdin.write(data)) await Promise.race([new Promise(resolve => stdin.once('drain', resolve)), writer.done]);
        }
        const code = await reader.done;
        if (ended) return;
        control.throwIfCancelled(job);
        if (code !== 0) throw new Error(`Reading the video failed: ${reader.startError?.message || lastError(reader.output) || `exit code ${code}`}`);
        frameBytes ||= bytes / length;
        if (!bytes || bytes !== length * frameBytes) throw new Error(`Reading the video failed: ${bytes} bytes were found for ${length} frames.`);
    }
    stdin.end();
}

/** The sound of the kept parts in one file of plain samples. Null if there is none. */
async function cutSound(job, map, clips, { ffmpegPath, dir, watch }) {
    const { source } = map;
    if (!source.hasAudio) return null;
    fs.mkdirSync(dir, { recursive: true });
    let done = 0; // frames of the result so far
    const placed = clips.map((clip) => {
        const at = sampleAt(source, done);
        done += clip.out - clip.in;
        return { ...clip, at, length: sampleAt(source, done) - at };
    }).sort((a, b) => a.in - b.in); // read in the order of the source, whatever was moved
    const parts = readings(job, map, placed).map(({ clips: pass, from, ...part }) => ({
        ...part, ranges: pass.map(clip => ({ first: sampleAt(source, clip.in) - sampleAt(source, from), length: clip.length, at: clip.at })),
    }));
    return saveSound(job, ffmpegPath, source, parts, path.join(dir, 'sound.pcm'), watch);
}

/** Pictures an export of this format has. Null if the format cannot keep the rate. */
function expectedFrames(format, { num, den }, total) {
    if (format === 'gif') return null;
    return format !== 'mpeg' || isMpegRate(`${num}/${den}`) ? total : null;
}
const isMpegRate = (fps) => { const [num, den] = fps.split('/'); return MPEG_RATES.some(rate => Math.abs(rate - num / den) < 0.001); };

/** What layer-export.js has to know about the pictures. The pixels of a disc are not square. */
function frameOf(source, { width, height, isFull }, filters) {
    const isResized = width !== source.width || height !== source.height;
    return {
        width, height, shown: isResized ? null : { width: height * (source.shape || width / height), height },
        matrix: filters.some(filter => filter.includes('out_color_matrix=bt709')) ? 'bt709' : source.matrix, range: isFull ? 'pc' : 'tv',
    };
}

/** The part of the frame that the video fills after a new resolution, see videoFilters() in server.js. */
function boxIn(source, { width, height }) {
    if (width === source.width && height === source.height) return { x: 0, y: 0, width, height };
    const shape = source.shape || source.width / source.height;
    const own = { width: 2 * Math.trunc(Math.min(width, height * shape) / 2), height: 2 * Math.trunc(Math.min(height, width / shape) / 2) };
    return { ...own, x: 2 * Math.floor((width - own.width) / 4), y: 2 * Math.floor((height - own.height) / 4) };
}

/**
 * An export without AI.
 * options: { ffmpegPath, format, settings, encoders: best first, filters: { perClip, after }, dir, partPath, watch,
 *            onEncoder(name), onProgress({ seconds: of the result, share: 0 to 1, skipping: reads what is not kept }),
 *            mixed: { format, make() } if there is other sound, layersFor(frame, boxes) if something lies on the picture }
 */
async function exportCut(job, map, clips, options) {
    const { ffmpegPath, format, settings, encoders, partPath, dir, watch = control.noWatch } = options;
    const hasPicture = format === 'gif' || Boolean(settings.vcodec);
    const { mixed } = options;
    const sound = format === 'gif' ? null : await (mixed ? mixed.make() : cutSound(job, map, clips, options));
    if (!hasPicture && !sound) throw new Error('This file has no sound to export.');
    const { filters: { perClip = [], after = [] } = {} } = options;
    const { passes } = planOf(map, clips);
    const isLayered = hasPicture && Boolean(options.layersFor);
    const last = isLayered && format !== 'gif' ? after.filter(filter => filter.startsWith('setparams=')) : after; // for the finished picture
    const own = isLayered && format !== 'gif' ? after : []; // for the main video, before anything lies on it
    const described = hasPicture && (passes.length > 1 || isLayered) ? await describeRaw(job, map, [...perClip, ...own], isLayered ? found => (found === 'yuvj420p' ? found : 'yuv420p') : undefined) : null;
    const layers = isLayered ? options.layersFor(frameOf(map.source, described, [...perClip, ...own]), [{ start: 0, length: lengthOf(clips), box: boxIn(map.source, described) }]) : null;
    const titles = layers?.titles(map.source.fps); // the encoder can do these itself
    const raw = titles && passes.length === 1 ? null : described;
    await layers?.prepare();
    const onTop = count => (titles ? [titles.filter(count + (sound ? 1 : 0))] : []);
    const picture = raw ? { inputs: raw.input, count: 1, outputs: [], graph: ['-filter_complex', `[0:v:0]${[...raw.filters, ...onTop(1), ...last].join(',')}[v]`] }
        : hasPicture ? pictureInput(job, map, clips, titles ? { ...options, filters: { perClip, after: [...own, ...onTop(1), ...last] } } : options) : { inputs: [], count: 0, outputs: [], graph: [] };
    const total = lengthOf(clips);
    const work = hasPicture ? passes.reduce((sum, pass) => sum + pass.at(-1).out - firstFrame(map, pass[0]), 0) : 0; // frames to read
    const expected = hasPicture ? expectedFrames(format, map.source, total) : null;

    for (const [i, encoder] of encoders.entries()) {
        control.throwIfCancelled(job);
        options.onEncoder?.(encoder);
        const output = [];
        if (hasPicture) output.push('-map', '[v]');
        if (sound) output.push('-map', `${picture.count}:a:0`, '-c:a', settings.acodec);
        if (format === 'gif') output.push('-loop', '0');
        else if (hasPicture) {
            output.push('-c:v', encoder, ...encoderOptions(encoder, format, settings));
            if (sound && format !== '3gp') output.push('-b:a', settings.audioBitrate);
        }
        const writer = run(job, ffmpegPath, ['-y', '-hide_banner', '-nostats', '-nostdin', '-v', 'level+info', '-progress', 'pipe:1',
            ...picture.inputs, ...(sound ? soundInput(mixed?.format || map.source, sound) : []), ...(titles?.inputs || []), ...picture.outputs, ...picture.graph,
            ...output, ...settings.extraArgs, partPath], { stdio: [raw ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
        let written = 0;
        let read = 0;
        let seconds = 0;
        let seen = { written: 0, at: Date.now(), shown: 0 };
        // Every frame that is read is named there, also the removed ones in front of a part
        const report = () => {
            const now = Date.now();
            if (written !== seen.written) seen = { ...seen, written, at: now };
            if (now - seen.shown < 250) return;
            seen.shown = now;
            const share = hasPicture ? (Math.min(read, work) + Math.min(written, total)) / (work + total) : seconds / secondsAt(map.source, total);
            options.onProgress?.({ seconds, share, skipping: read < work && written < total && now - seen.at > 1000 });
        };
        const countRead = (data, every = 1) => {
            read += (String(data).split('pts_time:').length - 1) * every;
            watch.progress('read', {});
            report();
        };
        (raw ? null : writer.proc.stderr)?.on('data', data => countRead(data));
        writer.proc.stdout.on('data', (data) => {
            for (const [, name, value] of String(data).matchAll(/^(frame|out_time_us|total_size)=\s*(\d+)/gm)) {
                watch.progress(name, value);
                if (name === 'frame') written = Number(value);
                if (name === 'out_time_us') seconds = Number(value) / 1e6;
            }
            report();
        });
        if (raw) {
            const readers = inTurn(job, map, clips, { ...options, filters: { perClip, after: [...own, `format=${raw.format}`] } }, ['-c:v', 'rawvideo', '-f', 'rawvideo'],
                (reader, every) => reader.proc.stderr.on('data', data => countRead(data, every)));
            try {
                await sendReadings(job, readers, writer, titles ? null : layers);
            } catch (err) {
                await stop(writer);
                throw err;
            } finally {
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

/** The kept pictures as PNG, from one FFmpeg after the other. See inTurn(). file: if it is not the one of the job. view: crop and turn, see roomFilters(). */
function readKept(job, map, clips, { ffmpegPath, dir, deinterlace, denoise, file, view, studies }, onStart) {
    if (map.source.isImage) clips = [{ in: 0, out: 1 }]; // one picture, however long it is shown
    const perClip = [deinterlace && 'yadif=0:-1:0', denoise && 'hqdn3d=2:1.5:3:3'].filter(Boolean);
    const after = [...roomFilters(map.source, view), `scale=in_color_matrix=${map.source.matrix}:flags=lanczos+accurate_rnd+full_chroma_int`, 'format=rgb24'];
    const lead = (kept, folder) => steadyFilters(view, studies, kept, folder);
    return inTurn(job, map, clips, { ffmpegPath, dir, file, filters: { perClip, lead, after } }, ['-c:v', 'png', '-compression_level', '1', '-f', 'image2pipe'], onStart);
}

/** The pictures of a clip on top as PNG, for the AI. piece: see piecesOf() in layer-export.js */
const layerReaders = (job, options) => (piece, onStart) => readKept(job, piece.map, piece.parts.map(({ in: from, out }) => ({ in: from, out })), { ...options, file: piece.file, view: piece.view, studies: piece.studies, dir: piece.dir }, onStart);

/** What processVideoWithAI needs to know about an edited video. */
async function aiCut(job, map, clips, options) {
    const { mixed } = options;
    const sound = await (mixed ? mixed.make() : cutSound(job, map, clips, options));
    return {
        source: map.source, total: lengthOf(clips), damaged: keptDamage(map, clips), dir: options.dir,
        sound: sound && soundInput(mixed?.format || map.source, sound), layersFor: options.layersFor, layerReaders: layerReaders(job, options),
        readers: onStart => readKept(job, map, clips, options, onStart),
    };
}

/** Damaged parts of the source as places in the result: [{ from, to }] in seconds. */
function keptDamage({ source, damaged = [] }, clips) {
    let start = 0; // frames of the result so far
    return clips.flatMap((clip) => {
        const [first, last, at] = [clip.in, clip.out, start].map(frame => secondsAt(source, frame));
        start += clip.out - clip.in;
        return damaged.filter(({ from, to }) => to >= first && from < last)
            .map(({ from, to }) => ({ from: at + Math.max(from, first) - first, to: at + Math.min(to, last) - first }));
    });
}

module.exports = {
    REPORT_EVERY, isMpegRate, passesOf, lengthOf, anyOf, firstFrame, readings, pictureInput, readKept, expectedFrames, exportCut, cutSound, aiCut, keptDamage, layerReaders,
};
