/**
 * effect-study.js - Looks at a whole clip before an effect can work: its colours, or how the camera moved.
 *
 * It reads what the player shows, which can be a smaller copy, and never changes a file. What it finds is a few numbers
 * for the colours, and three for every frame for the movement. See studies in public/project.js.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const effects = require('./public/effects');
const { quoted } = require('./effect-export');

const PLACES = 48;    // pictures of a clip that say what its colours are
const AT_ONCE = 4;
const SMALL = 96;     // width of these pictures

/** Start FFmpeg. Resolves to { code, data, error }. */
function start(ffmpegPath, args, onStart, { cwd, onText = () => {} } = {}) {
    const proc = spawn(ffmpegPath, ['-hide_banner', '-nostdin', '-y', ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, cwd });
    onStart(proc);
    return new Promise((resolve) => {
        const parts = [];
        let error = '';
        proc.stdout.on('data', (part) => { parts.push(part); onText(part); });
        proc.stderr.on('data', (part) => { error = (error + part).slice(-4000); });
        proc.on('error', err => resolve({ code: 1, data: Buffer.alloc(0), error: err.message }));
        proc.on('close', code => resolve({ code, data: Buffer.concat(parts), error: error.trim().split(/\r?\n/).pop() }));
    });
}

/** Where to look: frames spread over the clip, but none that is damaged. damaged: [{ from, to }] in seconds. */
function placesOf({ in: from, out, num, den, damaged = [] }) {
    const count = Math.min(PLACES, out - from);
    const isGood = (frame) => damaged.every(part => frame * den / num > part.to + 0.2 || frame * den / num < part.from - 0.2);
    return Array.from({ length: count }, (_, i) => from + Math.floor((i + 0.5) * (out - from) / count)).filter(isGood);
}

/**
 * The colours of a clip, see studyColours() in effects.js. clip: { ffmpegPath, file: what the player shows, source: size and matrix of the original,
 * num and den: its rate, in, out, damaged }. onProgress(0 to 100).
 */
async function studyFix({ ffmpegPath, file, source, in: from, out, ...rest }, onStart, onProgress) {
    const { num, den } = rest;
    const width = SMALL;
    const height = Math.max(16, Math.min(240, 2 * Math.round(SMALL * source.height / source.width / 2)));
    const places = placesOf({ in: from, out, ...rest });
    const frames = new Array(places.length).fill(null);
    let [next, done] = [0, 0];
    const work = async () => {
        while (next < places.length) {
            const i = next++;
            const { data } = await start(ffmpegPath, ['-v', 'error', '-threads', '1', '-ss', Math.max(0, (places[i] - 0.4) * den / num).toFixed(6), '-i', file, '-map', '0:V:0', '-frames:v', '1',
                '-vf', `scale=${width}:${height}:flags=area:in_color_matrix=${source.matrix},format=rgb24`, '-f', 'rawvideo', 'pipe:1'], onStart);
            if (data.length === width * height * 3) frames[i] = data;
            onProgress(100 * ++done / places.length);
        }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, work));
    const read = frames.filter(Boolean);
    if (places.length && !read.length) throw new Error('No picture of this clip could be read.');
    return { kind: 'fix', in: from, out, ...effects.studyColours(read, width, height) };
}

/** How the camera moved from each frame to the next. dir: an empty folder for its lists. */
async function studySteady({ ffmpegPath, file, source, num, den, in: from, out, dir }, onStart, onProgress) {
    const total = out - from;
    fs.mkdirSync(dir, { recursive: true });
    const seen = await start(ffmpegPath, ['-v', 'error', '-ss', Math.max(0, (from - 0.4) * den / num).toFixed(6), '-i', file, '-map', '0:V:0', '-an', '-frames:v', `${total}`,
        '-vf', `fps=${num}/${den}:start_time=0,format=yuv420p,vidstabdetect=shakiness=6:accuracy=12:result=moves.trf`, '-progress', 'pipe:1', '-f', 'null', '-'], onStart, {
        cwd: dir, onText: (text) => { const n = String(text).match(/frame=\s*(\d+)/g)?.at(-1)?.match(/\d+/)[0]; if (n) onProgress(Math.min(99, 100 * n / total)); },
    });
    if (seen.code !== 0) throw new Error(`The movement could not be read: ${seen.error || `exit code ${seen.code}`}`);
    // Only another filter can read that list. One empty picture makes it write all of the movements as text.
    const probe = await start(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:V:0', '-frames:v', '1', '-vf', `format=yuv420p,vidstabtransform=input=${quoted('moves.trf')}:debug=1`, '-f', 'null', '-'], onStart, { cwd: dir });
    const list = path.join(dir, 'global_motions.trf');
    if (probe.code !== 0 || !fs.existsSync(list)) throw new Error(`The movement could not be read: ${probe.error || `exit code ${probe.code}`}`);
    const lines = fs.readFileSync(list, 'utf8').split('\n').filter(line => line && !line.startsWith('#')).map(line => line.trim().split(/\s+/).map(Number));
    const size = await sizeOf(ffmpegPath, file, onStart);
    const [across, down] = [source.width / size.width, source.height / size.height];
    // A picture that cannot be read, or the end of the file, is no movement
    const moves = Array.from({ length: total }, (_, i) => { const [, x, y, angle] = lines[i] || []; return [x, y, angle].every(Number.isFinite) ? [x * across, y * down, angle] : [0, 0, 0]; });
    if (!lines.length) throw new Error('No picture of this clip could be read.');
    return { kind: 'steady', in: from, out, path: effects.packMoves(moves), width: source.width, height: source.height, fps: num / den };
}

/** Width and height of the pictures in a file, as FFmpeg gives them. */
async function sizeOf(ffmpegPath, file, onStart) {
    const { data } = await start(ffmpegPath, ['-v', 'error', '-i', file, '-map', '0:V:0', '-frames:v', '1', '-c:v', 'pgm', '-pix_fmt', 'gray', '-f', 'image2pipe', 'pipe:1'], onStart);
    const [, width, height] = data.subarray(0, 40).toString('latin1').match(/^P5\s+(\d+)\s+(\d+)/) || [];
    if (!width) throw new Error('No picture of this clip could be read.');
    return { width: Number(width), height: Number(height) };
}

const STUDIES = { fix: studyFix, steady: studySteady };
/** Study a clip for an effect. Resolves to what effects.js calls a study. onStart(proc): to stop it. */
const study = (kind, clip, onStart = () => {}, onProgress = () => {}) => STUDIES[kind](clip, onStart, onProgress);

module.exports = { study, placesOf, KINDS: Object.keys(STUDIES) };
