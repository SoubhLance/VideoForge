/** Makes videos that show their frame number as blocks and beep each second, and reads them back. */
const { spawn, spawnSync, execFileSync } = require('child_process');
const fs = require('fs');

const [W, H, COLUMNS, ROWS] = [352, 288, 8, 3];
const [BLOCK_W, BLOCK_H, RATE] = [W / COLUMNS, H / ROWS, 48000];
const code = (n) => n * 64 + ((n * 37 + (n >> 6) * 11 + 21) & 63); // 18 bits and a checksum

function draw(n) {
    const picture = Buffer.alloc(W * H * 3 / 2, 128);
    const value = code(n);
    for (let bit = 0; bit < COLUMNS * ROWS; bit++) {
        const x = (bit % COLUMNS) * BLOCK_W;
        const y = Math.floor(bit / COLUMNS) * BLOCK_H;
        const colour = Math.floor(value / 2 ** bit) & 1 ? 225 : 25;
        for (let row = 0; row < BLOCK_H; row++) picture.fill(colour, (y + row) * W + x, (y + row) * W + x + BLOCK_W);
    }
    return picture;
}

/** The number in a grey picture, or null if it cannot be read. */
function read(data, offset) {
    let value = 0;
    for (let bit = 0; bit < COLUMNS * ROWS; bit++) {
        const x = (bit % COLUMNS) * BLOCK_W + 14;
        const y = Math.floor(bit / COLUMNS) * BLOCK_H + 40;
        let sum = 0;
        for (let row = 0; row < 16; row++) for (let i = 0; i < 16; i++) sum += data[offset + (y + row) * W + x + i];
        if (sum / 256 > 125) value += 2 ** bit;
    }
    const n = Math.floor(value / 64);
    return code(n) === value ? n : null;
}

/** 0.1 seconds of sound at each whole second. The pitch says which second. */
function beepTrack(from, to) {
    const out = Buffer.alloc((to - from) * 2);
    for (let i = from; i < to; i++) {
        const second = Math.floor(i / RATE);
        const inside = i - second * RATE;
        if (inside < RATE / 10) out.writeInt16LE(Math.round(9000 * Math.sin(2 * Math.PI * (500 + 50 * (second % 40)) * inside / RATE)), (i - from) * 2);
    }
    return out;
}

/** Frames first to last - 1 of an endless video. rate: [30000, 1001] */
async function makeClip(file, first, last, [num, den], args, { sound = true } = {}) {
    const track = `${file}.s16`;
    if (sound) fs.writeFileSync(track, beepTrack(Math.round(first * den * RATE / num), Math.round(last * den * RATE / num)));
    const proc = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${W}x${H}`, '-r', `${num}/${den}`, '-i', 'pipe:0',
        ...(sound ? ['-f', 's16le', '-ar', `${RATE}`, '-ac', '1', '-i', track, '-map', '0:v', '-map', '1:a'] : []), ...args, file], { stdio: ['pipe', 'inherit', 'inherit'] });
    for (let n = first; n < last; n++) if (!proc.stdin.write(draw(n))) await new Promise(resolve => proc.stdin.once('drain', resolve));
    proc.stdin.end();
    const exitCode = await new Promise(resolve => proc.on('close', resolve));
    if (sound) fs.rmSync(track);
    if (exitCode) throw new Error(`Making ${file} failed`);
    return file;
}

const VCD = ['-c:v', 'mpeg1video', '-b:v', '1150k', '-g', '15', '-bf', '2', '-c:a', 'mp2', '-ar', '44100', '-ac', '2', '-f', 'vcd'];
const DVD = ['-c:v', 'mpeg2video', '-b:v', '3000k', '-g', '15', '-bf', '2', '-c:a', 'ac3', '-ac', '2', '-f', 'dvd'];

/** Two recordings behind each other, so the clock starts again in the middle, like on many discs. */
async function makeRestartingDisc(file, middle, last, rate, args) {
    const parts = [await makeClip(`${file}.1`, 0, middle, rate, args), await makeClip(`${file}.2`, middle, last, rate, args)];
    fs.writeFileSync(file, Buffer.concat(parts.map(part => fs.readFileSync(part))));
    parts.forEach(part => fs.rmSync(part));
    return file;
}

/**
 * The numbers of all frames in a file, in order. fps: what is shown at a steady rate, as in the player.
 * crop: the part of the picture that has them, "width:height:x:y".
 */
function readFrames(file, fps, crop) {
    const { stdout } = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:V:0', '-fps_mode', 'passthrough', '-vf', `${fps ? `fps=${fps}:start_time=0,` : ''}${crop ? `crop=${crop},` : ''}scale=${W}:${H}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 2 ** 31 });
    return Array.from({ length: stdout.length / (W * H) }, (_, i) => read(stdout, i * W * H));
}

/** Whole beeps in a file: [{ at: seconds, second }] */
function readBeeps(file) {
    const { stdout } = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', `${RATE}`, '-f', 's16le', '-'], { maxBuffer: 2 ** 31 });
    const sample = (i) => stdout.readInt16LE(i * 2);
    const beeps = [];
    for (let i = 0; i < stdout.length >> 1; i++) {
        if (Math.abs(sample(i)) < 1500) continue;
        let end = i;
        for (let k = i, quiet = 0; k < stdout.length >> 1 && quiet < 200; k++) {
            if (Math.abs(sample(k)) > 1500) { end = k; quiet = 0; } else quiet++;
        }
        const ups = [];
        for (let k = i + 1; k <= end; k++) if (sample(k - 1) < 0 && sample(k) >= 0) ups.push(k);
        const pitch = (ups.length - 1) * RATE / (ups.at(-1) - ups[0]);
        if (end - i > RATE * 0.08) beeps.push({ at: i / RATE, second: Math.round((pitch - 500) / 50) });
        i = end + 200;
    }
    return beeps;
}

/** A checksum of every picture as it is shown. */
const pictureSums = (file) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:V:0', '-f', 'framemd5', '-'], { encoding: 'utf8', maxBuffer: 2 ** 28 })
    .split('\n').filter(line => line && line[0] !== '#').map(line => line.split(',').pop().trim());

module.exports = { VCD, DVD, makeClip, makeRestartingDisc, readFrames, readBeeps, pictureSums };
