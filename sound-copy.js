/**
 * sound-copy.js - The whole sound of a file as plain samples, for the player.
 *
 * With several sounds, the player adds them up itself, with the same rules as the export. So it needs samples
 * from any place at once, also of discs and of formats that the player cannot open. The copies lie beside
 * the preview copies and are counted and deleted with them, see preview-copy.js.
 */
const fs = require('fs');
const path = require('path');
const control = require('./job-control');
const storage = require('./storage');
const ffmpeg = require('fluent-ffmpeg');
const { inputArgs } = require('./frame-map');
const { saveSound } = require('./cut-sound');
const { makeRoom, keyOf } = require('./preview-copy');

const FORMAT = { sampleRate: 48000, layout: 'stereo', channels: 2 };
const FRAME = 4; // bytes for one sample of both channels
const UNITS = 1000; // a sound file is counted in thousandths of a second, see project.js

const probeFile = (file) => new Promise((resolve, reject) => { ffmpeg.ffprobe(file, (err, data) => (err ? reject(err) : resolve(data))); });

/** The same facts that describe() in frame-map.js gives for a video. */
async function describeSound(file) {
    const { streams, format } = await probeFile(file);
    const sound = streams.find(stream => stream.codec_type === 'audio');
    if (!sound) throw new Error('This file has no sound.');
    const layout = /^[\w.()]+$/.test(sound.channel_layout || '') && sound.channel_layout !== 'unknown' ? { layout: sound.channel_layout, channels: sound.channels } : { layout: 'stereo', channels: 2 };
    return { fps: `${UNITS}/1`, num: UNITS, den: 1, clock: null, hasAudio: true, isSound: true, isMpeg: false, maxGap: Infinity, sampleRate: Number(sound.sample_rate) || 48000, ...layout, duration: Number(sound.duration || format.duration) || 0 };
}

/**
 * task: { inputPath, inputExt }, cancelled like a job. map: of a video, see preview-copy.js, or null for a sound file.
 * Resolves to { key, file, frames: thousandths of a second, map }.
 */
async function prepareSound(task, map, { ffmpegPath, dir, keepKeys = [], watch = control.noWatch }) {
    const key = await keyOf(task.inputPath, ffmpegPath);
    const own = map || { key, direct: false, source: await describeSound(task.inputPath) };
    const file = path.join(dir, `${key}.pcm`);
    const size = () => fs.statSync(file, { throwIfNoEntry: false })?.size;
    if (size() === undefined) {
        const source = { ...own.source, ...FORMAT };
        watch.allow((await fs.promises.stat(task.inputPath)).size);
        makeRoom(dir, (map ? map.frames * source.den / source.num : source.duration) * FORMAT.sampleRate * FRAME, [key, ...keepKeys]);
        const part = path.join(dir, `${key}.${storage.ownerTag()}.part.pcm`);
        try {
            await saveSound(task, ffmpegPath, source, [{ input: inputArgs(task, source) }], part, watch);
            control.throwIfCancelled(task);
            if (await keyOf(task.inputPath, ffmpegPath) !== key) throw new Error('The file changed while it was being read. Please try again.');
            fs.renameSync(part, file);
        } finally {
            fs.rmSync(part, { force: true, maxRetries: 5, retryDelay: 100 });
        }
    } else fs.utimesSync(file, new Date(), new Date()); // used now
    if (!size()) throw new Error('No sound could be read.');
    return { key, file, frames: Math.max(1, Math.round(size() / FRAME * UNITS / FORMAT.sampleRate)), map: own };
}

module.exports = { prepareSound, describeSound, FORMAT };
