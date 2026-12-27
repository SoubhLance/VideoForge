/**
 * meter.js - Is a title easy to read on what lies behind it in this picture?
 *
 * The title is drawn on the real pixels, with its outline, shadow and background. Then every spot just beside a
 * letter is compared with the colour of the letter there. The worst tenth of these spots decides, because a
 * title that disappears at one end cannot be read.
 */
const VideoForgeMeter = (() => {
    const { isSeen, wayOf } = VideoForgeShape;
    const { toRgb, toHex, lightOf, between, contrast, levelOf } = VideoForgeColours;
    const LETTER = 64;     // pixels that a letter is measured with
    const LARGEST = 9e5;   // pixels of the whole title
    const RING = 5;        // percent of a letter that is looked at around it
    const CLEAR = 9;       // contrast with black or white. Letters below it with both are a middle tone.
    const MOST_MOVED = 0.75; // more would leave nothing of the colour
    const THIN = [3, 5, 7, 9, 12]; // outlines that are tried, in percent of a letter
    const WHITE = VideoForgeProject.paint('fill', { color: '#ffffff' });

    const mix = (under, over, part) => under.map((value, k) => value + (over[k] - value) * part);

    /** behind: a canvas with everything below the title. Returns { ratio, level } or null if nothing is seen of it. */
    function measure(item, behind) {
        const isLine = !isSeen(item.fill); // then the outline is what is read
        const ink = isLine ? item.outline : item.fill;
        const own = VideoForgeText.layout(item, behind);
        const zoom = Math.max(0.2, Math.min(8, LETTER / own.size, Math.sqrt(LARGEST / Math.max(1, own.width * own.height))));
        const frame = { width: Math.round(behind.width * zoom), height: Math.round(behind.height * zoom) };
        const place = VideoForgeText.layout(item, frame);
        const line = isLine && item.outline ? item.outline.width : 0;
        const only = { ...item, fill: WHITE, shadow: null, background: null, opacity: 100 };
        const widened = (width) => ({ ...only, outline: width ? { ...WHITE, width } : null });
        const around = VideoForgeText.draw(widened(line + RING), frame);
        if (!around) return null;
        const { left, top, canvas: { width, height } } = around;
        const pixelsOf = (paint) => {
            const pen = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
            paint(pen);
            return pen.getImageData(0, 0, width, height).data;
        };
        const lay = (pen, picture) => { if (picture) pen.drawImage(picture.canvas, picture.left - left, picture.top - top); };
        const paintBehind = (pen) => pen.drawImage(behind, -left, -top, frame.width, frame.height);
        const under = pixelsOf(paintBehind);
        const seen = pixelsOf((pen) => { paintBehind(pen); lay(pen, VideoForgeText.draw(item, frame)); });
        const letters = pixelsOf(pen => lay(pen, VideoForgeText.draw(widened(line), frame)));
        const ring = pixelsOf(pen => lay(pen, around));

        const [from, to] = [toRgb(ink?.color || '#000000'), ink?.to ? toRgb(ink.to) : null];
        const way = to && wayOf(ink, place.width, place.height);
        const [cos, sin] = [Math.cos(place.angle * Math.PI / 180), Math.sin(place.angle * Math.PI / 180)];
        const part = isSeen(ink) ? ink.opacity / 100 : 0;
        const ratios = [];
        for (let y = 0; y < height; y++) {
            for (let x = y % 2; x < width; x += 2) {
                const i = (y * width + x) * 4;
                if (ring[i + 3] < 200 || letters[i + 3] > 5) continue;
                const below = [under[i], under[i + 1], under[i + 2]];
                const board = isSeen(item.background) ? mix(below, toRgb(item.background.color), item.background.opacity / 100) : below;
                let colour = from;
                if (to) {
                    const [dx, dy] = [left + x + 0.5 - place.x, top + y + 0.5 - place.y];
                    const along = ((dx * cos + dy * sin) * way.x + (dy * cos - dx * sin) * way.y) / (way.x ** 2 + way.y ** 2);
                    colour = mix(from, to, Math.max(0, Math.min(1, (along + 1) / 2)));
                }
                const letter = mix(below, mix(board, colour, part), item.opacity / 100);
                ratios.push(between(lightOf(...letter), lightOf(seen[i], seen[i + 1], seen[i + 2])));
            }
        }
        if (!ratios.length) return null;
        const ratio = Float64Array.from(ratios).sort()[Math.floor(ratios.length / 10)];
        return { ratio, level: levelOf(ratio) };
    }

    /**
     * What makes a title easy to read here: { fill, outline, opacity }. Light or dark letters keep their colour. A middle tone never reads
     * well, so it becomes lighter or darker first. An outline is only added if that is not enough, as thin as possible.
     * The first way that is easy is taken, and the last one always is.
     */
    function fix(item, behind) {
        const ways = waysFor(item);
        return ways.find(way => measure({ ...item, ...way }, behind)?.level === 'easy') || ways.at(-1);
    }

    /** What fix() tries, the best first. */
    function waysFor(item) {
        const { paint } = VideoForgeProject;
        const fill = { ...(item.fill || WHITE), hidden: false, opacity: 100 };
        /** Letters that are moved to white or black by a part. */
        const moved = (end, part) => {
            const one = color => toHex(mix(toRgb(color), toRgb(end), part));
            return { ...fill, color: one(fill.color), to: fill.to && one(fill.to) };
        };
        const otherOf = end => (end === '#ffffff' ? '#000000' : '#ffffff');
        const isClear = (letters, end) => [letters.color, letters.to].filter(Boolean).every(color => contrast(color, otherOf(end)) >= CLEAR);
        /** The smallest part that makes the letters light or dark enough. */
        const partFor = end => { let part = 0; while (part < 1 && !isClear(moved(end, part), end)) part += 0.05; return Math.min(1, part); };
        const ends = ['#ffffff', '#000000'].map(end => ({ end, part: partFor(end) })).sort((a, b) => a.part - b.part); // the smaller change first
        const [{ end, part }] = ends;
        const letters = part ? moved(end, part) : fill;
        const isOwn = !part && isSeen(item.fill); // the letters stay as they are
        const ways = [];
        if (!isOwn) for (const more of [0, 0.15]) for (const one of ends) if (one.part + more <= MOST_MOVED) ways.push({ fill: moved(one.end, one.part + more) });
        for (const width of THIN) {
            const outline = { ...paint('outline', { color: otherOf(end), width: Math.max(width, item.outline?.width || 0) }) };
            ways.push(isOwn ? { outline } : { fill: letters, outline });
        }
        const strong = paint('outline', { color: otherOf(end), width: THIN.at(-1) });
        ways.push({ outline: strong, fill: letters, opacity: 100 });
        for (const more of [0.3, 0.6]) ways.push({ outline: strong, fill: moved(end, Math.min(1, part + more)), opacity: 100 });
        ways.push({ outline: paint('outline', { color: '#000000', width: 12 }), fill: WHITE, opacity: 100 });
        return ways;
    }

    return { measure, fix, waysFor };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeMeter;
