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
    setParts(parts) { this.total = parts.reduce((sum, part) => sum + part.length, 0); this.parts = parts; this.position = Math.max(0, Math.min(this.position, this.total - 1)); }
    show(position) { this.position = Math.max(0, Math.min(position, this.total - 1)); }
    setLayers(layers) { this.layers = layers; }
    look(source, frame) { this.looks.push(frame); }
    play() { this.playing = true; }
    stop() { this.playing = false; }
    close() {}
    sourceAt() { const part = this.parts.find(({ start, length }) => this.position < start + length); return { source: part.source, frame: part.frameOf(this.position) }; }
}

/** An editor with a file. answers: what the server says, one after the other. */
async function openEditor(answers = [READY], info = { video: {} }) {
    const toasts = [];
    const sent = [];
    const timeline = { moved() {}, grown() {}, reveal() {}, said() {} };
    const player = { edited: null, playing: () => false, time: () => 0, unload() {} };
    const page = vm.createContext({
        VideoForgeProject, CutPlayer: StandInPlayer, VideoForgeText: { keep() {}, isLoaded: () => true }, textPanel: { type() {}, render() {} }, panels: { bring() {}, render() {} }, player, timeline, setTimeout, $: () => ({ hidden: true }), effectsPanel: { group: 'joins', show() {} }, queueMicrotask,
        video: { pause() {}, addEventListener() {} }, showToast: text => toasts.push(text),
        getJson: async (url, body) => {
            sent.push([url, body]);
            return url.endsWith('/cancel') ? {} : answers.length > 1 ? answers.shift() : answers[0];
        },
    });
    const editor = vm.runInContext(`${source}\neditor;`, page);
    editor.start(editor.makeFile({ id: 'a', originalName: 'clip.mp4', size: 1, ext: '.mp4' }, info));
    await new Promise(resolve => setTimeout(resolve, 20));
    const clips = () => editor.clips.map(clip => [clip.inFrame, clip.outFrame]);
    return { editor, player, toasts, sent, clips, page };
}

test('a new text and its words are one step, and an empty one leaves with it', async () => {
    const { editor } = await openEditor();
    const words = () => editor.project.layers.filter(({ type }) => type === 'text').flatMap(({ items }) => items.map(({ text }) => text));
    const steps = () => editor.history.past.length;
    editor.seek(40);
    editor.addText();
    for (const text of ['S', 'Su', 'Summer']) editor.type(text);
    editor.endTyping();
    assert.deepEqual([words(), steps(), editor.position], [['Summer'], 1, 40]);
    editor.type('Summer!');
    editor.type('Summer!!');
    editor.endTyping();
    assert.deepEqual([words(), steps()], [['Summer!!'], 2]);
    editor.type(' ');
    editor.endTyping();
    assert.deepEqual([words(), steps()], [[], 3]);
    editor.undo();
    assert.deepEqual(words(), ['Summer!!']);
    editor.undo();
    editor.undo();
    assert.deepEqual([words(), editor.edited, steps()], [[], false, 0]);
    editor.addText(); // and nothing is typed
    editor.type('');
    editor.endTyping();
    assert.deepEqual([words(), steps(), editor.edited], [[], 0, false]);
});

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
    assert.deepEqual([editor.edited, editor.frames], [true, 700]);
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
    assert.deepEqual([editor.history.past.length, editor.edited, editor.frames], [steps + 1, true, 1000]);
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
    assert.match(toasts[0], /works with a video in the timeline/);
    assert.deepEqual(sent, []);
});

