/**
 * blur.js - Blur boxes in the export.
 *
 * A box is averaged to a few large blocks, and these are made soft. Where it is and how many blocks it has is only
 * decided in placeBlur() in public/project.js, for the player too, and it is always rounded outwards. It is done on
 * the finished picture, after the AI, so the AI never brings anything back.
 *
 * If only texts, shapes and blur boxes lie on the video, FFmpeg does it with filters. Else the pictures come through
 * layer-export.js one at a time, and blurInto() does the same in them.
 */
const BIGGEST = 8; // FFmpeg averages in two steps, because one of more than about 250 pixels is not exact

/** For FFmpeg: from [under] to a picture with the box hidden. place: see placeBlur(). name: of the parts. mask: number of an input, if the box is turned. */
function blurFilters({ left, top, width, height, columns, rows }, { from, name, enable, mask = null }) {
    const average = [Math.min(width, columns * BIGGEST), Math.min(height, rows * BIGGEST)];
    return [
        `[${from}]split[${name}a][${name}b]`,
        `[${name}b]crop=${width}:${height}:${left}:${top}:exact=1,format=yuv444p,scale=${average.join(':')}:flags=area+accurate_rnd,scale=${columns}:${rows}:flags=area+accurate_rnd,scale=${width}:${height}:flags=bilinear+accurate_rnd,setsar=1,format=yuv420p${mask === null ? '' : `[${name}c]`}`,
        ...(mask === null ? [] : [`[${name}c][${mask}:v:0]alphamerge`]),
    ].join(';') + `[${name}d];[${name}a][${name}d]overlay=${left}:${top}:eval=init:format=yuv420:enable='${enable}'`;
}

/** Which pixels of a turned box are hidden, as a picture for FFmpeg: 255 or 0. */
function maskOf({ left, top, width, height, covers }) {
    const mask = Buffer.alloc(width * height);
    for (let row = 0; row < height; row++) for (let column = 0; column < width; column++) if (covers(left + column, top + row)) mask[row * width + column] = 255;
    return mask;
}

/** Hide a box in one plane. size: pixels of the frame for one of the plane. */
function blurPlane(data, at, line, { left, top, width, height, columns, rows, covers }, size) {
    const [fromX, fromY] = [left / size, top / size];
    const [wide, high] = [Math.ceil(width / size), Math.ceil(height / size)];
    const [sums, counts] = [new Float64Array(columns * rows), new Uint32Array(columns * rows)];
    const cell = (i, count, length) => Math.min(count - 1, Math.floor((i + 0.5) * count / length));
    const across = Int32Array.from({ length: wide }, (_, x) => cell(x, columns, wide));
    for (let y = 0; y < high; y++) {
        const row = cell(y, rows, high) * columns;
        const start = at + (fromY + y) * line + fromX;
        for (let x = 0; x < wide; x++) {
            sums[row + across[x]] += data[start + x];
            counts[row + across[x]]++;
        }
    }
    // A small box can have fewer pixels here than blocks: those take the average of the block beside them
    const average = Array.from(sums, (sum, i) => sum / counts[i]);
    for (let i = 0; i < average.length; i++) if (!counts[i]) average[i] = average[i % columns ? i - 1 : i - columns];
    const between = (i, count, length) => {
        const place = Math.max(0, Math.min(count - 1, (i + 0.5) * count / length - 0.5));
        const first = Math.min(Math.floor(place), Math.max(0, count - 2));
        return [first, Math.min(count - 1, first + 1), place - first];
    };
    const places = Array.from({ length: wide }, (_, x) => between(x, columns, wide));
    for (let y = 0; y < high; y++) {
        const [up, down, part] = between(y, rows, high);
        const line1 = Array.from({ length: columns }, (_, i) => average[up * columns + i] * (1 - part) + average[down * columns + i] * part);
        const start = at + (fromY + y) * line + fromX;
        for (let x = 0; x < wide; x++) {
            if (covers && !covers(left + x * size + (size - 1) / 2, top + y * size + (size - 1) / 2)) continue;
            const [one, other, more] = places[x];
            data[start + x] = Math.round(line1[one] * (1 - more) + line1[other] * more);
        }
    }
}

/** Hide a box in a yuv420p picture. */
function blurInto(data, { width, height }, place) {
    const size = width * height;
    blurPlane(data, 0, width, place, 1);
    for (const plane of [0, 1]) blurPlane(data, size + plane * size / 4, width / 2, place, 2);
}

module.exports = { blurFilters, maskOf, blurInto };
