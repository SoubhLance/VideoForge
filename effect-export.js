/**
 * effect-export.js - The filters of FFmpeg for the effects of a clip. What they do is decided in public/effects.js.
 *
 * fx: see active() in effects.js. Steady comes before everything else, on the whole picture. Its list has one line for each
 * picture that is really kept, so cuts can never shift it. The other effects work on what the crop leaves.
 */
const fs = require('fs');
const path = require('path');
const effects = require('./public/effects');

/** A path inside the text of a filter graph. */
const quoted = (file) => `'${file.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "'\\\\\\''")}'`;

/**
 * Filters that hold a clip still, or none. clips: [{ in, out }] in the order in which their pictures arrive. studies: of
 * the file.
 */
function steadyFilters({ fx } = {}, studies, clips, dir) {
    if (!fx?.steady) return [];
    const { in: from, out, strength } = fx.steady;
    const study = (studies || []).find(one => one.kind === 'steady' && one.in === from && one.out === out);
    if (!study) throw new Error('What Steady needs for a clip is missing. Press Study again for it.');
    const lines = [];
    for (const clip of clips) for (let frame = clip.in; frame < clip.out; frame++) {
        const { x, y, angle } = effects.steadyAt(study, strength, frame);
        lines.push(`${lines.length} ${x.toFixed(4)} ${y.toFixed(4)} ${angle.toFixed(7)} 0 0`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'steady.txt');
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const { zoom } = effects.steady(study, strength);
    return [`vidstabtransform=input=${quoted(file)}:relative=0:smoothing=0:optzoom=0:zoom=${((1 - zoom) * 100).toFixed(3)}:interpol=bicubic`];
}

let labels = 0;
/**
 * Filters for the colours, the sharpness and the lines of the old tape, or none. They leave RGB. matrix: of the
 * pictures, null if they are RGB already. inside: the program runs in dir, so no path is needed.
 */
function colourFilters({ fx } = {}, dir, { matrix = null, inside = false } = {}) {
    if (!fx) return [];
    const { hasColours, sharpnessOf, linesOf, cubeOf, LINES } = effects;
    const sharpness = sharpnessOf(fx);
    const dark = linesOf(fx);
    if (!hasColours(fx) && !sharpness) return [];
    const filters = [...(matrix ? [`scale=in_color_matrix=${matrix}:flags=bicubic+accurate_rnd+full_chroma_int`] : []), 'format=gbrp'];
    if (hasColours(fx)) {
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, 'colours.cube');
        fs.writeFileSync(file, cubeOf(fx));
        filters.push(`lut3d=file=${inside ? 'colours.cube' : quoted(file)}:interp=tetrahedral`);
    }
    if (sharpness) {
        const [corner, side, middle] = [-1, -2, 12].map(weight => Math.round(weight * sharpness * 100));
        const matrixOf = [corner, side, corner, side, 1600 + middle, side, corner, side, corner].join(' ');
        filters.push(`convolution=${[0, 1, 2].map(k => `${k}m='${matrixOf}':${k}rdiv=1/1600`).join(':')}`);
    }
    if (dark) {
        // One picture with the lines, which stays until the end. It gets the size of the video from the video itself
        const [a, b, c] = 'abc'.split('').map(letter => `tape${letter}${labels}`);
        labels++;
        const row = `255*(1-${dark}*(0.5-0.5*cos(2*PI*${LINES}*(Y+0.5)/H)))`;
        filters.push(`split[${a}][${b}];[${b}]trim=end_frame=1,geq=r='${row}':g='${row}':b='${row}',setpts=PTS-1/TB[${c}];[${a}][${c}]blend=all_mode=multiply`);
    }
    return filters;
}

module.exports = { steadyFilters, colourFilters, quoted };
