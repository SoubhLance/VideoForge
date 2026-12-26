/** Every change in the editor, with the real editor.js and a stand-in for the page and the players. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const VideoForgeProject = require('../public/project');

const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'editor.js'), 'utf8');
const READY = { state: 'ready', frames: 1000, numbering: 'n1', fps: '25/1', width: 352, height: 288, hasSound: true, direct: true, damaged: [], duration: 40e6 };

class StandInPlayer {
    position = 0;
    playing = false;
    looks = [];
    open(url) { this.url = url; }
    setParts(parts) { this.total = parts.reduce((sum, part) => sum + part.out - part.in, 0); this.parts = parts; this.position = Math.max(0, Math.min(this.position, this.total - 1)); }
    show(position) { this.position = Math.max(0, Math.min(position, this.total - 1)); }
    look(frame) { this.looks.push(frame); }
    play() { this.playing = true; }
    stop() { this.playing = false; }
    close() {}
}

/** An editor with a file. answers: what the server says, one after the other. */
async function openEditor(answers = [READY], info = { video: {} }) {
    const toasts = [];
    const sent = [];
    const timeline = { moved() {} };
    const player = { edited: null, playing: () => false, time: () => 0, unload() {} };
    const page = vm.createContext({
        VideoForgeProject, CutPlayer: StandInPlayer, player, timeline, setTimeout, $: () => ({ hidden: true }),
        video: { pause() {}, addEventListener() {} }, showToast: text => toasts.push(text),
        getJson: async (url, body) => {
            sent.push([url, body]);
            return url.endsWith('/cancel') ? {} : answers.length > 1 ? answers.shift() : answers[0];
        },
    });
    const editor = vm.runInContext(`${source}\neditor;`, page);
    editor.open('a', 'clip.mp4', info);
    await new Promise(resolve => setTimeout(resolve, 20));
    const clips = () => editor.clips.map(clip => [clip.inFrame, clip.outFrame]);
    return { editor, player, toasts, sent, clips };
}

test('a drag of a trim handle is one step, and shows the edge', async () => {
    const { editor, clips } = await openEditor();
    const [{ id }] = editor.clips;
    editor.startTrim(id, 'in');
    for (const frame of [10, 50, 120]) editor.moveTrim(frame);
    editor.endTrim();
    assert.deepEqual([...editor.cut.looks], [10, 50, 120]);
    assert.deepEqual([clips(), editor.position], [[[120, 1000]], 0]);
    editor.startTrim(id, 'out');
    editor.moveTrim(600);
    editor.endTrim();
    assert.deepEqual([editor.cut.looks.at(-1), clips(), editor.position], [599, [[120, 600]], 479]);
    editor.startTrim(id, 'out');
    editor.moveTrim(5000); // back out, but not past the end of the file
    editor.endTrim();
    assert.deepEqual(clips(), [[120, 1000]]);
    editor.startTrim(id, 'out');
    editor.moveTrim(300);
    editor.endTrim(false); // Escape
    assert.deepEqual([clips(), editor.history.past.length], [[[120, 1000]], 3]);
    for (let i = 0; i < 3; i++) editor.undo();
    assert.deepEqual([clips(), editor.edited, editor.canUndo], [[[0, 1000]], false, false]);
});

test('split, delete and undo keep the playhead at a sensible place', async () => {
    const { editor, clips, toasts } = await openEditor();
    editor.seek(400);
    editor.split();
    assert.deepEqual([clips(), editor.position, editor.selected], [[[0, 400], [400, 1000]], 400, editor.clips[1].id]);
    editor.split(); // at the edge
    assert.equal(editor.clips.length, 2);
    assert.equal(toasts.length, 1);
    editor.seek(700);
    editor.split();
    editor.select(editor.clips[1].id);
    editor.seek(800);
    editor.remove();
    assert.deepEqual([clips(), editor.position, editor.selected], [[[0, 400], [700, 1000]], 500, null]);
    assert.deepEqual([editor.edited, editor.kept], [true, 0.7]);
    editor.remove();
    assert.match(toasts.at(-1), /Click a clip/);
    for (let i = 0; i < 2; i++) { editor.select(editor.clips[0].id); editor.remove(); }
    assert.deepEqual([editor.empty, editor.edited], [true, false]);
    editor.toggle();
    assert.equal(editor.playing, false);
    editor.undo();
    assert.deepEqual([clips(), editor.empty], [[[700, 1000]], false]);
    while (editor.canUndo) editor.undo();
    assert.deepEqual([clips(), editor.edited], [[[0, 1000]], false]);
    editor.redo();
    assert.equal(editor.clips.length, 2);
});

