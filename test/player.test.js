/** The end of playback and the messages, with the real player.js and a stand-in for the page. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'player.js'), 'utf8');

/** A player with a 60 second video. */
function openPlayer() {
    const element = () => Object.assign(new EventTarget(), { style: {}, setAttribute() {}, removeAttribute() {}, replaceChildren(...nodes) { this.nodes = nodes; }, load() {} });
    const elements = {};
    const video = elements.video = Object.assign(element(), {
        paused: true, ended: false, seeking: false, time: 0, plays: 0,
        play() { this.paused = false; this.plays++; this.dispatchEvent(new Event('play')); return Promise.resolve(); },
        pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')); } },
        /** The browser stops by itself. */
        stopAt(time) { this.time = time; this.pause(); this.dispatchEvent(new Event('timeupdate')); },
    });
    Object.defineProperty(video, 'currentTime', { get: () => video.time, set(time) { video.time = time; video.dispatchEvent(new Event('seeking')); } });
    const page = vm.createContext({
        $: id => elements[id] ??= element(), window: new EventTarget(), setTimeout, formatClock: String, AbortController,
        el: (tag, props) => ({ tag, ...props }),
    });
    const player = vm.runInContext(`${source}\ncompare.clear = () => {}; player;`, page);
    Object.assign(player, { id: 'a', duration: 60 });
    return { player, video, page, elements, shown: () => elements.timeNow.textContent };
}

test('a stop within half a second of the end is the end', () => {
    for (const time of [59.5, 59.85, 60, 60.04]) {
        const { player, video, shown } = openPlayer();
        player.toggle();
        video.stopAt(time);
        assert.equal(player.finished, true, `${time}`);
        assert.equal(shown(), '60');
        player.toggle(); // like after a normal end
        assert.deepEqual([video.time, video.plays, player.finished], [0, 2, false]);
    }
});

test('a stop before that is a normal pause', () => {
    const { player, video, shown } = openPlayer();
    player.toggle();
    video.stopAt(59.4);
    assert.equal(player.finished, false);
    assert.equal(shown(), '59.4');
    player.toggle();
    assert.equal(video.time, 59.4); // goes on
});

test('after a jump, play starts at the new place', () => {
    const { player, video } = openPlayer();
    player.toggle();
    video.stopAt(59.9);
    player.seek(59.7);
    player.toggle();
    assert.equal(video.time, 59.7);
});

test('playback that hangs just before the end stops', async () => {
    for (const [time, finished] of [[59.8, true], [30, false]]) { // in the middle it only waits for data
        const { player, video } = openPlayer();
        player.toggle();
        video.time = time;
        video.dispatchEvent(new Event('waiting'));
        await new Promise(resolve => setTimeout(resolve, 600));
        assert.deepEqual([video.paused, player.finished], [finished, finished]);
    }
});

test('the message tells a blocked player from a file that cannot be shown', async () => {
    for (const [error, expected] of [
        [Object.assign(new Error('Windows blocked FFmpeg (ffmpeg.exe).'), { blocked: true }), 'Windows blocked FFmpeg (ffmpeg.exe). '],
        [new Error('x'), 'There is no preview for this file. You can still export it.'],
    ]) {
        const { player, page, elements } = openPlayer();
        page.request = () => Promise.reject(error); // what the server answers
        const stream = Object.assign(vm.runInContext('Object.create(StreamSource.prototype)', page), {
            id: 'a', duration: 60, loading: new AbortController(), media: { readyState: 'ended' }, buffer: { updating: false, remove() {} }, close() {},
        });
        player.stream = stream;
        await stream.load(0);
        const [text, link] = elements.previewMessage.nodes;
        assert.equal(text, expected);
        assert.equal(elements.previewMessage.hidden, false);
        if (!error.blocked) assert.equal(link, '');
        else {
            // The link must lead to a heading that exists
            const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
            const anchors = [...readme.matchAll(/^#+ (.+)$/gm)].map(([, title]) => title.trim().toLowerCase().replace(/[^\w\- ]/g, '').replaceAll(' ', '-'));
            assert.ok(anchors.includes(new URL(link.href).hash.slice(1)), link.href);
        }
    }
});

test('the players behind the picture can never be seen, whatever the zoom', () => {
    const read = name => fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
    // Every player of the clips, the layers and the crop is in the one covered box
    const places = [];
    const place = name => ({ append: (...nodes) => places.push(...nodes.map(({ tag }) => [name, tag])), before: (...nodes) => places.push(...nodes.map(({ tag }) => [name, tag])) });
    const sound = { gain: {}, connect: () => sound };
    class AudioContext { destination = {}; createGain() { return sound; } createMediaElementSource() { return sound; } }
    const page = vm.createContext({ $: place, AudioContext, EventTarget, SoundPlayer: class {}, el: tag => ({ tag, setAttribute() {}, addEventListener() {} }) });
    const canvas = { ...place('canvas'), getContext: () => ({}) };
    page.canvas = canvas;
    vm.runInContext(`${read('still.js')}\n${read('layer-player.js')}\n${read('cut-player.js')}\nStillVideo.get = () => new Promise(() => {});\nconst { layers } = new CutPlayer(canvas, {});\nlayers.take({ url: 'a', source: {} });\nlayers.take({ url: 'b', source: { isStill: true } }); // a photo needs no player in the page`, page);
    assert.deepEqual(places, Array(3).fill(['players', 'video']));
    assert.match(read('cropper.js'), /\$\('players'\)\.append\(this\.video\)/);

    // The box has a cover of its own, which stays where it is when the canvas gets smaller
    const css = read('styles.css');
    const rules = [...css.replace(/\/\*[^]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, names, text]) => [names.split(',').map(name => name.trim()), text]);
    const rulesFor = name => rules.filter(([names]) => names.includes(name)).map(([, text]) => text).join(';');
    const cover = rulesFor('.players::after');
    for (const part of [/position: absolute/, /inset: 0/, /background: #[0-9a-f]{6};/, /content: ''/]) assert.match(cover, part);
    assert.ok(rules.every(([names, text]) => !names.some(name => name.includes('.players')) || !/transform|--view|opacity|display/.test(text)));
    const html = read('index.html');
    const order = ['id="players"', 'id="video"', 'id="cutView"'].map(text => html.indexOf(text));
    assert.ok(order[0] > 0 && order[0] < order[1] && order[1] < order[2], 'the picture is in front of the cover');
});
