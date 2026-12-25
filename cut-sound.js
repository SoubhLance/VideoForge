/**
 * cut-sound.js - Saves sound that fits the frame numbers, as plain samples in one file.
 *
 * A disc can change its sound format in the middle. FFmpeg then starts its filters again, and
 * they forget the time. So a first FFmpeg makes everything one format and keeps the times, and
 * a second one behind it fills gaps and counts samples. The file has no header, so it can be
 * larger than the 4 GB of a WAV file.
 * It needs -copyts, or it would move sound that starts late to the beginning.
 */
const fs = require('fs');
const path = require('path');
const control = require('./job-control');
const { freeSpace, gigabytes } = require('./storage');
const { run, stop, lastLine } = require('./ai-upscaler');
const { readBoth, evenSound, countedSound } = require('./frame-map');

const limits = { reserveBytes: 500e6 }; // stays free, changed by the tests
const SILENCE = Buffer.alloc(1 << 16);

/** Options to read such a file in the next FFmpeg. */
const soundInput = (source, file) => ['-f', 's16le', '-ar', `${source.sampleRate}`, '-ch_layout', source.layout, '-i', file];

/** Check the space first, because a long disc with 5.1 sound needs several GB. */
function checkSpace(dir, bytes) {
    if (freeSpace(dir) >= bytes + limits.reserveBytes) return;
    throw new Error(`There is too little free space for the sound of this export. It needs ${gigabytes(bytes + limits.reserveBytes)} in ${dir} until the export is done.`);
}

/**
 * parts: [{ input: options up to the file, start, end: seconds, ranges: [{ first, length }] in samples, in order }].
 * Without ranges the whole sound is saved. Checks that not one sample is missing.
 */
async function saveSound(job, ffmpegPath, source, parts, file, watch = control.noWatch) {
    const wanted = parts.reduce((sum, { ranges = [] }) => sum + ranges.reduce((all, { length }) => all + length, 0), 0) * 2 * source.channels;
    checkSpace(path.dirname(file), wanted);
    const out = fs.createWriteStream(file);
    const failed = new Promise((resolve, reject) => out.on('error', reject));
    failed.catch(() => {});
    const frameBytes = 2 * source.channels; // s16
    const write = async (data) => {
        written += data.length;
        if (!out.write(data)) await Promise.race([new Promise(resolve => out.once('drain', resolve)), failed]);
    };
    let written = 0;
    try {
        for (const [i, { input, start = 0, end = 0, ranges }] of parts.entries()) {
            control.throwIfCancelled(job);
            const shift = start ? `asetpts=PTS-${start.toFixed(6)}/TB,` : '';
            const reader = run(job, ffmpegPath, ['-v', 'error', '-nostdin', ...input, ...evenSound(source, end), 'pipe:1', ...readBoth(source, { sound: true }, end)],
                { stdio: ['ignore', 'pipe', 'pipe'] });
            const counter = run(job, ffmpegPath, ['-v', 'error', '-copyts', '-f', 'nut', '-i', 'pipe:0', '-af', `${shift}${countedSound(source)}`, '-f', 's16le', 'pipe:1'],
                { stdio: ['pipe', 'pipe', 'pipe'] });
            counter.proc.stdin.on('error', () => {}); // it has enough, or its exit code says why
            reader.proc.stdout.pipe(counter.proc.stdin);
            let ended = false;
            counter.done.then(() => { ended = true; });
            const readerFailed = reader.done.then(code => code !== 0 && !ended); // later it is only stopped
            try {
                const left = (ranges || [{ first: 0, length: Infinity }]).map(({ first, length }) => ({ from: first * frameBytes, to: (first + length) * frameBytes }));
                let at = 0; // bytes read so far
                for await (const data of counter.proc.stdout) {
                    while (left.length && left[0].from < at + data.length) {
                        const to = Math.min(left[0].to, at + data.length);
                        await write(data.subarray(Math.max(0, left[0].from - at), to - at));
                        if (to < left[0].to) {
                            left[0].from = to;
                            break;
                        }
                        left.shift();
                    }
                    at += data.length;
                    watch.progress('sound', `${i} ${at}`);
                    if (!left.length) break; // the rest is not needed
                }
                // The sound can end before the picture. The missing part is silent.
                for (const { from, to } of ranges ? left : []) {
                    for (let missing = to - from; missing > 0; missing -= SILENCE.length) await write(SILENCE.subarray(0, Math.min(missing, SILENCE.length)));
                }
                if (left.length && await counter.done !== 0) throw new Error(`Reading the sound failed: ${counter.startError?.message || lastLine(counter.output)}`);
                if (reader.proc.exitCode !== null && await readerFailed) throw new Error(`Reading the sound failed: ${reader.startError?.message || lastLine(reader.output)}`);
            } finally {
                await Promise.all([stop(reader), stop(counter)]);
            }
        }
    } finally {
        await Promise.race([new Promise(resolve => out.end(resolve)), failed]).catch(() => {});
    }
    if (out.errored) throw out.errored;
    if (wanted && written !== wanted) throw new Error(`The sound is not complete: ${written} of ${wanted} bytes.`);
    return file;
}

module.exports = { saveSound, soundInput, limits };
