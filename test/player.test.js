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
        [Object.assign(new Error('x'), { blocked: true }), 'Windows may have blocked part of VideoForge. '],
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
