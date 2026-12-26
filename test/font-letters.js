/** font-letters.js - Reads which letters a TrueType font has, to check the table in public/fonts.js against the files. */
const fs = require('fs');

/** All letters of a font: sorted code points. */
function lettersOf(file) {
    const data = fs.readFileSync(file);
    const tables = Array.from({ length: data.readUInt16BE(4) }, (_, i) => 12 + i * 16);
    const cmap = data.readUInt32BE(tables.find(at => data.toString('latin1', at, at + 4) === 'cmap') + 8);
    const found = new Set();
    for (let i = 0; i < data.readUInt16BE(cmap + 2); i++) {
        const at = cmap + data.readUInt32BE(cmap + 4 + i * 8 + 4);
        const format = data.readUInt16BE(at);
        if (format === 12) {
            for (let group = 0; group < data.readUInt32BE(at + 12); group++) {
                const [first, last, glyph] = [0, 4, 8].map(part => data.readUInt32BE(at + 16 + group * 12 + part));
                for (let code = first; code <= last; code++) if (glyph + code - first) found.add(code);
            }
        } else if (format === 4) {
            const count = data.readUInt16BE(at + 6) / 2;
            const read = (part, n) => data.readUInt16BE(at + 14 + part * count * 2 + (part ? 2 : 0) + n * 2);
            for (let n = 0; n < count; n++) {
                const [last, first, delta, offset] = [read(0, n), read(1, n), read(2, n), read(3, n)];
                for (let code = first; code <= last && code < 0xffff; code++) {
                    const place = at + 16 + 3 * count * 2 + n * 2 + offset + (code - first) * 2;
                    const glyph = offset ? data.readUInt16BE(place) : code;
                    if (glyph && (glyph + delta) & 0xffff) found.add(code);
                }
            }
        }
    }
    return [...found].sort((a, b) => a - b);
}

/** The same as short text: for every range, the gap in front of it and how many follow its first letter. */
function pack(letters) {
    const ranges = [];
    for (const code of letters) {
        if (ranges.length && code === ranges.at(-1)[1] + 1) ranges.at(-1)[1] = code;
        else ranges.push([code, code]);
    }
    let at = 0;
    return ranges.map(([first, last]) => {
        const text = (first - at).toString(36) + (last > first ? `.${(last - first).toString(36)}` : '');
        at = last;
        return text;
    }).join(' ');
}

module.exports = { lettersOf, pack };
