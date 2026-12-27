/**
 * effects.js - What the effects of a clip do, for the player and the export.
 *
 * An effect is { kind, on, ... } with the settings of KINDS. Those that need a study also have in and out: the part of
 * the file that was looked at. What a study found belongs to the file, see studies in project.js, so every clip of it,
 * a split, undo and a saved project use the same numbers.
 *
 * All colour effects of a clip become one table: 33 steps of red, green and blue. FFmpeg and the graphics card
 * read the same table in the same way, so both show the same colours. The numbers never change inside a clip.
 *
 * The order is always the same, whatever was added first: Steady, crop, AI, colours, sharpen, lines of the old tape.
 */
const VideoForgeEffects = (() => {
    const STRENGTH = { strength: [0, 100] };
    /** group: the tab. values: [smallest, largest], and add: what a new one has. study: it looks at the whole clip first. look: a clip has only one. */
    const KINDS = {
        fix: { name: 'Fix faded colours', group: 'repair', about: 'One gentle correction for the whole clip', study: true, values: STRENGTH, add: { strength: 70 } },
        light: {
            name: 'Light and colour', group: 'repair', about: 'Light, contrast, warmth',
            values: { brightness: [-100, 100], contrast: [-100, 100], warmth: [-100, 100] }, add: { brightness: 12, contrast: 10, warmth: 15 },
        },
        sharp: { name: 'Sharpen', group: 'repair', about: 'Crisper edges', values: STRENGTH, add: { strength: 40 } },
        steady: { name: 'Steady', group: 'repair', about: 'Calms a shaky video', study: true, values: STRENGTH, add: { strength: 50 } },
        warm: { name: 'Warm film', group: 'looks', about: 'Soft golden light', look: true, values: STRENGTH, add: { strength: 60 } },
        bw: { name: 'Black and white', group: 'looks', about: 'Deep and clean', look: true, values: STRENGTH, add: { strength: 100 } },
        sepia: { name: 'Sepia', group: 'looks', about: 'Old photo brown', look: true, values: STRENGTH, add: { strength: 80 } },
        tape: { name: 'Old tape', group: 'looks', about: 'Lines and pale colour', look: true, values: STRENGTH, add: { strength: 60 } },
    };
    const SIZE = 33;       // steps of the table
    const LINES = 72;      // of the old tape, from the top to the bottom of the picture
    const STEP = 32;       // parts of a pixel that a movement is saved with
    const TURN = 20000;    // the same for an angle

    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const light = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
    const step = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

    // ─── What an effect is ──────────────────────────────────────────
    const make = (kind, range) => ({ kind, on: true, ...KINDS[kind].add, ...(KINDS[kind].study ? { in: range.in, out: range.out } : {}) });

    /** Why a list of effects is not valid, or null. */
    function problemOf(effects) {
        if (!Array.isArray(effects) || effects.length > Object.keys(KINDS).length) return 'The effects of a clip are not valid.';
        const kinds = effects.map(effect => effect?.kind);
        for (const effect of effects) {
            const known = typeof effect?.kind === 'string' && Object.hasOwn(KINDS, effect.kind) && KINDS[effect.kind];
            if (!known) return `This version does not know the effect ${String(effect?.kind).slice(0, 40)}.`;
            const keys = ['kind', 'on', ...Object.keys(known.values), ...(known.study ? ['in', 'out'] : [])];
            const isRight = Object.keys(effect).length === keys.length && keys.every(key => key in effect) && typeof effect.on === 'boolean'
                && Object.entries(known.values).every(([key, [least, most]]) => Number.isFinite(effect[key]) && effect[key] >= least && effect[key] <= most)
                && (!known.study || (Number.isInteger(effect.in) && Number.isInteger(effect.out) && effect.in >= 0 && effect.out > effect.in));
            if (!isRight) return `The effect ${known.name} is not valid.`;
        }
        if (new Set(kinds).size !== kinds.length || kinds.filter(kind => KINDS[kind].look).length > 1) return 'A clip has an effect twice.';
        return null;
    }

    /** What a study found: { kind, in, out, ... }. Why it is not valid, or null. */
    function problemOfStudy(study) {
        const isRange = Number.isInteger(study?.in) && Number.isInteger(study?.out) && study.in >= 0 && study.out > study.in;
        const isColour = (list, least, most) => Array.isArray(list) && list.length === 3 && list.every(value => Number.isFinite(value) && value >= least && value <= most);
        const isFix = () => ['faded', 'healthy', 'little'].includes(study.found) && isColour(study.low, 0, 0.5) && isColour(study.gain, 0.5, 3) && Number.isFinite(study.colour) && study.colour >= 1 && study.colour <= 2;
        const isSteady = () => typeof study.path === 'string' && study.path.length === 8 * (study.out - study.in) && /^[A-Za-z0-9+/]*$/.test(study.path) && study.width > 0 && study.height > 0 && study.fps > 0;
        const keys = { fix: 'kind in out found low gain colour', steady: 'kind in out path width height fps' }[study?.kind]?.split(' ');
        const isRight = isRange && keys && Object.keys(study).length === keys.length && keys.every(key => key in study) && (study.kind === 'fix' ? isFix() : isSteady());
        return isRight ? null : 'What was found out about a video is not valid.';
    }

    const studyOf = (effect, studies = []) => studies.find(one => one.kind === effect.kind && one.in === effect.in && one.out === effect.out) || null;
    const isZero = (effect) => Object.keys(KINDS[effect.kind].values).every(key => effect[key] === 0);

    /**
     * What is really done to a clip: { fix, light, look, sharp, steady }, without what is off or changes nothing. null if that is all.
     * Clips with the same answer look the same. The movement stays out of it, because it is long: see steady().
     */
    function active(effects = [], studies = []) {
        const found = {};
        for (const effect of effects) {
            const { kind } = effect;
            if (!effect.on || isZero(effect)) continue;
            const { study: needsStudy, look } = KINDS[kind];
            const study = needsStudy && studyOf(effect, studies);
            if (needsStudy && !study) continue;
            if (kind === 'fix') { if (study.found === 'faded') found.fix = { low: study.low, gain: study.gain, colour: study.colour, strength: effect.strength }; }
            else if (kind === 'light') found.light = [effect.brightness, effect.contrast, effect.warmth];
            else if (look) found.look = [kind, effect.strength];
            else found[kind] = kind === 'steady' ? { in: effect.in, out: effect.out, strength: effect.strength } : effect.strength;
        }
        const keys = ['steady', 'fix', 'light', 'look', 'sharp'].filter(key => key in found);
        return keys.length ? Object.fromEntries(keys.map(key => [key, found[key]])) : null;
    }

    /** Effects that are on, but still wait for their study. */
    const waiting = (effects = [], studies = []) => effects.filter(effect => effect.on && KINDS[effect.kind].study && !studyOf(effect, studies));

    // ─── Fix faded colours: the study ───────────────────────────────
    const LEAST_SHOTS = 3; // pictures that differ. With fewer, nobody can say what is faded.

    /** Rows and columns that are black in every picture are borders, and say nothing about the colours. */
    function insideOf(frames, width, height) {
        const [rows, columns] = [new Uint8Array(height), new Uint8Array(width)];
        for (const frame of frames) for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i += 3) if (light(frame[i], frame[i + 1], frame[i + 2]) > 14) rows[y] = columns[x] = 1;
        const span = (list) => {
            const [from, to] = [list.indexOf(1), list.lastIndexOf(1) + 1];
            return from < 0 || to - from < list.length / 4 ? null : [from + (from ? 1 : 0), to - (to < list.length ? 1 : 0)];
        };
        const found = [span(columns), span(rows)];
        return found.every(Boolean) ? found : null;
    }

    /** The mean difference of two pictures, 0 to 255, after noise is averaged away. */
    function differenceOf(a, b, width, height) {
        const block = 4;
        let [sum, count] = [0, 0];
        for (let y = 0; y + block <= height; y += block) for (let x = 0; x + block <= width; x += block) {
            let [one, other] = [0, 0];
            for (let row = 0; row < block; row++) for (let i = 3 * ((y + row) * width + x), end = i + 3 * block; i < end; i++) { one += a[i]; other += b[i]; }
            sum += Math.abs(one - other) / (3 * block * block);
            count++;
        }
        return sum / Math.max(1, count);
    }

    /**
     * Look at small pictures from all of a clip: [Uint8Array of RGB], and find one correction: { found, low, gain, colour }.
     * found: 'faded', 'healthy', or 'little' if the pictures do not say enough.
     */
    function studyColours(frames, width, height) {
        const nothing = (found) => ({ found, low: [0, 0, 0], gain: [1, 1, 1], colour: 1 });
        const inside = insideOf(frames, width, height);
        if (!inside) return nothing('little');
        const [columns, rows] = inside;
        const shots = [];
        const kept = [];
        for (const frame of frames) {
            const pixels = [];
            for (let y = rows[0]; y < rows[1]; y++) for (let x = columns[0]; x < columns[1]; x++) {
                const i = 3 * (y * width + x);
                pixels.push([frame[i] / 255, frame[i + 1] / 255, frame[i + 2] / 255, light(frame[i], frame[i + 1], frame[i + 2]) / 255]);
            }
            pixels.sort((a, b) => a[3] - b[3]);
            const count = pixels.length;
            const mean = (part) => [0, 1, 2, 3].map(k => part.reduce((sum, pixel) => sum + pixel[k], 0) / part.length);
            const dark = mean(pixels.slice(0, Math.ceil(count * 0.015)));
            const bright = mean(pixels.slice(Math.floor(count * 0.985)));
            if (bright[3] - dark[3] < 0.08) continue;                                       // black, or only one colour
            if (kept.some(other => differenceOf(frame, other, width, height) < 1.2)) continue; // the same scene again
            kept.push(frame);
            // The darkest of each colour on its own. A red room has no dark red, but it has pixels without any blue.
            const least = [0, 1, 2].map((k) => { const values = pixels.map(pixel => pixel[k]).sort((a, b) => a - b).slice(0, Math.ceil(count * 0.015)); return values.reduce((a, b) => a + b, 0) / values.length; });
            // Bright pixels with little colour show the tint of a white wall or a shirt. Yellow silk does not.
            const lifted = Math.min(...least);
            const plain = pixels.slice(Math.floor(count * 0.6)).filter(([r, g, b, l]) => (Math.max(r, g, b) - Math.min(r, g, b)) / Math.max(0.05, Math.max(r, g, b) - lifted) < 0.34 && l > bright[3] - 0.22);
            shots.push({ dark, bright, least, white: plain.length >= count * 0.004 ? mean(plain) : null });
        }
        if (shots.length < LEAST_SHOTS) return nothing('little');

        // The darkest shots decide what black is, the brightest ones what white is
        const quarter = Math.ceil(shots.length / 4);
        const average = (list) => list[0].map((_, k) => list.reduce((sum, one) => sum + one[k], 0) / list.length);
        const black = average(shots.map(({ dark }) => dark).sort((a, b) => a[3] - b[3]).slice(0, quarter));
        const bright = average(shots.map(shot => shot.bright).sort((a, b) => b[3] - a[3]).slice(0, quarter));
        const least = [0, 1, 2].map(k => average(shots.map(shot => [shot.least[k]]).sort((a, b) => a[0] - b[0]).slice(0, quarter))[0]);
        const spread = Math.max(...least) - Math.min(...least);
        // Something faded has grey in its black, and in all three colours. One that is still at zero means a strong real colour.
        const grey = step(0.05, 0.13, black[3]) * step(0.02, 0.075, Math.min(...least));
        // Mist and snow have no black either, but no tint, and nothing dark at all
        const mist = 1 - (1 - step(0.02, 0.05, spread)) * step(0.16, 0.30, black[3]);
        const faded = grey * (0.1 + 0.9 * mist) * (1 - step(0.34, 0.5, black[3]));
        if (faded < 0.12) return nothing('healthy');

        const base = Math.min(...least);
        const low = [0, 1, 2].map(k => faded * clamp(Math.min(black[k], least[k], base + 0.1) - 0.02, 0, 0.22));
        const dark = light(...low);
        const top = bright[3];
        const wanted = top + (0.95 - top) * 0.8;
        const all = clamp(1 + faded * (wanted / Math.max(0.2, top - dark) - 1), 1, 1.9);
        const whites = shots.map(({ white }) => white).filter(Boolean).sort((a, b) => b[3] - a[3]);
        const white = whites.length >= Math.max(2, shots.length * 0.15) ? average(whites.slice(0, Math.ceil(whites.length / 2))) : null;
        const tint = [0, 1, 2].map((k) => { // of the whites goes only in part, and not at all if there is no white
            if (!white) return 1;
            const own = white[k] - low[k];
            return 1 + faded * 0.7 * (clamp((white[3] - dark) / Math.max(0.1, own), 0.85, 1.18) - 1);
        });
        const round = (value) => Math.round(value * 1e4) / 1e4;
        return { found: 'faded', low: low.map(round), gain: tint.map(value => round(all * value)), colour: round(1 + 0.3 * faded) };
    }

    // ─── Colours ────────────────────────────────────────────────────
    const blend = (from, to, part) => from.map((v, k) => v + (to[k] - v) * part);
    const limited = (colour) => colour.map(v => clamp(v, 0, 1));
    const curve = (v, amount) => v + (step(0, 1, v) - v) * amount;

    function fixed(colour, { low, gain, colour: more, strength }) {
        const c = colour.map((v, k) => (v - low[k]) * gain[k]);
        const l = light(...limited(c));
        const own = 1 + (more - 1) * (1 - step(0.25, 0.7, Math.max(...c) - Math.min(...c))); // what is already colourful gets less
        return blend(colour, limited(c.map(v => l + (v - l) * own)), strength / 100);
    }

    function lit(colour, [brightness, contrast, warmth]) {
        const warm = warmth / 100 * 0.16;
        const before = light(...colour);
        let c = [colour[0] * (1 + warm), colour[1] * (1 + warm * 0.15), colour[2] * (1 - warm)];
        const after = light(...c);
        if (after > 0) c = c.map(v => v * before / after); // only the colour changes, not the light
        const power = 2 ** (-brightness / 100 * 0.9);
        const slope = contrast >= 0 ? 1 + contrast / 100 * 0.7 : 1 + contrast / 100 * 0.6;
        return limited(limited(c).map(v => 0.5 + (v ** power - 0.5) * slope));
    }

    const LOOKS = {
        warm: (c) => {
            const l = light(...c);
            const soft = c.map(v => 0.03 + (l + (v - l) * 0.92) * 0.95);
            return [soft[0] * 1.09 + 0.012, soft[1] * 1.0 + 0.004, soft[2] * (0.74 + 0.08 * l)];
        },
        bw: (c) => { const l = curve(0.33 * c[0] + 0.55 * c[1] + 0.12 * c[2], 0.55); return [l, l, l]; },
        sepia: (c) => { const l = curve(light(...c), 0.15); return [0.05 + l * 0.99, 0.03 + l * 0.86, 0.015 + l * 0.66]; },
        tape: (c) => { const l = light(...c); return [0.055 + (l + (c[0] - l) * 0.5) * 0.88, 0.05 + (l + (c[1] - l) * 0.5) * 0.9, 0.075 + (l + (c[2] - l) * 0.5) * 0.88]; },
    };

    /** One colour, red, green and blue from 0 to 1, after all colour effects. */
    function colourOf(colour, { fix, light: settings, look }) {
        let c = colour;
        if (fix) c = fixed(c, fix);
        if (settings) c = lit(c, settings);
        if (look) c = blend(c, limited(LOOKS[look[0]](c)), look[1] / 100);
        return limited(c);
    }

    const hasColours = (effects) => Boolean(effects && (effects.fix || effects.light || effects.look));
    /** How dark the lines of the old tape are, 0 to 1. */
    const linesOf = (effects) => (effects?.look?.[0] === 'tape' ? 0.3 * effects.look[1] / 100 : 0);
    /** Light of a row, 0 to 1. place: the middle of the row, 0 at the top of the picture and 1 at the bottom. */
    const lineAt = (place, dark) => 1 - dark * (0.5 - 0.5 * Math.cos(2 * Math.PI * LINES * place));
    /** How much of the difference to a softer picture is added. */
    const sharpnessOf = (effects) => (effects?.sharp || 0) / 100 * 1.6;

    const tables = new Map(); // text of the effects → table. The last ones are kept.
    /** The table: SIZE³ colours as Float32Array, red runs fastest. */
    function tableOf(effects) {
        const key = JSON.stringify([effects.fix, effects.light, effects.look]);
        let table = tables.get(key);
        if (!table) {
            table = new Float32Array(SIZE ** 3 * 3);
            const last = SIZE - 1;
            for (let b = 0, i = 0; b < SIZE; b++) for (let g = 0; g < SIZE; g++) for (let r = 0; r < SIZE; r++, i += 3) table.set(colourOf([r / last, g / last, b / last], effects), i);
            if (tables.size >= 24) tables.delete(tables.keys().next().value);
            tables.set(key, table);
        }
        return table;
    }

    /** The table as FFmpeg reads it. */
    function cubeOf(effects) {
        const table = tableOf(effects);
        const lines = [`LUT_3D_SIZE ${SIZE}`];
        for (let i = 0; i < table.length; i += 3) lines.push(`${table[i].toFixed(6)} ${table[i + 1].toFixed(6)} ${table[i + 2].toFixed(6)}`);
        return `${lines.join('\n')}\n`;
    }

    /** The colour for a pixel, read from a table like FFmpeg and the graphics card do. r, g, b: 0 to 255. Writes 0 to 255 to out[at]. */
    function lookUp(table, r, g, b, out, at) {
        const last = SIZE - 1;
        const [x, y, z] = [r * last / 255, g * last / 255, b * last / 255];
        const [x0, y0, z0] = [Math.min(last - 1, x | 0), Math.min(last - 1, y | 0), Math.min(last - 1, z | 0)];
        const [dx, dy, dz] = [x - x0, y - y0, z - z0];
        const start = 3 * ((z0 * SIZE + y0) * SIZE + x0);
        const [X, Y, Z] = [3, 3 * SIZE, 3 * SIZE * SIZE];
        let [p, q, wp, wq, w0, w1] = [0, 0, 0, 0, 0, 0];
        if (dx > dy) {
            if (dy > dz) [p, q, w0, wp, wq, w1] = [X, X + Y, 1 - dx, dx - dy, dy - dz, dz];
            else if (dx > dz) [p, q, w0, wp, wq, w1] = [X, X + Z, 1 - dx, dx - dz, dz - dy, dy];
            else [p, q, w0, wp, wq, w1] = [Z, X + Z, 1 - dz, dz - dx, dx - dy, dy];
        } else if (dz > dy) [p, q, w0, wp, wq, w1] = [Z, Y + Z, 1 - dz, dz - dy, dy - dx, dx];
        else if (dz > dx) [p, q, w0, wp, wq, w1] = [Y, Y + Z, 1 - dy, dy - dz, dz - dx, dx];
        else [p, q, w0, wp, wq, w1] = [Y, X + Y, 1 - dy, dy - dx, dx - dz, dz];
        for (let k = 0; k < 3; k++) {
            const i = start + k;
            out[at + k] = 255 * (w0 * table[i] + wp * table[i + p] + wq * table[i + q] + w1 * table[i + X + Y + Z]) + 0.5;
        }
    }

    // ─── Steady ─────────────────────────────────────────────────────
    const toBase64 = (bytes) => { let text = ''; for (let i = 0; i < bytes.length; i += 32766) text += btoa(String.fromCharCode(...bytes.subarray(i, i + 32766))); return text; };

    /** moves: [dx, dy, angle] of each frame since the one before, in pixels of the original and radians. Six bytes for each frame. */
    function packMoves(moves) {
        const view = new DataView(new ArrayBuffer(moves.length * 6));
        const put = (at, value) => view.setInt16(at, clamp(Math.round(value), -32767, 32767), true);
        moves.forEach(([x, y, angle], i) => { put(i * 6, x * STEP); put(i * 6 + 2, y * STEP); put(i * 6 + 4, angle * TURN); });
        return toBase64(new Uint8Array(view.buffer));
    }

    /** A soft average over the frames around each one. The ends are held. */
    function smoothed(values, sigma) {
        let result = Float64Array.from(values);
        const reach = Math.max(1, Math.round(sigma)); // three plain averages are as good as a bell curve
        for (let pass = 0; pass < 3; pass++) {
            const [from, last] = [result, result.length - 1];
            result = new Float64Array(from.length);
            let sum = 0;
            for (let i = -reach; i <= reach; i++) sum += from[clamp(i, 0, last)];
            for (let i = 0; i <= last; i++) {
                result[i] = sum / (2 * reach + 1);
                sum += from[Math.min(last, i + reach + 1)] - from[Math.max(0, i - reach)];
            }
        }
        return result;
    }

    const known = new WeakMap(); // study → { strength, result }
    /**
     * How every frame is moved, from what the study found: { zoom, x, y, angle: one for each frame of the study }. A place in the result
     * shows the original at: middle + turned(place - middle) * zoom - (x, y). zoom is below 1 and never changes, so
     * the picture does not breathe, and it hides every edge.
     */
    function steady(study, strength) {
        const old = known.get(study);
        if (old?.strength === strength) return old.result;
        const bytes = atob(study.path);
        const count = study.out - study.in;
        const at = (i) => { const value = bytes.charCodeAt(i) | bytes.charCodeAt(i + 1) << 8; return value > 32767 ? value - 65536 : value; };
        const path = [0, 1, 2].map(() => new Float64Array(count));
        const { width, height } = study;
        for (let n = 1; n < count; n++) {
            const [dx, dy, turn] = [at(n * 6) / STEP, at(n * 6 + 2) / STEP, at(n * 6 + 4) / TURN];
            const isCut = Math.abs(dx) > width * 0.09 || Math.abs(dy) > height * 0.09 || Math.abs(turn) > 0.12; // a new scene is no movement
            [dx, dy, turn].forEach((value, k) => { path[k][n] = path[k][n - 1] + (isCut ? 0 : value); });
        }
        const sigma = study.fps * (0.12 + 0.9 * strength / 100);
        const [x, y, angle] = path.map(values => { const calm = smoothed(values, sigma); return Float64Array.from(values, (value, n) => value - calm[n]); });
        const least = 1 / (1 + 0.03 + 0.11 * strength / 100); // the most that it may zoom in
        const roomFor = (n, part) => {
            const [cos, sin] = [Math.cos(angle[n] * part), Math.abs(Math.sin(angle[n] * part))];
            return Math.min((width / 2 - Math.abs(x[n]) * part) / (cos * width / 2 + sin * height / 2), (height / 2 - Math.abs(y[n]) * part) / (cos * height / 2 + sin * width / 2));
        };
        let zoom = 1;
        for (let n = 0; n < count; n++) {
            let part = 1;
            for (let i = 0; i < 12 && roomFor(n, part) < least; i++) part *= 0.85; // a very strong shake is calmed only in part
            if (part < 1) { x[n] *= part; y[n] *= part; angle[n] *= part; }
            zoom = Math.min(zoom, roomFor(n, 1));
        }
        const result = { zoom: Math.floor(Math.max(least, zoom) * 1000) / 1000, x, y, angle };
        known.set(study, { strength, result });
        return result;
    }

    /** What is done to one frame of the file: { zoom, x, y, angle }. Outside of the study, the nearest frame of it counts. */
    function steadyAt(study, strength, frame) {
        const { zoom, x, y, angle } = steady(study, strength);
        const n = clamp(frame - study.in, 0, x.length - 1);
        return { zoom, x: x[n], y: y[n], angle: angle[n] };
    }

    /** By how many percent it zooms in. */
    const zoomOf = (study, strength) => Math.round((1 / steady(study, strength).zoom - 1) * 1000) / 10;

    return {
        KINDS, SIZE, LINES, make, problemOf, problemOfStudy, studyOf, isZero, active, waiting, studyColours, colourOf, hasColours, linesOf, lineAt, sharpnessOf, tableOf, cubeOf, lookUp, packMoves, steady, steadyAt, zoomOf,
    };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeEffects;
