/**
 * layer-sound.js - The sound of an export with layers, or with joins between its clips.
 *
 * Every clip is read once and saved behind the one before it in a single file of plain samples. Then
 * the result is added up from that file, one second at a time, with public/mix.js. So the memory and
 * the open files stay the same with any number of sounds. The player uses the same rules.
 */
const fs = require('fs');
const path = require('path');
const control = require('./job-control');
const mix = require('./public/mix');
const { sampleAt, secondsAt, parseRate } = require('./frame-map');
const { saveSound } = require('./cut-sound');
const { readings } = require('./cut-export');

/**
 * sounds: see heardSounds() in project.js. files: Map of media id → { file, map }. fps, total: of the result.
 * sound: { sampleRate, layout, channels }. Resolves to the file, see soundInput() in cut-sound.js.
 */
async function mixSound(job, { sounds, files, fps, total, sound }, { ffmpegPath, dir, watch = control.noWatch }) {
    if (!sound || !sounds.length) return null;
    fs.mkdirSync(dir, { recursive: true });
    const result = { ...parseRate(fps), ...sound };
    const end = sampleAt(result, total);
    let saved = 0; // samples in the file of the clips
    const clips = sounds.flatMap((one) => {
        const source = { ...files.get(one.mediaId).map.source, ...sound }; // everything becomes the same format
        const place = sampleAt(result, one.start);
        const wanted = Math.round((secondsAt(source, one.in) + one.early) * sound.sampleRate); // a clip can start between two frames of the source
        const first = Math.max(wanted, sampleAt(source, one.in));
        const at = place + first - wanted;
        const whole = Math.min(wanted + sampleAt(result, one.start + one.length) - place, sampleAt(source, one.out)) - first; // never what was cut away
        const length = Math.min(whole, end - at);
        if (length <= 0) return [];
        const clip = { ...one, first, at, whole, length, saved };
        saved += length;
        return [clip];
    });
    const parts = [...files].flatMap(([mediaId, { file, map }]) => {
        const source = { ...map.source, ...sound };
        const ranges = clips.filter(clip => clip.mediaId === mediaId).sort((a, b) => a.in - b.in || a.out - b.out);
        return ranges.length ? readings(file, { ...map, source }, ranges).map(({ clips: pass, from, ...reading }) => ({
            ...reading, source, ranges: pass.map(clip => ({ first: clip.first - sampleAt(source, from), length: clip.length, at: clip.saved })),
        })) : [];
    });
    const clipFile = path.join(dir, 'clips.pcm');
    const mixFile = path.join(dir, 'sound.pcm');
    await saveSound(job, ffmpegPath, sound, parts, clipFile, watch, saved, end);

    const { channels, sampleRate: rate } = sound;
    const frameBytes = 2 * channels;
    const input = await fs.promises.open(clipFile, 'r');
    const output = await fs.promises.open(mixFile, 'w');
    try {
        const limiter = mix.createLimiter({ channels, rate });
        let skip = limiter.delay; // the silence at its start
        const write = async (sum) => {
            const samples = mix.toSamples(sum.subarray(Math.min(sum.length, skip * channels)));
            skip = Math.max(0, skip - sum.length / channels);
            const bytes = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
            for (let done = 0; done < bytes.length;) done += (await output.write(bytes, done)).bytesWritten;
        };
        const waiting = [...clips].sort((a, b) => a.at - b.at);
        let active = [];
        for (let from = 0; from < end; from += rate) {
            control.throwIfCancelled(job);
            const to = Math.min(end, from + rate);
            while (waiting.length && waiting[0].at < to) active.push(waiting.shift());
            const sum = new Float32Array((to - from) * channels);
            for (const clip of active) {
                const start = Math.max(from, clip.at);
                const count = Math.min(to, clip.at + clip.length) - start;
                const data = new Int16Array(count * channels);
                const bytes = Buffer.from(data.buffer);
                for (let done = 0; done < bytes.length;) {
                    const { bytesRead } = await input.read(bytes, done, bytes.length - done, (clip.saved + start - clip.at) * frameBytes + done);
                    if (!bytesRead) throw new Error('The sound of a layer is not complete.');
                    done += bytesRead;
                }
                mix.add(sum, data, { channels, rate, at: start - from, first: start - clip.at, length: clip.whole, volume: clip.volume, fadeIn: clip.fadeIn, fadeOut: clip.fadeOut, joinIn: clip.joinIn, joinOut: clip.joinOut });
            }
            active = active.filter(clip => clip.at + clip.length > to);
            await write(limiter.push(sum));
            watch.progress('mixed', to);
        }
        await write(limiter.end());
    } finally {
        await input.close();
        await output.close();
        fs.rmSync(clipFile, { force: true });
    }
    return mixFile;
}

module.exports = { mixSound };
