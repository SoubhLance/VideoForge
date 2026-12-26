/**
 * text.js - Draws a text of the project as a picture. The player and the export both use only this,
 * so they always show the same. Shapes and drawings go through here too, see shape.js. Words are only ever drawn, and never become a part of the page.
 *
 * Everything is measured from the size of the frame, and letters are placed the same at every size. So a
 * picture for the export has the same lines as a small one in the player.
 *
 * Every letter is drawn in the chosen font, or in one of OTHERS that has it, see fonts.js. A letter that
 * none of them has is an empty box. So a font of Windows is never used, and every computer shows the same.
 */
const VideoForgeText = (() => {
    const { FONTS, OTHERS, lettersOf } = VideoForgeFonts;
    const { isSeen, colourOf, fillOf, compose } = VideoForgeShape;
    const LINE = 1.15;              // height of a line, in letters
    const PAD = { x: 0.35, y: 0.12 }; // room around the words, where the background is
    const WIDEST = 0.94;            // of the frame. Longer lines go on in the next one
    const LEAST = 0.035;            // of the shorter side of the frame. Letters never become smaller to make room
    const BLUR = 1 / 70;            // of a letter, for one step of Softness
    const BOX = { width: 0.6, height: 0.72, line: 0.05 }; // for a letter that no font has

    // ─── Fonts ──────────────────────────────────────────────────────
    const faces = new Map(); // file → { loaded, promise }

    /** The file for a font: the one that is bold and italic, or what is nearest. The browser does the rest. */
    function faceOf(key, bold, italic) {
        const { files, weight } = FONTS[key];
        const isWide = weight.includes(' ');
        const kind = [bold && !isWide && 'bold', italic && 'italic'].filter(Boolean).join('-');
        const found = [kind, italic ? 'italic' : '', ''].find(name => files.includes(name));
        return { file: `${key}${found && `-${found}`}.ttf`, weight: isWide ? weight : found.includes('bold') ? '700' : '400', style: found.includes('italic') ? 'italic' : 'normal' };
    }

    function loadFace(key, bold, italic) {
        const { file, weight, style } = faceOf(key, bold, italic);
        if (!faces.has(file)) {
            const entry = { loaded: false };
            const face = new FontFace(`VF ${key}`, `url("fonts/text/${file}")`, { weight, style });
            entry.promise = face.load().then(() => {
                document.fonts.add(face);
                entry.loaded = true;
            }, () => {
                faces.delete(file); // so another try is possible
                throw new Error(`The font ${FONTS[key].name} cannot be loaded, because the file ${file} is missing or damaged. Please install VideoForge again, or choose another font.`);
            });
            faces.set(file, entry);
        }
        return faces.get(file).promise;
    }

    const isText = (item) => typeof item.text === 'string';
    const facesFor = (item) => (!isText(item) ? [] : [...new Set([item.font, ...lettersIn(item.text, item.font).map(({ font }) => font).filter(Boolean)])]);
    /** Get the fonts of a text ready. Throws in plain words if one is missing. */
    const load = (item) => Promise.all(facesFor(item).map(key => loadFace(key, item.bold, item.italic)));
    const isLoaded = (item) => facesFor(item).every(key => faces.get(faceOf(key, item.bold, item.italic).file)?.loaded);

    // ─── Letters ────────────────────────────────────────────────────
    const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
    const SIGNS = /[\ufe00-\ufe0f\u200b\u2060\ufeff\u00ad]|(?!\n)\p{Cc}/gu; // nothing is seen of them
    const JOINERS = [0x200c, 0x200d];

    /** One entry for each letter with its marks: { letter, font: null if none has it }. */
    function lettersIn(text, chosen) {
        const plain = text.replace(/\r\n?/g, '\n').replace(/[\p{Zs}\t]/gu, ' ').replace(SIGNS, '').normalize('NFC');
        const fonts = [...new Set([chosen, ...OTHERS])];
        return [...segmenter.segment(plain)].map(({ segment: letter }) => {
            const codes = [...letter].map(one => one.codePointAt(0)).filter(code => !JOINERS.includes(code));
            // Windows would draw these in colour with a font of its own
            const font = /\p{Emoji_Presentation}/u.test(letter) ? null : fonts.find(key => codes.every(code => lettersOf(key).has(code))) || null;
            return { letter, font: letter === '\n' ? chosen : font };
        });
    }

    /** The letters that no font has, each once. */
    const missing = (item) => [...new Set(lettersIn(item.text, item.font).filter(({ font }) => !font).map(({ letter }) => letter))];

    // ─── Lines ──────────────────────────────────────────────────────
    const ruler = new OffscreenCanvas(1, 1).getContext('2d');
    /** Some fonts change their letters with the size. So everything is drawn with this size, and then made larger or smaller. */
    const DRAWN = 100;
    /** A font without bold letters stays as it is. Letters that the browser makes thicker would run together. */
    const hasBold = (key) => FONTS[key].weight.includes(' ') || FONTS[key].files.includes('bold');
    const fontOf = ({ bold, italic }, key) => `${italic ? 'italic ' : ''}${bold && hasBold(key) ? 700 : 400} ${DRAWN}px "VF ${key}"`;
    const widths = new Map(); // of runs, in letters

    function widthOf(item, font, text) {
        const name = fontOf(item, font);
        const key = `${name} ${text}`;
        if (!widths.has(key)) {
            if (widths.size > 20000) widths.clear();
            ruler.font = name;
            ruler.textRendering = 'geometricPrecision';
            widths.set(key, ruler.measureText(text).width / DRAWN);
        }
        return widths.get(key);
    }

    /** Letters that follow each other in one font are drawn together, so they join: { runs: [{ font, text, x, width }], width }, in letters. */
    function runsOf(item, letters) {
        const runs = [];
        for (const { letter, font } of letters) {
            if (runs.length && font && runs.at(-1).font === font) runs.at(-1).text += letter;
            else runs.push({ font, text: letter });
        }
        let x = 0;
        for (const run of runs) {
            run.x = x;
            run.width = run.font ? widthOf(item, run.font, run.text) : BOX.width;
            x += run.width;
        }
        return { runs, width: x };
    }

    const isSpace = ({ letter }) => letter === ' ';
    const trimmed = (letters) => letters.slice(0, letters.findLastIndex(one => !isSpace(one)) + 1);

    /** Break a line of the user where it gets wider than room. A word that is too long alone is broken too. */
    function wrap(item, letters, room) {
        const lines = [];
        let line = [];
        const fits = (more) => runsOf(item, trimmed(more)).width <= room;
        for (let at = 0; at < letters.length;) {
            let end = at + 1; // of the next word, with the spaces behind it
            while (end < letters.length && !(isSpace(letters[end - 1]) && !isSpace(letters[end])) && letters[end - 1].letter !== '-') end++;
            const word = letters.slice(at, end);
            at = end;
            if (fits([...line, ...word])) {
                line.push(...word);
                continue;
            }
            if (line.length) lines.push(line);
            line = word;
            while (!fits(line)) {
                let [least, most] = [1, line.length]; // how many letters have room
                while (least < most) {
                    const middle = Math.ceil((least + most) / 2);
                    if (fits(line.slice(0, middle))) least = middle;
                    else most = middle - 1;
                }
                if (least >= line.length) break; // one letter that is too wide
                lines.push(line.slice(0, least));
                line = line.slice(least);
            }
        }
        lines.push(line);
        return lines.map(trimmed);
    }

    /**
     * Where a text is in a frame, in pixels: { x, y: its middle, width, height: with the room around the words,
     * angle, size: of the letters, lines: [{ runs, width }], isLong: it does not fit }. The fonts have to be loaded.
     */
    function layout(item, { width, height }) {
        if (!isText(item)) return VideoForgeShape.layout(item, { width, height });
        const letters = lettersIn(item.text, item.font);
        const paragraphs = [[]];
        for (const one of letters) {
            if (one.letter === '\n') paragraphs.push([]);
            else paragraphs.at(-1).push(one);
        }
        const at = (size) => {
            const lines = paragraphs.flatMap(part => wrap(item, part, WIDEST * width / size - 2 * PAD.x)).map(line => runsOf(item, line));
            return { size, lines, height: (lines.length * LINE + 2 * PAD.y) * size };
        };
        const most = height * WIDEST;
        // Tall frames are narrow, so there the width decides
        let found = at(Math.min(height * item.size, width * item.size * 0.75) / 100);
        const least = Math.min(found.size, LEAST * Math.min(width, height));
        if (found.height > most) {
            let [small, large] = [least, found.size];
            found = at(least);
            for (let i = 0; i < 12 && found.height <= most; i++) {
                const next = at((small + large) / 2);
                if (next.height <= most) [found, small] = [next, next.size];
                else large = next.size;
            }
        }
        const widest = Math.max(0, ...found.lines.map(line => line.width));
        return {
            ...found, x: width * item.x / 100, y: height * item.y / 100, angle: item.angle, width: (widest + 2 * PAD.x) * found.size, isLong: found.height > most * 1.0001,
        };
    }

    // ─── Draw ───────────────────────────────────────────────────────
    /** The words, with the middle of the text at 0, 0, and letters of the size DRAWN. how: 'fillText' or 'strokeText'. */
    function drawWords(pen, item, { lines, ...place }, how) {
        const size = DRAWN;
        const inside = place.width / place.size * size - 2 * PAD.x * size;
        ruler.font = fontOf(item, item.font);
        const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = ruler.measureText('x');
        const first = -lines.length * LINE * size / 2 + (LINE + (up - down) / DRAWN) / 2 * size;
        for (const [i, { runs, width: own }] of lines.entries()) {
            const left = -inside / 2 + { left: 0, centre: 0.5, right: 1 }[item.align] * (inside - own * size);
            const y = first + i * LINE * size;
            for (const { font, text, x } of runs) {
                if (!font) {
                    const box = [left + (x + BOX.line) * size, y - BOX.height * size, (BOX.width - 2 * BOX.line) * size, BOX.height * size];
                    const line = pen.lineWidth;
                    pen.lineWidth = BOX.line * size + (how === 'strokeText' ? line : 0);
                    const stroke = pen.strokeStyle;
                    if (how === 'fillText') pen.strokeStyle = pen.fillStyle;
                    pen.strokeRect(...box);
                    Object.assign(pen, { lineWidth: line, strokeStyle: stroke });
                    continue;
                }
                pen.font = fontOf(item, font);
                pen[how](text, left + x * size, y);
            }
        }
    }

    /**
     * A text in a frame of this size: { canvas, left, top }, only as large as it has to be, or null if nothing is
     * seen of it there. frame.shown: the frame as people see it, if its pixels are not square.
     */
    function draw(item, frame) {
        if (!isText(item)) return VideoForgeShape.draw(item, frame);
        const shown = frame.shown || frame;
        const place = layout(item, shown);
        const { fill, outline, shadow, background } = item;
        const { size, width, height } = place;
        const line = isSeen(outline) ? outline.width / 100 * size : 0;
        const blur = isSeen(shadow) ? shadow.soft * BLUR * size : 0;
        // Letters can be larger than their line, such as the tails of a script font
        const reach = { wide: width / 2 + size * 0.8 + line, high: height / 2 + size * 0.8 + line, blur };
        return compose(item, frame, { x: place.x, y: place.y, angle: place.angle, ...reach }, (pen) => {
            const scale = size / DRAWN;
            Object.assign(pen, { textRendering: 'geometricPrecision', textBaseline: 'alphabetic', textAlign: 'left', direction: 'ltr' });
            pen.scale(scale, scale);
            if (line) {
                pen.lineWidth = 2 * line / scale;
                pen.strokeStyle = colourOf(outline);
                drawWords(pen, item, place, 'strokeText');
            }
            if (line && !(isSeen(fill) && fill.opacity === 100)) { // what is inside the letters is seen, so the line is only around them
                pen.globalCompositeOperation = 'destination-out';
                pen.fillStyle = '#000';
                drawWords(pen, item, place, 'fillText');
                pen.globalCompositeOperation = 'source-over';
            }
            if (isSeen(fill)) {
                pen.fillStyle = fillOf(pen, fill, width / scale, height / scale);
                drawWords(pen, item, place, 'fillText');
            }
        }, (pen) => {
            if (!isSeen(background)) return;
            pen.fillStyle = colourOf(background);
            pen.beginPath();
            pen.roundRect(-width / 2, -height / 2, width, height, PAD.y * size);
            pen.fill();
        });
    }

    // ─── For the player ─────────────────────────────────────────────
    const lookOf = ({ id, inFrame, outFrame, start, in: from, out, ...look }) => JSON.stringify(look);
    let kept = new Map(); // look and size of the frame → picture

    /** The same as draw(), but kept while it is one of the texts of keep(). Null while its fonts are loading. */
    function picture(item, { width, height }) {
        if (!isLoaded(item)) return null;
        const key = `${width} ${height} ${lookOf(item)}`;
        if (!kept.has(key)) kept.set(key, draw(item, { width, height }));
        return kept.get(key);
    }

    /** Forget the pictures of all other texts. */
    function keep(items) {
        const looks = new Set(items.map(lookOf));
        kept = new Map([...kept].filter(([key]) => looks.has(key.split(' ').slice(2).join(' '))));
    }

    return { load, hasBold, isLoaded, missing, layout, draw, picture, keep };
})();
