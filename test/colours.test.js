/** The colours of the picker: written, read back, and compared for the meter. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Colours = require('../public/colours');

test('every way to write a colour is read back as the same colour', () => {
    for (const color of ['#000000', '#ffffff', '#f9b17a', '#3d5a80', '#010203', '#808080', '#ff00fe']) {
        assert.equal(Colours.fromHsb(Colours.toHsb(color)), color);
        for (const format of ['Hex', 'RGB', 'CSS']) assert.equal(Colours.read(format, Colours.write(format, color, 100)).color, color, `${format} ${color}`);
        for (const format of ['HSL', 'HSB']) { // these are whole numbers, so a colour may be a little off
            const [found, wanted] = [Colours.read(format, Colours.write(format, color, 100)).color, color].map(Colours.toRgb);
            found.forEach((value, i) => assert.ok(Math.abs(value - wanted[i]) <= 4, `${format} ${color}`));
        }
    }
});

test('what is not a colour is ignored', () => {
    const none = () => null;
    for (const [format, text] of [['Hex', ''], ['Hex', '#12'], ['Hex', 'ghijkl'], ['RGB', '1, 2'], ['RGB', '256, 0, 0'], ['RGB', '-1, 0, 0'], ['CSS', 'url(x)'], ['CSS', 'nocolour'], ['HSL', '10, 200%, 50%'], ['HSB', 'a, b, c']]) {
        assert.equal(Colours.read(format, text, none), null, `${format} ${text}`);
    }
});

test('the meter has three levels', () => {
    assert.equal(Math.round(Colours.contrast('#ffffff', '#000000')), 21);
    assert.deepEqual([4.5, 4.49, 3, 2.99].map(Colours.levelOf), ['easy', 'unclear', 'unclear', 'hard']);
});

test('Fix it keeps light and dark letters, moves a middle tone first, and always ends with something readable', () => {
    const Project = require('../public/project');
    Object.assign(globalThis, { VideoForgeColours: Colours, VideoForgeProject: Project, VideoForgeShape: { isSeen: paint => Boolean(paint && !paint.hidden && paint.opacity) } });
    const { waysFor } = require('../public/meter');
    const letters = color => ({ opacity: 100, fill: Project.paint('fill', { color }), outline: null });
    for (const [color, outline] of [['#ffffff', '#000000'], ['#ffd84d', '#000000'], ['#101010', '#ffffff']]) {
        const [first] = waysFor(letters(color));
        assert.deepEqual([first.fill, first.outline.color, first.outline.width], [undefined, outline, 3]);
    }
    for (const color of ['#808080', '#e8703a', '#3d6ab0', '#c8402f']) {
        const ways = waysFor(letters(color));
        assert.ok(ways[0].fill.color !== color && !ways[0].outline);
        assert.ok(Math.max(...['#000000', '#ffffff'].map(end => Colours.contrast(ways[0].fill.color, end))) >= 9);
        assert.equal(ways.find(({ outline }) => outline).outline.width, 3);
        assert.deepEqual([ways.at(-1).fill.color, ways.at(-1).outline.color, ways.at(-1).outline.width], ['#ffffff', '#000000', 12]);
    }
});
