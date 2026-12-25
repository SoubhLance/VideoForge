/**
 * cut-export.js - Exports only the kept parts of a file.
 *
 * Pictures are chosen by the numbers from frame-map.js, and sound by the samples that belong to
 * them. A clip is { in, out } in frames, and out is not part of it. FFmpeg gets its filters from
 * a file, so the number of clips does not change the length of the command.
 */
const fs = require('fs');
const path = require('path');
const control = require('./job-control');
const { discardPart } = require('./storage');
const { run, lastError } = require('./ai-upscaler');
const { inputArgs, grid, readBoth, sampleAt, secondsAt, parseRate } = require('./frame-map');
const { saveSound, soundInput } = require('./cut-sound');
const { encoderOptions } = require('./encoders');

const SEEK_BEFORE = 5; // seconds in front of the first clip, enough for every picture to be complete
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

/** The kept pictures: FFmpeg options up to a stream called [v]. filters: see splitFilters() in server.js. */
function pictureInput(job, map, clips, { filters: { perClip = [], after = [] } = {}, dir }) {
    const { source } = map;
    const passes = readings(job, map, clips);
    const lines = passes.map(({ clips: pass, from }, i) => {
        const kept = anyOf(pass.map(clip => `between(n,${clip.in - from},${clip.out - from - 1})`));
        return `[${i}:V:0]${['showinfo=checksum=0', ...grid(source, from), `trim=end_frame=${pass.at(-1).out - from}`, `select='${kept}'`, evenTimes(source.fps)].join(',')}[q${i}]`;
    });
    const isolated = perClip.length ? isolateParts(perClip, clips, source.fps) : [];
    lines.push(`${passes.map((_, i) => `[q${i}]`).join('')}concat=n=${passes.length}:v=1:a=0,${[evenTimes(source.fps), ...isolated, ...(isolated.length ? [evenTimes(source.fps)] : []), `fps=${source.fps}`, ...after].join(',')}[v]`);

    fs.mkdirSync(dir, { recursive: true });
    const graph = path.join(dir, 'picture.txt');
    fs.writeFileSync(graph, lines.join(';\n'));
    return {
        inputs: passes.flatMap(({ input }) => input), count: passes.length,
        outputs: passes.flatMap(({ end }, i) => readBoth(source, { picture: true }, end, i)),
        graph: ['-/filter_complex', graph],
    };
}

/** The sound of the kept parts in one file of plain samples. Null if there is none. */
async function cutSound(job, map, clips, { ffmpegPath, dir, watch }) {
    const { source } = map;
    if (!source.hasAudio) return null;
    fs.mkdirSync(dir, { recursive: true });
    let done = 0; // frames of the result so far
    const parts = readings(job, map, clips).map(({ clips: pass, from, ...part }) => ({
        ...part,
        ranges: pass.map((clip) => {
            const before = done;
            done += clip.out - clip.in;
            return { first: sampleAt(source, clip.in) - sampleAt(source, from), length: sampleAt(source, done) - sampleAt(source, before) };
        }),
    }));
    return saveSound(job, ffmpegPath, source, parts, path.join(dir, 'sound.pcm'), watch);
}

/** Pictures an export of this format has. Null if the format cannot keep the rate. */
function expectedFrames(format, { num, den }, total) {
    if (format === 'gif') return null;
    return format !== 'mpeg' || MPEG_RATES.some(rate => Math.abs(rate - num / den) < 0.001) ? total : null;
}

/**
 * An export without AI.
 * options: { ffmpegPath, format, settings, encoders: best first, filters: { perClip, after }, dir, partPath, watch,
 *            onEncoder(name), onProgress(seconds of the result, all seconds) }
 */
async function exportCut(job, map, clips, options) {
    const { ffmpegPath, format, settings, encoders, partPath, dir, watch = control.noWatch } = options;
    const hasPicture = format === 'gif' || Boolean(settings.vcodec);
    const sound = format === 'gif' ? null : await cutSound(job, map, clips, options);
    if (!hasPicture && !sound) throw new Error('This file has no sound to export.');
    const picture = hasPicture ? pictureInput(job, map, clips, options) : { inputs: [], count: 0, outputs: [], graph: [] };
    const total = lengthOf(clips);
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
            ...picture.inputs, ...(sound ? soundInput(map.source, sound) : []), ...picture.outputs, ...picture.graph,
            ...output, ...settings.extraArgs, partPath], { stdio: ['ignore', 'pipe', 'pipe'] });
        let written = 0;
        let read = 0;
        // Every frame that is read is named there, also the removed ones in front of a part
        writer.proc.stderr.on('data', () => watch.progress('read', ++read));
        writer.proc.stdout.on('data', (data) => {
            for (const [, name, value] of String(data).matchAll(/^(frame|out_time_us|total_size)=\s*(\d+)/gm)) {
                watch.progress(name, value);
                if (name === 'frame') written = Number(value);
                if (name === 'out_time_us') options.onProgress?.(Number(value) / 1e6, secondsAt(map.source, total));
            }
        });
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

/** Start an FFmpeg that sends only the kept pictures as PNG. */
function startKeptReader(job, map, clips, { ffmpegPath, dir, deinterlace, denoise }) {
    const perClip = [deinterlace && 'yadif=0:-1:0', denoise && 'hqdn3d=2:1.5:3:3'].filter(Boolean);
    const after = [`scale=in_color_matrix=${map.source.matrix}:flags=lanczos+accurate_rnd+full_chroma_int`, 'format=rgb24'];
    const { inputs, outputs, graph } = pictureInput(job, map, clips, { filters: { perClip, after }, dir });
    return run(job, ffmpegPath, ['-hide_banner', '-nostats', '-v', 'level+info', '-nostdin', ...inputs, ...outputs, ...graph, '-map', '[v]',
        '-c:v', 'png', '-compression_level', '1', '-f', 'image2pipe', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
}

/** What processVideoWithAI needs to know about an edited video. */
async function aiCut(job, map, clips, options) {
    const sound = await cutSound(job, map, clips, options);
    return {
        source: map.source, total: lengthOf(clips), damaged: keptDamage(map, clips),
        sound: sound && soundInput(map.source, sound),
        startReader: () => startKeptReader(job, map, clips, options),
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

module.exports = { passesOf, lengthOf, exportCut, cutSound, startKeptReader, aiCut, keptDamage };
