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
     * What makes a title easy to read here: { fill, outline, opacity }. It adds or corrects the outline, and changes more only if that is
     * not enough. The first way that is easy is taken, and the last one always is.
     */
    function fix(item, behind) {
        const { paint } = VideoForgeProject;
        const fill = { ...(item.fill || WHITE), hidden: false, opacity: 100 };
        const line = (color, width) => paint('outline', { color, width });
        const ends = [fill.color, fill.to].filter(Boolean);
        const least = (color) => Math.min(...ends.map(end => contrast(end, color)));
        const colours = ['#000000', '#ffffff'].sort((a, b) => least(b) - least(a));
        const isDark = colours[0] === '#ffffff'; // the letters
        const moved = (color, part) => toHex(mix(toRgb(color), isDark ? [0, 0, 0] : [255, 255, 255], part));
        const ways = [
            ...(item.outline ? [{ outline: { ...item.outline, hidden: false, opacity: 100, width: Math.max(8, item.outline.width) } }] : []),
            { outline: line(colours[0], 8) }, { outline: line(colours[0], 12) },
            { outline: line(colours[0], 12), fill, opacity: 100 },
            ...[0.25, 0.5, 0.75].map(part => ({ outline: line(colours[0], 12), fill: { ...fill, color: moved(fill.color, part), to: fill.to && moved(fill.to, part) }, opacity: 100 })),
            { outline: line('#000000', 12), fill: WHITE, opacity: 100 },
        ];
        return ways.find(way => measure({ ...item, ...way }, behind)?.level === 'easy') || ways.at(-1);
    }

    return { measure, fix };
})();