test('a move is one step, and the playhead stays on its picture', async () => {
    const { editor, player, clips, toasts } = await openEditor();
    for (const frame of [100, 300]) { editor.seek(frame); editor.split(); }
    const [first, second, third] = editor.clips.map(clip => clip.id);
    assert.equal(editor.edited, false);
    const steps = editor.history.past.length;
    editor.seek(120); // in the second clip
    editor.select(first);
    editor.move(first, 2);
    assert.deepEqual([clips(), editor.position, editor.selected], [[[100, 300], [300, 1000], [0, 100]], 20, first]);
    assert.deepEqual([editor.history.past.length, editor.edited, editor.kept], [steps + 1, true, 1]);
    editor.move(first, 2); // the same place is no step
    assert.equal(editor.history.past.length, steps + 1);
    editor.undo();
    assert.deepEqual([clips(), editor.edited], [[[0, 100], [100, 300], [300, 1000]], false]);

    editor.select(second);
    editor.moveSelected(1);
    assert.deepEqual(clips(), [[0, 100], [300, 1000], [100, 300]]);
    editor.moveSelected(1);
    assert.match(toasts.at(-1), /already the last clip/);
    editor.moveSelected(-1);
    assert.deepEqual([clips(), editor.edited, editor.history.past.length], [[[0, 100], [100, 300], [300, 1000]], false, steps + 2]);
    editor.select(null);
    editor.moveSelected(-1);
    assert.match(toasts.at(-1), /Click a clip/);

    editor.moving = true; // while the mouse holds a clip, no key changes the timeline
    editor.select(third);
    editor.remove();
    editor.split();
    editor.undo();
    assert.deepEqual([clips(), editor.history.past.length], [[[0, 100], [100, 300], [300, 1000]], steps + 2]);
});

test('a split does not stop playback, and play on the last frame starts over', async () => {
    const { editor } = await openEditor();
    editor.seek(400);
    editor.toggle();
    editor.split();
    assert.deepEqual([editor.playing, editor.position], [true, 400]);
    editor.pause();
    editor.step(Infinity);
    assert.equal(editor.position, 999);
    editor.toggle();
    assert.equal(editor.position, 0);
});

test('editing waits for the check, and says so', async () => {
    const running = { state: 'running', progress: 40, error: null };
    const { editor, player, toasts, sent } = await openEditor([running]);
    assert.deepEqual([editor.state, editor.progress, player.edited], ['running', 40, null]);
    for (const action of ['split', 'remove', 'undo']) editor[action]();
    assert.equal(toasts.length, 3);
    assert.match(toasts[0], /still being checked/);
    await editor.cancel();
    await new Promise(resolve => setTimeout(resolve, 400)); // an answer that was on its way does not matter
    assert.equal(editor.state, 'cancelled');
    assert.ok(sent.some(([url]) => url === '/api/edit/a/cancel'));
    editor.close();
});

test('sound files say that they cannot be cut', async () => {
    const { editor, toasts, sent } = await openEditor([READY], { video: null });
    assert.equal(editor.state, 'sound');
    editor.split();
    assert.match(toasts[0], /Sound files cannot be cut yet/);
    assert.deepEqual(sent, []);
});

test('a player that cannot show the original gets a copy, and the edit stays', async () => {
    const { editor, sent, clips } = await openEditor([READY, { ...READY, direct: false }]);
    editor.seek(300);
    editor.split();
    editor.playerFailed();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sent.at(-1)[1].forceCopy, true);
    assert.deepEqual([clips(), editor.position, editor.state], [[[0, 300], [300, 1000]], 300, 'ready']);
    assert.match(editor.cut.url, /copy/);
    for (let i = 0; i < 2; i++) { editor.playerFailed(); await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.equal(editor.state, 'error');
});

test('a preset keeps the look of AI upscale', () => {
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const part = app.slice(app.indexOf('const PRESETS'), app.indexOf('function presetsPage'));
    for (const look of ['natural', 'balanced', 'sharp']) {
        const options = { look, deinterlace: true };
        const presets = vm.runInNewContext(`${part}\nPRESETS.forEach(preset => { applyPreset(preset); looks.push(options.look); }); PRESETS;`,
            { options, looks: [], settingsChanged() {}, showToast() {} });
        assert.ok(presets.length > 0);
        assert.equal(options.look, look);
    }
});
