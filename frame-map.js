/**
 * frame-map.js - Gives every picture of a file one number.
 *
 * A time in seconds means different pictures to the player and to FFmpeg, above all on discs
 * whose clock restarts. So an edit is stored in frame numbers, and one chain (grid) hands
 * them out. The preview copy, the export and the AI export all use that chain.
 *
 * FFmpeg repairs a restarting clock from all the streams it reads. Whoever uses the numbers
 * must therefore read picture and sound together, see readBoth().
 */
const { execFile } = require('child_process');
const ffmpeg = require('fluent-ffmpeg');
const control = require('./job-control');
const { probeSource, clockFix, skipWrongTimes, sourceArgs, toNumber, run, HARMLESS } = require('./ai-upscaler');

// Change this when the chain below can give a picture another number or size. Preview copies are made
// again then, and older projects are refused. 2: turned videos have their upright size
const NUMBERING = 2;
const RATES = ['10', '12', '25/2', '15', '20', '24000/1001', '24', '25', '30000/1001', '30', '48', '50', '60000/1001', '60', '100', '120000/1001', '120', '240'];
const EDGE = 0.1; // of a frame. Closer to the border between two numbers, the player could show the other one
const LOSSLESS_DAMAGE = ['mpeg1video', 'mpeg2video']; // damage looks the same every time, also with several threads

// ─── Rate ───────────────────────────────────────────────────────────
const parseRate = (fps) => {
    const [num, den = 1] = String(fps).split('/').map(Number);
    return { num, den };
};

/**
 * Where FFmpeg's fps filter puts each picture. times: whole numbers in units of base ("1/90000").
 * lost: pictures that share a number with the next one. safe: none is near the border.
 */
function place(times, base, fps) {
    const { num, den } = parseRate(fps);
    const [a, b] = base.split('/').map(Number);
    const up = BigInt(a) * BigInt(num) * 2n;
    const down = BigInt(b) * BigInt(den);
    let last = null;
    let lost = 0;
    let safe = true;
    for (const time of times) {
        const twice = BigInt(time) * up;
        const position = (twice + down) / (2n * down);
        const part = Number((twice + down) % (2n * down)) / Number(2n * down); // 0.5: exactly in the middle
        if (part < EDGE || part > 1 - EDGE) safe = false;
        if (position === last) lost++;
        last = position;
    }
    return { lost, safe };
}

/** The usual rate, without pauses in the picture. */
function usualRate(times, base) {
    const gaps = times.slice(1).map((time, i) => time - times[i]).filter(gap => gap > 0);
    const middle = [...gaps].sort((x, y) => x - y)[gaps.length >> 1];
    const usual = gaps.filter(gap => gap < middle * 2.5);
    return usual.length / (usual.reduce((sum, gap) => sum + gap, 0) * toNumber(base));
}

/**
 * One constant rate at which every picture keeps its own number. The rate in the header comes
 * first. A variable rate often says something useless there, so then the slowest rate that
 * loses nothing is taken.
 */
function chooseRate(times, base, header) {
    if (times.length < 2) return { fps: header, lost: 0, safe: true };
    const usual = usualRate(times, base);
    const away = (fps) => Math.abs(toNumber(fps) / usual - 1);
    const isUsual = (fps) => away(fps) < 0.005;
    const standard = RATES.filter(isUsual).sort((x, y) => away(x) - away(y));
    const known = standard.some(fps => toNumber(fps) === toNumber(header));
    const first = known ? [header, ...standard] : [...standard, isUsual(header) ? header : `${Math.round(usual * 1000)}/1000`];
    const faster = RATES.filter(fps => toNumber(fps) > usual && !isUsual(fps));

    const tried = [...first, ...faster].map(fps => () => ({ fps, ...place(times, base, fps) }));
    let best = null;
    for (const [i, measure] of tried.entries()) {
        const found = measure();
        if (!best || found.lost < best.lost) best = found;
        if (found.lost) continue;
        // 59.94 can work by luck in a short 60 fps video, so look at its neighbour as well
        const next = !found.safe && tried[i + 1]?.();
        return next && !next.lost && next.safe && toNumber(next.fps) / toNumber(found.fps) < 1.002 ? next : found;
    }
    return best;
}

// ─── Read the file ──────────────────────────────────────────────────
const ffprobe = (file, options) => new Promise((resolve, reject) => {
    ffmpeg.ffprobe(file, options, (err, data) => (err ? reject(err) : resolve(data)));
});

