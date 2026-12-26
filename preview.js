/**
 * preview.js - What the player shows.
 *
 * Files that Chromium can play are sent as they are. For the rest, FFmpeg converts
 * from the playhead on and streams the result, so nothing is saved to disk. It waits
 * while the player has enough, and stops when the player seeks or closes the file.
 */
const { spawn } = require('child_process');
const os = require('os');
const control = require('./job-control');
const { sourceArgs, clockArgs, skipWrongTimes, outputSize, hasSteadyClock } = require('./ai-upscaler');

const MAX_WIDTH = 1280;
const MAX_HEIGHT = 720;
const SOUND_RATE = 48000;
const PART_SECONDS = 120; // the player asks for the next part before this one ends
const CLOCK_WAIT_MS = 500; // enough for a CD, too short for a long DVD
const TIMELINE_FRAMES = 12;

const VIDEO_CODECS = ['h264', 'vp8', 'vp9', 'av1'];
const AUDIO_CODECS = ['aac', 'mp3', 'opus', 'vorbis', 'flac'];
const PIXEL_FORMATS = ['yuv420p', 'yuvj420p'];
const CONTAINERS = {
    mp4: 'video/mp4', // also MOV, M4A and 3GP
    webm: 'video/webm', // also MKV
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    aac: 'audio/aac',
    flac: 'audio/flac',
};

/** The MIME type if Chromium can play the file as it is, otherwise null. */
function directPlayType({ format, streams }) {
    const container = String(format.format_name).split(',').find(name => CONTAINERS[name]);
    if (!container) return null;

    const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
    const audio = streams.find(s => s.codec_type === 'audio');
    if (video && !(VIDEO_CODECS.includes(video.codec_name) && PIXEL_FORMATS.includes(video.pix_fmt))) return null;
    if (audio && !AUDIO_CODECS.includes(audio.codec_name) && !(container === 'wav' && audio.codec_name.startsWith('pcm_'))) return null;
    return video || audio ? CONTAINERS[container] : null;
}

// How a program ends when Windows does not let it, or one of its DLLs, start
const BLOCKED_EXIT_CODES = [
    0xC0000022, // access denied
    0xC000007B, // a DLL is not valid
    0xC0000135, // a DLL is missing
    0xC0000142, // a DLL could not start
    0xC0000428, // the signature is not accepted
    0xC0E90002, // Smart App Control or another policy
];

/** FFmpeg could not start. The player shows its own message for this. */
function sendBlocked(res) {
    if (res.headersSent) return res.destroy();
    res.status(503).json({ error: 'FFmpeg could not start', blocked: process.platform === 'win32' });
}

