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