/** Times of all pictures in the order they are shown, without decoding. Null if the file does not say. */
async function packetTimes(job) {
    const program = await new Promise(resolve => ffmpeg()._getFfprobePath((err, file) => resolve(file || 'ffprobe')));
    const reader = run(job, program, ['-v', 'error', '-select_streams', 'V:0', '-show_entries', 'packet=pts,flags', '-of', 'csv=p=0', job.inputPath],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    const parts = [];
    reader.proc.stdout.on('data', part => parts.push(part));
    await reader.done;
    control.throwIfCancelled(job);
    const lines = Buffer.concat(parts).toString().split(/\r?\n/).filter(Boolean).map(line => line.split(','));
    if (!lines.length || lines.some(([pts]) => !/^-?\d+$/.test(pts))) return null;
    const shown = lines.filter(([, flags]) => !flags.includes('D')); // the rest was cut away without encoding again
    if (!shown.length) return null;
    return { times: shown.map(([pts]) => Number(pts)).sort((x, y) => x - y), hidden: shown.length < lines.length };
}

/** Everything that decides the numbers: { fps, num, den, clock, codec, hasAudio, sampleRate, layout, ... } */
async function describe(job, ffmpegPath) {
    const { streams, format } = await ffprobe(job.inputPath, []);
    const source = await probeSource(job.inputPath);
    const picture = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const sound = streams.find(s => s.codec_type === 'audio');
    Object.assign(source, {
        codec: picture.codec_name, startTime: Number(format.start_time) || 0, clock: null, packets: null, lost: 0, safeTimes: false, maxGap: 0,
        sampleRate: Number(sound?.sample_rate) || 48000, layout: 'stereo', channels: 2,
    });
    if (/^[\w.()]+$/.test(sound?.channel_layout || '') && sound.channel_layout !== 'unknown') Object.assign(source, { layout: sound.channel_layout, channels: sound.channels });
    if (source.isMpeg) source.clock = await clockFix(job, ffmpegPath);
    else {
        const found = await packetTimes(job);
        if (found) {
            const base = picture.time_base;
            const first = Math.round(source.startTime / toNumber(base)); // FFmpeg starts the file at 0
            const times = found.times.map(time => time - first);
            const { fps, lost, safe } = chooseRate(times, base, source.fps);
            Object.assign(source, {
                fps, lost, packets: times.length, times, base,
                maxGap: times.reduce((max, time, i) => Math.max(max, time - (times[i - 1] ?? 0)), 0) * toNumber(base),
                safeTimes: safe && !lost && !found.hidden && Math.abs(source.startTime) < 0.001 && times[0] * toNumber(base) * toNumber(fps) < 0.5,
            });
        }
    }
    return Object.assign(source, parseRate(source.fps));
}

// ─── The chain ──────────────────────────────────────────────────────
/** Options in front of the filters. oneThread: damage in H.264 and newer looks the same only then. */
const inputArgs = (job, source) => [
    ...(source.oneThread ? ['-threads', '1'] : []), ...(source.clock ? source.clock.input : []),
    '-reinit_filter:v', '0', // a new picture size in the middle must not start the numbers again
    ...sourceArgs(job)];

/** Filters that give the pictures their numbers: the first one that comes out is 0. from: see cut-export.js */
const grid = (source, from = 0) => [
    ...(source.clock ? source.clock.video : [`fps=${source.fps}:start_time=${from ? secondsAt(source, from).toFixed(6) : 0}`]),
    `scale=${source.width}:${source.height}`, // does nothing, unless the size changes in the middle
];

/** Outputs that make FFmpeg read the stream that is not used otherwise. */
const readBoth = (source, { picture, sound }, seconds = 0, input = 0) => {
    const limit = seconds ? ['-t', seconds.toFixed(3)] : [];
    return [
        ...(picture || source.isSound ? [] : ['-map', `${input}:V:0`, '-c', 'copy', ...limit, '-f', 'null', '-']),
        ...(sound || !source.hasAudio ? [] : ['-map', `${input}:a:0`, '-c', 'copy', ...limit, '-f', 'null', '-']),
    ];
};

/** First step of the sound: one format, with the times as they are. See cut-sound.js. */
const evenSound = (source, endSeconds = 0) => ['-map', '0:a:0', '-af', [
    source.clock?.audio && `a${skipWrongTimes('select', 0)}`,
    `aresample=${source.sampleRate}`, `aformat=sample_fmts=s16:channel_layouts=${source.layout}`,
    endSeconds && `atrim=end=${endSeconds.toFixed(3)}`,
].filter(Boolean).join(','), '-c:a', 'pcm_s16le', '-f', 'nut'];

/** Second step: fills gaps, so sample n always belongs to second n / sampleRate. */
const countedSound = (source) => `aresample=async=1:first_pts=0${source.clock ? ':min_hard_comp=0.03' : ''}`;

/** First sample of a frame. Always from the frame number, never by adding up lengths. */
const sampleAt = ({ num, den, sampleRate }, frame) => Math.round(frame * den * sampleRate / num);
const secondsAt = ({ num, den }, frame) => frame * den / num;

/** A message about damage. Copied packets of a disc with a restarting clock only look like it. */
const isProblem = (line) => (/\[(error|fatal)\]/.test(line) || /\[warning\] corrupt/.test(line)) && !HARMLESS.test(line) && !/non monotonically increasing dts/.test(line);

let versionText = null;
/** Saved with every edit. Another FFmpeg may count differently, so its version belongs to it. */
async function numberingVersion(ffmpegPath) {
    versionText ??= await new Promise(resolve => execFile(ffmpegPath, ['-version'], { windowsHide: true }, (err, out) => resolve(String(out).match(/^ffmpeg version (\S+)/)?.[1] || 'unknown')));
    return `${NUMBERING}/${versionText}`;
}

module.exports = {
    LOSSLESS_DAMAGE, chooseRate, place, parseRate, describe, inputArgs, grid, readBoth, evenSound, countedSound,
    sampleAt, secondsAt, isProblem, numberingVersion,
};