/** Start FFmpeg behind everything else, so exports and the app come first. */
function runInBackground(ffmpegPath, args) {
    const proc = spawn(ffmpegPath, ['-v', 'error', '-nostdin', ...args], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const kill = () => proc.kill('SIGKILL');
    const untrack = control.track({}, kill); // stopped when the app quits
    proc.on('error', untrack);
    proc.on('close', untrack);
    try {
        os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch (e) { /* it already ended, or could not start */ }
    return { proc, kill };
}

/** Square pixels, and never larger than 720p. */
function previewSize(source) {
    const { width, height } = outputSize(source, 1, 'source').picture;
    const factor = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height);
    const even = (n) => Math.max(2, Math.round(n * factor / 2) * 2);
    return `${even(width)}:${even(height)}`;
}

/** source is null for a file without video. from is in seconds. */
function streamArgs(job, source, from) {
    const steady = Boolean(source?.steadyClock);
    const start = steady ? from : 0; // time of the first frame inside FFmpeg
    const picture = source ? [
        '-map', '0:V:0', '-vf', [
            steady && skipWrongTimes('select', start),
            `fps=${source.fps}:start_time=${start}`, // repeats frames in gaps
            steady && `setpts=PTS-${start}/TB`,
            `scale=${previewSize(source)}`, 'setsar=1', 'format=yuv420p',
        ].filter(Boolean).join(','),
        '-c:v', 'libx264', '-preset', 'ultrafast', '-profile:v', 'baseline', '-crf', '24',
        '-force_key_frames', 'expr:gte(t,n_forced)',
    ] : [];
    const sound = ['-map', '0:a:0?', '-af', [
        // FFmpeg starts these filters again after a damaged packet, so any time in this part can be the first
        steady && `a${skipWrongTimes('select', start + PART_SECONDS)}`,
        `aresample=${SOUND_RATE}:async=1`, // fills gaps
        steady && `asetpts=PTS-${start}/TB`,
    ].filter(Boolean).join(','), '-c:a', 'aac', '-b:a', '128k', '-ac', '2'];

    return [
        ...(source ? clockArgs(source) : []), ...(from ? ['-ss', from.toFixed(3)] : []), ...sourceArgs(job),
        ...picture, ...sound, '-t', `${PART_SECONDS}`,
        '-movflags', source ? 'frag_keyframe+empty_moov+default_base_moof' : 'empty_moov+default_base_moof',
        ...(source ? [] : ['-frag_duration', '1000000']),
        '-f', 'mp4', 'pipe:1',
    ];
}

/**
 * Discs can have wrong times. The check reads the whole file, so the first stream
 * starts without it, and only a seek waits for the result.
 */
async function checkClock(job, source, from) {
    if (!source?.isMpeg) return;
    source.clockCheck ??= hasSteadyClock(job.inputPath, source).then((steady) => {
        source.steadyClock = steady;
        source.clockChecked = true;
    });
    if (from) await Promise.race([source.clockCheck, new Promise(resolve => setTimeout(resolve, CLOCK_WAIT_MS))]);
}

/** Send the video from a time on. There is one stream per file: a new one ends the old one. */
async function sendPreview(job, source, from, ffmpegPath, res) {
    await checkClock(job, source, from);
    if (res.closed) return;
    job.stopPreview?.();
    let started;
    try {
        started = runInBackground(ffmpegPath, streamArgs(job, source, from));
    } catch (err) { // Node throws some errors and reports others with an event
        console.error('[Preview] FFmpeg could not start:', err.message);
        return sendBlocked(res);
    }
    const { proc, kill } = started;
    job.stopPreview = kill;
    res.on('close', kill); // the player went away
    proc.on('error', (err) => {
        console.error('[Preview] FFmpeg could not start:', err.message);
        sendBlocked(res);
    });
    proc.on('close', (code) => {
        if (!res.headersSent && BLOCKED_EXIT_CODES.includes(code)) sendBlocked(res);
        else res.end();
    });
    res.set('Cache-Control', 'no-store');
    res.type('video/mp4');
    proc.stdout.pipe(res, { end: false }); // the exit code decides how it ends
}

const NEAREST_KEY = ['-skip_frame', 'nokey', '-noaccurate_seek']; // much faster, but the picture can be from seconds earlier

/** One small JPEG, or null where nothing can be read. onStart gets a function that stops it. */
function smallPicture(ffmpegPath, seekArgs, input, { shape, filters = [] }, onStart) {
    const { proc, kill } = runInBackground(ffmpegPath, [
        '-threads', '1', ...seekArgs, ...input,
        // passthrough: the nearest key frame can be seconds earlier, and FFmpeg would drop it as too old
        '-map', '0:V:0', '-frames:v', '1', '-fps_mode', 'passthrough', '-vf', [...filters, `scale=${Math.max(2, Math.round(54 * shape) * 2)}:108`, 'setsar=1'].join(','),
        '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1']);
    onStart(kill);
    return new Promise((resolve) => {
        const parts = [];
        proc.stdout.on('data', part => parts.push(part));
        proc.on('error', () => resolve(null));
        proc.on('close', code => resolve(code === 0 && parts.length ? Buffer.concat(parts) : null));
    });
}

/** One of the pictures for a file that is not ready for editing. */
function timelineFrame(job, source, index, ffmpegPath, onStart) {
    const at = source.duration * (index + 0.5) / TIMELINE_FRAMES;
    return smallPicture(ffmpegPath, [...NEAREST_KEY, '-ss', at.toFixed(3)], sourceArgs(job), source, onStart);
}

/** A numbered frame of the file that the player shows while editing. source: { shape, filters: before the resize }. nearest: the key frame before it is good enough. */
function editPicture(file, source, seconds, nearest, ffmpegPath, onStart) {
    return smallPicture(ffmpegPath, [...(nearest ? NEAREST_KEY : []), '-ss', Math.max(0, seconds).toFixed(6)], ['-i', file], source, onStart);
}

const WAVE_RATE = 8000;
const WAVE_PER_SECOND = 100;

/** How loud a file is: one byte for each 1/100 second. Resolves to null if it cannot be read. */
function soundWave(file, ffmpegPath, onStart) {
    const { proc, kill } = runInBackground(ffmpegPath, ['-i', file, '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', `${WAVE_RATE}`, '-f', 's16le', 'pipe:1']);
    onStart(kill);
    const samplesPerByte = WAVE_RATE / WAVE_PER_SECOND;
    const parts = [];
    let rest = Buffer.alloc(0);
    proc.stdout.on('data', (data) => {
        const all = Buffer.concat([rest, data]);
        const count = Math.floor(all.length / 2 / samplesPerByte);
        const part = Buffer.alloc(count);
        for (let i = 0; i < count; i++) {
            let loudest = 0;
            for (let s = i * samplesPerByte; s < (i + 1) * samplesPerByte; s++) loudest = Math.max(loudest, Math.abs(all.readInt16LE(s * 2)));
            part[i] = Math.min(255, Math.ceil(loudest / 128));
        }
        parts.push(part);
        rest = all.subarray(count * samplesPerByte * 2);
    });
    return new Promise((resolve) => {
        proc.on('error', () => resolve(null));
        proc.on('close', code => resolve(code === 0 ? Buffer.concat(parts) : null));
    });
}

module.exports = { TIMELINE_FRAMES, directPlayType, sendPreview, timelineFrame, editPicture, soundWave, streamArgs, previewSize };
