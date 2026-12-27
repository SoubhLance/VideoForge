/**
 * colours.js - Everything about colours that needs no page: ways to write them, how well two of them can be told
 * apart, and the main colours of a picture. A colour is '#rrggbb', or [red, green, blue] from 0 to 255.
 */
const VideoForgeColours = (() => {
    const clamp = (value, most = 1) => Math.max(0, Math.min(most, value));
    const toRgb = (hex) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
    const toHex = (rgb) => `#${rgb.map(value => Math.round(clamp(value, 255)).toString(16).padStart(2, '0')).join('')}`;

    // ─── Hue, saturation and brightness ─────────────────────────────
    function hueOf([r, g, b], most, range) {
        if (!range) return 0;
        const part = most === r ? ((g - b) / range + 6) % 6 : most === g ? (b - r) / range + 2 : (r - g) / range + 4;
        return part * 60;
    }
    /** [hue: 0 to 360, saturation, brightness: 0 to 1] */
    function toHsb(hex) {
        const rgb = toRgb(hex).map(value => value / 255);
        const [least, most] = [Math.min(...rgb), Math.max(...rgb)];
        return [hueOf(rgb, most, most - least), most ? (most - least) / most : 0, most];
    }
    function fromHsb([hue, saturation, brightness]) {
        const part = (n) => { const k = (n + hue / 60) % 6; return brightness * (1 - saturation * clamp(Math.min(k, 4 - k))); };
        return toHex([part(5), part(3), part(1)].map(value => value * 255));
    }
    /** [hue, saturation, lightness] */
    function toHsl(hex) {
        const [hue, saturation, brightness] = toHsb(hex);
        const light = brightness * (1 - saturation / 2);
        return [hue, light > 0 && light < 1 ? (brightness - light) / Math.min(light, 1 - light) : 0, light];
    }
    function fromHsl([hue, saturation, light]) {
        const brightness = light + saturation * Math.min(light, 1 - light);
        return fromHsb([hue, brightness ? 2 * (1 - light / brightness) : 0, brightness]);
    }

    // ─── Write and read ─────────────────────────────────────────────
    const FORMATS = ['Hex', 'RGB', 'CSS', 'HSL', 'HSB'];
    const degrees = ([hue, a, b]) => `${Math.round(hue) % 360}, ${Math.round(a * 100)}%, ${Math.round(b * 100)}%`;

    /** opacity: 0 to 100, only for CSS. */
    function write(format, hex, opacity = 100) {
        if (format === 'RGB') return toRgb(hex).join(', ');
        if (format === 'CSS') return `rgb(${toRgb(hex).join(' ')}${opacity < 100 ? ` / ${Math.round(opacity)}%` : ''})`;
        if (format === 'HSL') return degrees(toHsl(hex));
        if (format === 'HSB') return degrees(toHsb(hex));
        return hex.toUpperCase();
    }

    /**
     * What somebody typed: { color, opacity: if it was there }, or null if it is no colour. A code with # and a CSS function are
     * read in every format. named: gives the code of a CSS name such as gold, or null.
     */
    function read(format, text, named = () => null) {
        const typed = text.trim().toLowerCase();
        const code = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(typed);
        if (code && (format === 'Hex' || typed.startsWith('#'))) {
            const digits = code[1].length === 3 ? code[1].replace(/./g, '$&$&') : code[1];
            return { color: `#${digits.slice(0, 6)}`, ...(digits.length === 8 ? { opacity: Math.round(parseInt(digits.slice(6), 16) / 2.55) } : {}) };
        }
        const call = /^(rgb|hsl|hsb|hsv)a?\((.*)\)$/.exec(typed);
        const kind = call ? call[1].replace('hsv', 'hsb') : { RGB: 'rgb', HSL: 'hsl', HSB: 'hsb' }[format];
        if (!kind) {
            const color = format === 'CSS' && /^[a-z]+$/.test(typed) ? named(typed) : null;
            return color ? { color } : null;
        }
        const parts = (call ? call[2] : typed).split(/[\s,/]+/).filter(Boolean);
        if (![3, 4].includes(parts.length) || !parts.every(part => /^[+-]?(\d+\.?\d*|\.\d+)(%|°|deg)?$/.test(part))) return null;
        const numbers = parts.map(parseFloat);
        const opacity = parts.length === 4 ? Math.round(clamp(parts[3].endsWith('%') ? numbers[3] : numbers[3] * 100, 100)) : null;
        const more = opacity === null ? {} : { opacity };
        if (kind === 'rgb') {
            const rgb = numbers.slice(0, 3).map((value, i) => (parts[i].endsWith('%') ? value * 2.55 : value));
            return rgb.every(value => value >= 0 && value <= 255.001) ? { color: toHex(rgb), ...more } : null;
        }
        const [hue, a, b] = numbers;
        if (a < 0 || a > 100 || b < 0 || b > 100) return null;
        return { color: (kind === 'hsl' ? fromHsl : fromHsb)([((hue % 360) + 360) % 360, a / 100, b / 100]), ...more };
    }

    // ─── Easy to read ───────────────────────────────────────────────
    const linear = Float64Array.from({ length: 256 }, (_, i) => (i <= 10 ? i / 255 / 12.92 : ((i / 255 + 0.055) / 1.055) ** 2.4));
    /** How bright a colour looks, 0 to 1. */
    const lightOf = (r, g, b) => 0.2126 * linear[Math.round(r)] + 0.7152 * linear[Math.round(g)] + 0.0722 * linear[Math.round(b)];
    /** From 1, the same, to 21, black on white. */
    const between = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    const contrast = (a, b) => between(lightOf(...toRgb(a)), lightOf(...toRgb(b)));
    const levelOf = (ratio) => (ratio >= 4.5 ? 'easy' : ratio >= 3 ? 'unclear' : 'hard');

    // ─── Colours of a picture ───────────────────────────────────────
    /** The main colours of pixels (red, green, blue and how solid, one after the other), the most common first and all clearly different. */
    function mainColours(pixels, count = 6) {
        const bins = new Map();
        for (let i = 0; i < pixels.length; i += 4) {
            const key = (pixels[i] >> 4) << 8 | (pixels[i + 1] >> 4) << 4 | pixels[i + 2] >> 4;
            const bin = bins.get(key) || [0, 0, 0, 0];
            for (let k = 0; k < 3; k++) bin[k] += pixels[i + k];
            bin[3]++;
            bins.set(key, bin);
        }
        const found = [...bins.values()].map(([r, g, b, n]) => {
            const rgb = [r / n, g / n, b / n];
            return { rgb, weight: n * (1 + (Math.max(...rgb) - Math.min(...rgb)) / 64) }; // a small part in a strong colour counts too
        }).sort((a, b) => b.weight - a.weight).slice(0, 400);
        const chosen = [];
        for (let apart = 70; apart > 6 && chosen.length < count; apart *= 0.6) {
            for (const { rgb } of found) {
                if (chosen.length < count && chosen.every(other => Math.hypot(...rgb.map((value, k) => value - other[k])) >= apart)) chosen.push(rgb);
            }
        }
        return chosen.map(toHex);
    }

    return { FORMATS, toRgb, toHex, toHsb, fromHsb, toHsl, fromHsl, write, read, lightOf, between, contrast, levelOf, mainColours };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeColours;
