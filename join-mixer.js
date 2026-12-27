/**
 * join-mixer.js - Makes what is seen between two clips: dissolve, slide and fade to black.
 *
 * The clips are read, cleaned and enlarged one after the other, exactly as with plain cuts. Their finished pictures come
 * through here, before the layers are drawn on them. Where two clips overlap, the last pictures of the first one wait
 * until those of the second one arrive: a few in memory, many on the disk. So nothing has to be read twice at the same
 * time, and it works the same way with the AI. What is mixed is decided by blendAt() in public/project.js.
 */
const fs = require('fs');
const path = require('path');
const project = require('./public/project');
const control = require('./job-control');
const { freeSpace, gigabytes } = require('./storage');

const limits = { memoryBytes: 64e6, reserveBytes: 2e9 }; // changed by the tests

// ─── Pictures in a pipe ─────────────────────────────────────────────
/**
 * Returns take(bytes): the next bytes of a stream, or null at its end. Fewer than wanted if it ends in the middle.
 * It listens all the time. A new listener would be called at once for a part of a picture, and Node would
 * be too busy with that to read the rest.
 */
function takeFrom(stream) {
    let wake = () => {};
    for (const name of ['readable', 'end', 'close', 'error']) stream.on(name, () => wake());
    return async (bytes) => {
        for (;;) {
            const more = new Promise((resolve) => { wake = resolve; });
            const data = stream.read(bytes);
            if (data) return data;
            if (stream.readableEnded || stream.destroyed) return null;
            await more;
        }
    };
}

/** Write a picture. Resolves to false if the encoder has ended. */
async function send(writer, picture) {
    const { stdin } = writer.proc;
    if (!stdin.write(picture)) await Promise.race([new Promise(resolve => stdin.once('drain', resolve)), writer.done]);
    return writer.proc.exitCode === null && !stdin.destroyed;
}

/**
 * Take the pictures of the clips from a stream, mix them, draw on them, and send them to the encoder. Resolves to the number that arrived.
 * mixer: see createMixer(), or null. draw(picture): changes it, or null.
 */
async function pump(job, stream, writer, frameBytes, { mixer = null, draw = null }) {
    const take = takeFrom(stream);
    for (let count = 0; ; count++) {
        const arrived = await take(frameBytes);
        control.throwIfCancelled(job);
        if (!arrived) return count;
        if (arrived.length !== frameBytes) throw new Error(`Reading the video failed: ${arrived.length} of ${frameBytes} bytes were found.`);
        const picture = mixer ? await mixer.next(arrived) : arrived;
        if (!picture) continue; // it waits for the next clip
        await draw?.(picture);
        if (!await send(writer, picture)) return count;
    }
}

// ─── Joins ──────────────────────────────────────────────────────────
/** The joins of placedParts(), counted in the pictures that arrive: [{ kind, side, length, overlap, at: the first picture that belongs to it }] */
function mixesOf(parts) {
    let arrived = 0;
    return parts.flatMap(({ join, length }) => {
        const at = arrived;
        arrived += length;
        return join ? [{ ...join, at: at - join.side }] : [];
    });
}

/** size: of the pictures, which are yuv420p with the usual range. mixes: see mixesOf(). */
function createMixer({ width, height }, mixes, dir) {
    const [luma, wide, high] = [width * height, Math.ceil(width / 2), Math.ceil(height / 2)];
    const planes = [[0, width, height, 16], [luma, wide, high, 128], [luma + wide * high, wide, high, 128]]; // [first byte, width, height, black]
    const frameBytes = luma + 2 * wide * high;
    const waiting = Math.max(0, ...mixes.map(({ overlap }) => overlap * frameBytes));
    const isOnDisk = waiting > limits.memoryBytes;
    const left = [...mixes];
    let kept = [];
    let file = null;
    let arrived = 0;

    async function keep(picture, i) {
        if (!isOnDisk) return void (kept[i] = picture);
        if (!file) {
            await fs.promises.mkdir(dir, { recursive: true });
            file = await fs.promises.open(path.join(dir, 'join.yuv'), 'w+');
        }
        for (let done = 0; done < frameBytes;) done += (await file.write(picture, done, frameBytes - done, i * frameBytes + done)).bytesWritten;
    }

    async function giveBack(i) {
        if (!isOnDisk) return kept[i];
        const picture = Buffer.allocUnsafe(frameBytes);
        for (let done = 0; done < frameBytes;) {
            const { bytesRead } = await file.read(picture, done, frameBytes - done, i * frameBytes + done);
            if (!bytesRead) throw new Error('The saved pictures of a join are not complete.');
            done += bytesRead;
        }
        return picture;
    }

    function dissolve(first, second, share) {
        const part = Math.round(share * 65536);
        const rest = 65536 - part;
        for (let i = 0; i < frameBytes; i++) second[i] = (first[i] * rest + second[i] * part + 32768) >>> 16;
        return second;
    }

    function slide(first, second, shift) {
        const picture = Buffer.allocUnsafe(frameBytes);
        for (const [from, across, down] of planes) {
            const moved = across === width ? shift : shift / 2;
            for (let row = from; row < from + across * down; row += across) {
                first.copy(picture, row, row + moved, row + across);
                second.copy(picture, row + across - moved, row, row + moved);
            }
        }
        return picture;
    }

    function darken(picture, light) {
        for (const [from, across, down, black] of planes) {
            const table = Uint8Array.from({ length: 256 }, (_, value) => Math.round(black + (value - black) * light));
            for (let i = from; i < from + across * down; i++) picture[i] = table[picture[i]];
        }
        return picture;
    }

    const mixer = {
        frameBytes,
        /** Without any layers. */
        pump: (job, stream, writer) => pump(job, stream, writer, frameBytes, { mixer }),
        /** Say it before the export begins if the disk is too full. */
        check() {
            if (!isOnDisk || freeSpace(dir) >= waiting + limits.reserveBytes) return;
            throw new Error(`There is too little free space for what happens between the clips. It needs ${gigabytes(waiting + limits.reserveBytes)} in ${dir} until the export is done. Free some space, or make the joins shorter.`);
        },
        /** The next picture that arrives. Resolves to the next one of the result, or null if it has to wait. */
        async next(picture) {
            const n = arrived++;
            const [mix] = left;
            if (!mix || n < mix.at) return picture;
            const place = n - mix.at;
            if (place === 2 * mix.side - 1) left.shift();
            if (!mix.overlap) return darken(picture, project.blendAt(mix, place).light);
            if (place < mix.side) return keep(picture, place).then(() => null);
            const first = await giveBack(place - mix.side);
            if (!left.includes(mix)) kept = [];
            const { share, shift } = project.blendAt(mix, place - mix.side, width);
            return mix.kind === 'dissolve' ? dissolve(first, picture, share) : slide(first, picture, shift);
        },
        async close() {
            const old = file;
            file = null;
            kept = [];
            await old?.close();
            fs.rmSync(path.join(dir, 'join.yuv'), { force: true });
        },
    };
    return mixer;
}

module.exports = { takeFrom, send, pump, mixesOf, createMixer, limits };