test('a player that cannot show the original gets a copy, and the edit stays', async () => {
    const { editor, sent, clips } = await openEditor([READY, { ...READY, direct: false }]);
    editor.seek(300);
    editor.split();
    editor.playerFailed({ key: 'm1' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(sent.at(-1)[1].forceCopy, true);
    assert.deepEqual([clips(), editor.position, editor.state], [[[0, 300], [300, 1000]], 300, 'ready']);
    assert.match(editor.cut.parts[0].source.url, /copy/);
    for (let i = 0; i < 2; i++) { editor.playerFailed({ key: 'm1' }); await new Promise(resolve => setTimeout(resolve, 20)); }
    assert.equal(editor.state, 'error');
});

test('ratio, picture and resolution move the picture, without stopping the playback', async () => {
    const { editor } = await openEditor([{ ...READY, displayWidth: 384, displayHeight: 288 }]);
    const fit = () => editor.cut.parts[0].source.fit;
    const { parts } = editor.cut;
    assert.deepEqual([fit(), editor.framed, editor.edited], [null, false, false]);
    editor.toggle();
    editor.pick({ ratio: '9:16', picture: 'fill' });
    assert.deepEqual([editor.playing, editor.cut.parts === parts, editor.framed, editor.edited, editor.untouched], [true, true, true, false, false]);
    assert.deepEqual([fit().size.width, fit().size.height, fit().x < 0], [162, 288, true]);
    editor.setTarget({ resolution: '1280x720', scale: 2 }); // AI makes the same picture, only larger
    assert.deepEqual([fit().size.width, fit().size.height, editor.playing], [720, 1280, true]);
    editor.setTarget(null); // only the sound
    assert.equal(editor.framed, false);
    editor.setTarget({ resolution: 'source', scale: 1 });
    editor.undo();
    assert.deepEqual([fit(), editor.framed, editor.canUndo, editor.canRedo], [null, false, false, true]);
    editor.redo();
    assert.equal(editor.project.output.ratio, '9:16');
});

// ─── Several files ──────────────────────────────────────────────────
const wait = () => new Promise(resolve => setTimeout(resolve, 20));
const SMALL = { ...READY, frames: 90, fps: '30/1', width: 640, height: 360, displayWidth: 640, displayHeight: 360, duration: 3e6, sampleRate: 48000, channels: 2, layout: 'stereo', hdr: false };

/** The first file is 1000 frames at 25 fps. More files come through placeFile() of the page. */
async function openPage() {
    const opened = await openEditor([{ ...SMALL, ...READY, displayWidth: 384, displayHeight: 288 }]);
    const { page, editor } = opened;
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const media = fs.readFileSync(path.join(__dirname, '..', 'public', 'media.js'), 'utf8');
    Object.assign(page, { exported: new Set(), view: { media: undefined, open: false }, saved: false, shown: [] });
    vm.runInContext(`const work = { hasFile: () => saved }; const openInPlayer = file => shown.push(file.name);\n${app.slice(app.indexOf('function placeFile'), app.indexOf('/** Play the original of a file'))}\n${media.slice(media.indexOf('function openMedia'), media.indexOf('// ─── Media ──'))}`, page);
    const add = async (id, info = { video: {}, duration: 3 }, answer = SMALL) => {
        const real = page.getJson;
        page.getJson = async (url, body) => (url.startsWith(`/api/edit/${id}`) ? answer : real(url, body));
        const file = editor.makeFile({ id, originalName: `${id}.mp4`, size: 1, ext: '.mp4' }, info);
        page.placeFile(file);
        await wait();
        return file;
    };
    return { ...opened, add };
}

test('the next file waits in Media, and + and undo work across files', async () => {
    const { editor, page, add, toasts } = await openPage();
    editor.seek(500);
    const file = await add('b');
    assert.deepEqual([editor.clips.length, editor.untouched, editor.canUndo, page.view.open, editor.joined], [1, true, false, true, false]);
    editor.add(file);
    // 3 seconds at 30 fps are 75 frames at 25 fps
    assert.deepEqual([editor.clips.length, editor.frames, editor.joined, editor.position, editor.selected], [2, 1075, true, 500, editor.clips[1].id]);
    const [, part] = editor.cut.parts;
    assert.deepEqual([part.source.num, part.source.frames, { ...part.source.fit.size }, part.source.fit.width, part.source.fit.height], [30, 90, { width: 384, height: 288 }, 384, 216]);
    editor.moveSelected(-1);
    assert.deepEqual([{ ...editor.project.output }.width, editor.project.output.fps, editor.frames], [640, '30/1', 1290]);
    editor.undo();
    editor.undo();
    assert.deepEqual([editor.clips.length, editor.frames, editor.listed.length], [1, 1000, 2]);

    editor.redo();
    editor.removeFile(file);
    assert.deepEqual([editor.clips.length, editor.listed.length, editor.files.length], [1, 1, 2]);
    editor.undo(); // brings the file back too
    assert.deepEqual([editor.clips.length, editor.listed.length], [2, 2]);

    const sound = await add('c', { video: null, duration: 5 });
    page.getJson = async () => ({ state: 'ready', frames: 5120, sampleRate: 48000, channels: 2, layout: 'stereo' });
    await editor.add(sound); // becomes a layer
    assert.deepEqual([editor.clips.length, editor.project.layers.at(-1).type, editor.chosen.media.frames], [2, 'sound', 5120]);
});

test('clips of a layer are moved, split and deleted, and the main video stays', async () => {
    const { editor, add, toasts, clips } = await openPage();
    const file = await add('b');
    editor.seek(100);
    await editor.addLayer(file);
    const layer = () => editor.project.layers.find(({ main }) => !main);
    const places = () => VideoForgeProject.placedLayers(editor.project).map(({ start, length }) => [start, length]);
    assert.deepEqual([editor.layered, layer().items[0].volume, places(), clips()], [true, 0, [[100, 75]], [[0, 1000]]]);
    const steps = () => editor.history.past.length;
    const before = steps();
    for (let i = 0; i < 5; i++) editor.moveSelected(1); // a key that is held
    editor.moveSelected(1, true);
    assert.equal(steps(), before);
    editor.endChange();
    assert.deepEqual([steps(), places()], [before + 1, [[115, 75]]]);
    editor.undo();
    assert.deepEqual(places(), [[100, 75]]);

    editor.split(); // the playhead is at its first picture
    assert.match(toasts.at(-1), /nothing to split/);
    editor.seek(500);
    editor.split(); // never the main video, while a layer is selected
    assert.match(toasts.at(-1), /onto the selected clip/);
    assert.equal(clips().length, 1);
    editor.seek(130);
    editor.split();
    assert.deepEqual([places(), clips()], [[[100, 30], [130, 45]], [[0, 1000]]]);
    editor.remove();
    assert.deepEqual([places(), editor.position], [[[100, 30]], 130]);

    // A drag follows the pointer from where it began, and Escape brings everything back
    editor.select(layer().items[0].id);
    const { selected: id } = editor;
    const now = steps();
    editor.startChange();
    for (const place of [200, 300, 400]) editor.tryChange(project => VideoForgeProject.moveTo(project, id, place), { isPlace: true });
    editor.undo(); // not in the middle of a drag
    assert.deepEqual(places(), [[400, 30]]);
    editor.endChange(false);
    assert.deepEqual([places(), steps()], [[[100, 30]], now]);
});

test('a locked layer says why, from everywhere', async () => {
    const { editor, add, toasts } = await openPage();
    const file = await add('b');
    await editor.addLayer(file, 0);
    const [{ id: layerId, items: [{ id }] }] = editor.project.layers;
    editor.setLayer(layerId, { locked: true });
    const { project } = editor;
    editor.seek(20);
    editor.select(id);
    const tries = {
        split: () => editor.split(), remove: () => editor.remove(), key: () => editor.moveSelected(1), trim: () => editor.startTrim(id, 'in'), drag: () => editor.startChange(),
        look: () => editor.apply(VideoForgeProject.setLook(editor.project, id, { x: 1 })), order: () => editor.moveLayer(layerId, 1), hide: () => editor.setLayer(layerId, { hidden: true }), media: () => editor.removeFile(file),
    };
    for (const [name, attempt] of Object.entries(tries)) {
        toasts.length = 0;
        attempt();
        assert.match(toasts.join(), /is locked/, name);
        assert.equal(editor.project, project, name);
    }
    editor.setLayer(layerId, { locked: false });
    editor.remove();
    assert.equal(editor.layered, false);
});

test('a layer after the end of the main video is told once, and a file that only a layer uses can be missing', async () => {
    const { editor, add, toasts, page } = await openPage();
    const file = await add('b');
    await editor.addLayer(file, 980);
    assert.match(toasts.at(-1), /not exported/);
    const count = toasts.length;
    editor.apply(VideoForgeProject.setLook(editor.project, editor.selected, { x: 1 }));
    assert.equal(toasts.length, count);
    const { project, files } = editor;
    page.getJson = async () => READY;
    editor.openProject(project, files.map(({ mediaId, name }) => editor.makeFile(mediaId === 'm1' ? { id: 'a', originalName: name } : null, null, { mediaId, state: mediaId === 'm1' ? 'waiting' : 'missing' })));
    await wait();
    assert.deepEqual([editor.state, editor.deciding.mediaId, editor.ready], ['missing', file.mediaId, false]);
    editor.split();
    assert.match(toasts.at(-1), /missing/);
});

test('after an export, the next file takes the place in the timeline as one step', async () => {
    const { editor, page, add, toasts } = await openPage();
    page.exported.add('a');
    await add('b');
    assert.deepEqual([page.shown, page.view.open, editor.clips.length, editor.frames, editor.project.output.fps], [['b.mp4'], false, 1, 90, '30/1']);
    assert.deepEqual([editor.untouched, editor.edited, editor.joined, editor.history.past.length, editor.listed.length], [true, false, false, 1, 2]);
    assert.match(toasts.at(-1), /b\.mp4 is in the timeline now\. clip\.mp4 stays in Media/);
    editor.undo();
    assert.deepEqual([editor.frames, editor.current.name], [1000, 'clip.mp4']);
    editor.redo();
    page.exported.add('b'); // disc after disc
    await add('c');
    assert.deepEqual([editor.current.name, editor.untouched, editor.listed.length], ['c.mp4', true, 3]);
});

test('no file is replaced before an export, after an edit or in a saved project', async () => {
    for (const prepare of [
        () => {},
        ({ editor, page }) => { page.exported.add('a'); editor.seek(10); editor.split(); },
        ({ editor, page }) => { page.exported.add('a'); editor.seek(10); editor.split(); editor.undo(); },
        ({ page }) => { page.exported.add('a'); page.saved = true; },
    ]) {
        const opened = await openPage();
        prepare(opened);
        await opened.add('b');
        assert.deepEqual([opened.editor.current.name, opened.editor.files.length, opened.page.view.open], ['clip.mp4', 2, true]);
    }
});

test('a file that failed does not stop the others', async () => {
    const { editor, add, toasts } = await openPage();
    const bad = await add('b', { video: {} }, { state: 'error', error: 'No frames were found.' });
    editor.add(bad);
    assert.match(toasts.at(-1), /b\.mp4 cannot be cut: No frames/);
    const good = await add('c');
    editor.add(good);
    assert.deepEqual([editor.state, editor.clips.length], ['ready', 2]);
    editor.removeFile(bad);
    assert.deepEqual([editor.files.length, editor.clips.length], [2, 2]);
});

test('a clip goes to a layer and back, each as one step, and a locked layer refuses', async () => {
    const { editor, toasts } = await openEditor();
    const rows = () => editor.project.layers.map(({ main, items }) => (main ? 'main ' : '') + items.map(({ id }) => id).join(' '));
    const steps = () => editor.history.past.length;
    editor.seek(400);
    editor.split();
    const [first, second] = editor.clips.map(({ id }) => id);
    editor.setJoin(second, { kind: 'dissolve', length: 400 });
    const before = steps();
    editor.select(second);
    editor.selectedToLayer(-1);
    assert.deepEqual([rows(), steps() - before, editor.frames, editor.selected], [[second, `main ${first}`], 1, 400, second]);
    assert.match(toasts.at(-1), /dissolve is gone/);
    const [layer] = editor.project.layers;
    editor.setLayer(layer.id, { locked: true });
    editor.selectedToLayer(1);
    assert.match(toasts.at(-1), /is locked/);
    editor.setLayer(layer.id, { locked: false });
    editor.selectedToLayer(1);
    assert.deepEqual([rows().filter(Boolean).at(-1).split(' ').length, steps() - before], [3, 4]);
    editor.undo();
    assert.deepEqual(rows(), [second, `main ${first}`]);
});

test('a selected clip of the main video always has Properties, and they stay until another video is opened', async () => {
    const { editor } = await openEditor();
    assert.equal(editor.hasProperties, false);
    editor.select(editor.clips[0].id);
    assert.deepEqual([editor.hasProperties, editor.hasClipSettings], [true, false]); // Export settings stay in front in Simple
    editor.apply(VideoForgeProject.addEffect(editor.project, editor.selected, 'warm'));
    assert.equal(editor.hasClipSettings, true);
    editor.select(null);
    assert.equal(editor.hasProperties, true);
    editor.close();
    assert.equal(editor.hasProperties, false);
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

test('joins between clips are steps, the playhead stays on them, and the user hears when one gets shorter', async () => {
    const { editor, toasts } = await openEditor();
    const joins = () => VideoForgeProject.layout(editor.project).joins.map(({ kind, side }) => [kind, side]);
    const steps = () => editor.history.past.length;
    editor.seek(400);
    editor.split();
    editor.seek(700);
    editor.split();
    const [, second, third] = editor.clips;
    editor.selectJoin(second.id);
    assert.deepEqual([editor.selected, editor.chosenJoin.index, editor.position, editor.hasProperties], [null, 1, 400, true]);
    editor.setJoin(second.id, { kind: 'dissolve', length: 1000 });
    assert.deepEqual([joins(), editor.frames, editor.position, steps()], [[['dissolve', 25]], 975, 388, 3]);

    // All values of the slider are one step
    for (const length of [1200, 1600, 2000]) assert.ok(editor.tryJoinLength(length, false));
    assert.deepEqual([joins(), editor.frames, steps()], [[['dissolve', 50]], 950, 3]);
    editor.endChange();
    assert.equal(steps(), 4);
    editor.undo();
    assert.equal(editor.frames, 975);
    editor.redo();

    editor.joinForAll();
    assert.deepEqual([joins(), toasts.at(-1)], [[['dissolve', 50], ['dissolve', 50]], 'Used on every join']);

    // Play this join stops after it
    editor.playJoin();
    assert.deepEqual([editor.playing, editor.position, editor.stopAt], [true, 325, 425]);
    editor.pause();

    // Less room: both are told, in the step of the trim
    const before = steps();
    editor.startTrim(second.id, 'out');
    editor.moveTrim(second.inFrame + 61);
    editor.endTrim();
    assert.deepEqual([joins(), steps()], [[['dissolve', 30], ['dissolve', 30]], before + 1]);
    assert.match(toasts.at(-1), /^2 joins got shorter/);
    editor.undo();
    assert.deepEqual(joins(), [['dissolve', 50], ['dissolve', 50]]);

    // Without the clip in the middle, others meet
    editor.select(second.id);
    assert.equal(editor.chosenJoin, null);
    editor.remove();
    assert.deepEqual(joins(), []);
    editor.undo();
    editor.selectJoin(third.id);
    editor.remove(); // the Delete key makes it a plain cut
    assert.deepEqual([joins(), editor.clips.length], [[['dissolve', 50]], 3]);
});

test('with a join the copies of the sound are used, and a blur box at it is said', async () => {
    const { editor, toasts, sent } = await openEditor();
    editor.seek(500);
    editor.split();
    editor.setJoin(editor.clips[1].id, { kind: 'black' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(sent.some(([url]) => url.endsWith('/sound')));
    assert.deepEqual([editor.cut.layers.hearing, editor.cut.layers.sounds.length, editor.frames], ['mixed', 2, 1000]);
    editor.apply(VideoForgeProject.addShape(editor.project, 'blur', {}, 600));
    editor.setJoin(editor.clips[1].id, { kind: 'slide' });
    assert.match(toasts.at(-1), /blur boxes stay where they are/);
    editor.setJoin(editor.clips[1].id, { kind: null });
    assert.equal(editor.project.joins, undefined);
});
