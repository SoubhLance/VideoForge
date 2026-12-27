/** The project model: every edit, undo and redo, random edits, and checks of a project from outside. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const P = require('../public/project');

const media = (more) => ({
    path: 'C:\\videos\\a.mpg', name: 'a.mpg', width: 352, height: 288, fps: '25/1', frames: 1000, numbering: '1/test', hasSound: true, size: 5, modified: 6, ...more,
});
const items = (project) => P.mainLayer(project).items;
const ranges = (project) => items(project).map(({ inFrame, outFrame }) => [inFrame, outFrame]);
/** An edit that must work. */
function edit(name, project, ...args) {
    const before = JSON.stringify(project);
    const { project: next, problem } = P[name](project, ...args);
    assert.equal(problem, null);
    assert.equal(JSON.stringify(project), before, 'the old project must not change');
    assertValid(next);
    return next;
}
function assertValid(project) {
    assert.equal(P.validate(project), null);
    const { fps } = project.output;
    let frames = 0;
    for (const item of items(project)) { // end to end, and every time comes from the frames
        assert.equal(item.start, P.toMicroseconds(frames, fps));
        assert.equal(item.in, P.toMicroseconds(item.inFrame, fps));
        assert.equal(item.out, P.toMicroseconds(item.outFrame, fps));
        frames += item.outFrame - item.inFrame;
    }
    assert.equal(P.totalFrames(project), frames);
    assert.equal(P.duration(project), P.toMicroseconds(frames, fps));
}

test('a new project keeps the whole video', () => {
    const project = P.create(media());
    assertValid(project);
    assert.deepEqual(ranges(project), [[0, 1000]]);
    assert.equal(P.isUnedited(project), true);
    assert.equal(P.exportProblem(project), null);
    assert.equal(project.media[0].duration, 40e6);
});

test('trim moves one end, stays inside the video and can go back out', () => {
    let project = P.create(media());
    project = edit('trim', project, 'i3', 'in', 100);
    project = edit('trim', project, 'i3', 'out', 300);
    assert.deepEqual(ranges(project), [[100, 300]]);
    assert.deepEqual(ranges(edit('trim', project, 'i3', 'in', -50)), [[0, 300]]);
    assert.deepEqual(ranges(edit('trim', project, 'i3', 'out', 5000)), [[100, 1000]]);
    assert.deepEqual(ranges(edit('trim', project, 'i3', 'in', 900)), [[299, 300]]); // one frame always stays
    assert.deepEqual(ranges(edit('trim', project, 'i3', 'out', 7)), [[100, 101]]);
    assert.equal(P.trim(project, 'i3', 'in', 100).project, project); // nothing changed
    assert.ok(P.trim(project, 'i3', 'in', NaN).problem);
    assert.ok(P.trim(project, 'nothing', 'in', 5).problem);
});

test('split makes two clips and says why it cannot', () => {
    const whole = P.create(media());
    const project = edit('split', whole, 'i3', 400);
    assert.deepEqual(ranges(project), [[0, 400], [400, 1000]]);
    assert.equal(new Set(items(project).map(({ id }) => id)).size, 2);
    for (const frame of [0, 1000, 1200, -1, 3.5]) {
        const result = P.split(whole, 'i3', frame);
        assert.ok(result.problem, `frame ${frame}`);
        assert.equal(result.project, whole);
    }
});

test('delete closes the gap, and the last clip can be deleted', () => {
    let project = edit('split', edit('split', P.create(media()), 'i3', 400), 'i4', 600);
    project = edit('remove', project, 'i4');
    assert.deepEqual(ranges(project), [[0, 400], [600, 1000]]);
    assert.equal(items(project)[1].start, 16e6);
    project = edit('remove', edit('remove', project, 'i3'), 'i5');
    assert.deepEqual(ranges(project), []);
    assert.match(P.exportProblem(project), /empty/);
});

test('move gives a clip another place, and nothing else changes', () => {
    const project = [100, 200, 300].reduce((all, frame) => P.split(all, items(all).at(-1).id, frame).project, P.create(media()));
    const order = (result) => items(result).map(({ id }) => id).join(' ');
    assert.equal(order(project), 'i3 i4 i5 i6');
    for (const [id, index, expected] of [['i3', 1, 'i4 i3 i5 i6'], ['i3', 3, 'i4 i5 i6 i3'], ['i6', 0, 'i6 i3 i4 i5'], ['i5', 1, 'i3 i5 i4 i6'], ['i4', 99, 'i3 i5 i6 i4'], ['i5', -4, 'i5 i3 i4 i6']]) {
        const moved = edit('move', project, id, index);
        assert.equal(order(moved), expected);
        assert.equal(P.totalFrames(moved), 1000);
        assert.equal(P.isUnedited(moved), false);
        const back = edit('move', moved, id, items(project).findIndex(item => item.id === id));
        assert.deepEqual(back, project);
        assert.equal(P.isUnedited(back), true); // so the export is the one without any edit
    }
    assert.deepEqual(P.move(project, 'i4', 1), { project, problem: null }); // it is there already
    for (const args of [['i4', 1.5], ['i4', '0'], ['i4', NaN], ['nothing', 0]]) assert.ok(P.move(project, ...args).problem);
    assert.deepEqual(P.keptParts(edit('move', project, 'i6', 1)).map(part => [part.in, part.out]), [[0, 100], [300, 1000], [100, 300]]);
});

test('a locked layer refuses every edit', () => {
    const project = P.create(media());
    const locked = { ...project, layers: [{ ...project.layers[0], locked: true }] };
    for (const result of [P.trim(locked, 'i3', 'in', 5), P.split(locked, 'i3', 5), P.remove(locked, 'i3')]) {
        assert.match(result.problem, /locked/);
        assert.equal(result.project, locked);
    }
});

test('frameAt finds the source frame at every place of the timeline', () => {
    const project = edit('remove', edit('split', edit('split', P.create(media({ frames: 30 })), 'i3', 10), 'i4', 20), 'i4');
    const shown = Array.from({ length: 21 }, (_, i) => P.frameAt(project, i)?.frame ?? null);
    assert.deepEqual(shown, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, null]);
});

test('undo and redo cover every edit, and one drag is one step', () => {
    let history = P.createHistory(P.create(media()));
    const states = [history.present];
    const step = (result) => { history = P.commit(history, result.project); states.push(history.present); };
    step(P.split(history.present, 'i3', 400));
    step(P.trim(history.present, 'i4', 'in', 450));
    for (const frame of [390, 350, 300]) history = P.drag(history, P.trim(history.present, 'i3', 'out', frame).project);
    history = P.commit(history);
    states.push(history.present);
    step(P.remove(history.present, 'i3'));
    assert.equal(history.past.length, 4);

    for (const state of states.slice(0, -1).reverse()) { history = P.undo(history); assert.deepEqual(history.present, state); }
    assert.equal(P.undo(history).present, history.present); // nothing left to undo
    for (const state of states.slice(1)) { history = P.redo(history); assert.deepEqual(history.present, state); }
    assert.equal(P.redo(history).present, history.present);

    const undone = P.undo(history);
    assert.equal(P.commit(undone, P.trim(undone.present, 'i4', 'out', 700).project).future.length, 0); // a new edit ends redo
    const dragging = P.drag(history, P.trim(history.present, 'i4', 'out', 800).project);
    assert.equal(P.cancelDrag(dragging).present, history.present);
    assert.equal(P.commit(P.drag(dragging, history.present)).past.length, history.past.length); // dragged back: no step
});

test('long random edits always leave a valid timeline, and undo goes all the way back', () => {
    let seed = 12345;
    const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };
    for (const fps of ['25/1', '30000/1001', '50/1', '15']) {
        const first = P.create(media({ fps, frames: 5000 }));
        let history = P.createHistory(first);
        for (let i = 0; i < 1500; i++) {
            const list = items(history.present);
            const item = list[random(list.length)];
            const frame = random(5200) - 100;
            const action = random(10);
            if (!item || action === 0) history = P.undo(history);
            else if (action === 1) history = P.redo(history);
            else if (action === 2) history = P.commit(history, P.remove(history.present, item.id).project);
            else if (action < 6) history = P.commit(history, P.split(history.present, item.id, item.inFrame + random(item.outFrame - item.inFrame)).project);
            else history = P.commit(history, P.trim(history.present, item.id, random(2) ? 'in' : 'out', frame).project);
            assertValid(history.present);
            const parts = P.keptParts(history.present);
            assert.equal(parts.reduce((sum, part) => sum + part.out - part.in, 0), P.totalFrames(history.present));
            assert.ok(parts.every((part, n) => !n || parts[n - 1].out !== part.in));
        }
        while (history.past.length) history = P.undo(history);
        assert.deepEqual(history.present, first);
    }
});

test('parts that touch in the source are exported as one', () => {
    let project = edit('split', edit('split', P.create(media()), 'i3', 400), 'i4', 600);
    assert.deepEqual(P.keptParts(project), [{ mediaId: 'm1', in: 0, out: 1000 }]);
    assert.equal(P.isUnedited(project), true); // only split
    project = edit('trim', project, 'i5', 'in', 601);
    assert.deepEqual(P.keptParts(project), [{ mediaId: 'm1', in: 0, out: 600 }, { mediaId: 'm1', in: 601, out: 1000 }]);
    assert.equal(P.isUnedited(project), false);
});

test('times are calculated from the frame, also after many hours', () => {
    for (const fps of ['24000/1001', '25/1', '30000/1001', '50/1', '60000/1001', '120']) {
        for (let frame = 0; frame < 4000000; frame += 9973) assert.equal(P.toFrame(P.toMicroseconds(frame, fps), fps), frame);
    }
});

test('what this version cannot render is refused, never left out', () => {
    const project = P.create(media());
    const joined = (more, item) => { // with a second file
        const { history, id } = P.addMedia(P.createHistory(project), media({ name: 'b.mp4', ...more }));
        const { project: both } = P.insert(history.present, id);
        return item ? P.trim(both, items(both)[1].id, 'out', item).project : both;
    };
    const [layer] = project.layers;
    const withLayer = (more) => ({ ...project, layers: [{ ...layer, ...more }] });
    assert.match(P.exportProblem(withLayer({ hidden: true })), /hidden/);
    assert.equal(P.exportProblem(withLayer({ hidden: true }), null), null); // only the sound is exported
    assert.equal(P.exportProblem(withLayer({ muted: true })), null);
    assert.match(P.exportProblem(withLayer({ muted: true }), null), /muted/);
    assert.match(P.exportProblem(withLayer({ items: [{ ...layer.items[0], glow: {} }] })), /glow/);
    assert.match(P.exportProblem({ ...project, layers: [{ ...layer, id: 't', type: 'sticker', main: false, name: 'Title', items: [{ id: 'x' }] }, layer] }), /Title/);
    assert.match(P.exportProblem({ ...project, output: { ...project.output, width: 100 } }), /size/);
    assert.equal(P.exportProblem(joined({ fps: '30/1' })), null);
    assert.match(P.exportProblem(joined({ hdr: true })), /b\.mp4 is an HDR video/);
    assert.match(P.exportProblem(joined({ fps: '100/1' }, 1)), /too short/);
});

test('a project from outside is checked, and its times are calculated again', () => {
    const good = P.create(media());
    const change = (edit) => { const copy = structuredClone(good); edit(copy); return P.validate(copy); };
    for (const bad of [null, 5, 'x', [], {}]) assert.ok(P.validate(bad));
    assert.match(change((p) => { p.version = P.VERSION + 1; }), /newer/);
    const wrong = [
        p => { delete p.version; }, p => { p.nextId = -1; }, p => { p.output = null; }, p => { p.output.fps = '25;rm'; }, p => { p.output.fps = '25/0'; },
        p => { p.media = []; }, p => { p.media[0].frames = 1.5; }, p => { p.media[0].numbering = ''; }, p => { p.media.push(p.media[0]); },
        p => { p.layers = {}; }, p => { p.layers = []; }, p => { p.layers[0].type = 'other'; }, p => { p.layers[0].locked = 'no'; }, p => { p.layers[0].items = null; },
        p => { p.layers[0].items[0].inFrame = -1; }, p => { p.layers[0].items[0].outFrame = 1001; }, p => { p.layers[0].items[0].outFrame = 0; },
        p => { p.layers[0].items[0].inFrame = '0'; }, p => { p.layers[0].items[0].mediaId = 'other'; }, p => { delete p.layers[0].items[0].mediaId; },
        p => { p.layers[0].items.push(p.layers[0].items[0]); }, p => { p.layers[0].items = [null]; },
    ];
    for (const edit of wrong) assert.ok(change(edit), String(edit));
    const moved = structuredClone(good);
    Object.assign(moved.layers[0].items[0], { start: 99, in: -5, out: 1 });
    assert.deepEqual(P.normalize(moved), good);
});

/** A project with these files in this order. */
function join(...list) {
    let history = P.createHistory(P.create(media(list[0])));
    for (const more of list.slice(1)) {
        const added = P.addMedia(history, media(more));
        history = P.commit(added.history, P.insert(added.history.present, added.id).project);
    }
    return history;
}

test('clips with different rates are placed from the exact time, and a split changes nothing', () => {
    const rates = ['25/1', '30000/1001', '50/1', '14985/1000', '24000/1001', '60/1'];
    for (const first of rates) {
        const { present } = join({ fps: first, frames: 101 }, ...rates.map((fps, i) => ({ fps, frames: 77 + i, name: fps })), { fps: '25/1', frames: 33 });
        const { clips, total } = P.layout(present);
        const rate = (fps) => { const [num, den] = fps.split('/').map(Number); return num / den; };
        const out = rate(present.output.fps);
        let time = 0;
        for (const { clip, start, length, frameOf, placeOf, shift, step, early } of clips) {
            const source = rate(present.media.find(({ id }) => id === clip.mediaId).fps);
            assert.ok(Math.abs(start - time * out) <= 0.500001);
            assert.ok(Math.abs(early - (start / out - time)) < 1e-9);
            for (let i = 0; i < length; i++) { // the picture in the middle of its time
                const at = (start + i + 0.5) / out - time;
                const expected = Math.min(clip.outFrame - 1, Math.floor(at * source + 1e-9));
                assert.ok([expected, Math.floor(at * source - 1e-9)].includes(frameOf(start + i)));
            }
            for (let n = 0; n < clip.outFrame; n++) assert.equal(placeOf(n), start + Math.ceil((shift + n * step[0]) / step[1])); // as FFmpeg does it
            time += clip.outFrame / source;
        }
        assert.ok(Math.abs(total - time * out) <= 0.500001);
        const shown = (project) => Array.from({ length: total }, (_, i) => { const { item, frame } = P.frameAt(project, i); return `${item.mediaId} ${frame}`; });
        const before = shown(present);
        let split = present;
        for (const { clip } of clips) for (const frame of [50, 13, 1]) if (frame < clip.outFrame) split = P.split(split, clip.id, frame).project;
        assert.deepEqual(shown(split), before);
        assert.deepEqual(P.placedParts(split).map(({ start, length }) => [start, length]), P.placedParts(present).map(({ start, length }) => [start, length]));
    }
});

test('the first clip decides the size, rate and sound, unless the user picks another', () => {
    const dvd = { width: 720, height: 576, displayWidth: 1024, displayHeight: 576, sampleRate: 48000, channels: 6, layout: '5.1(side)' };
    const vcd = { sampleRate: 44100, channels: 2, layout: 'stereo', displayWidth: 384, displayHeight: 288 };
    const { present } = join(vcd, { ...dvd, fps: '30/1' });
    const size = ({ output: { width, height, fps } }) => `${width}x${height} ${fps}`;
    assert.equal(size(present), '384x288 25/1');
    assert.deepEqual(P.soundFor(present), { sampleRate: 48000, layout: 'stereo', channels: 2 });
    assert.deepEqual(P.differences(present), { sizes: ['384x288', '1024x576'], rates: ['25/1', '30/1'], lostSound: true, larger: '1024x576', first: null });
    const picked = P.pickOutput(present, { pickedSize: '1024x576', pickedFps: '30/1' }).project;
    assert.equal(size(picked), '1024x576 30/1');
    assert.equal(P.differences(picked).first, '384x288');
    const [a, b] = items(present);
    assert.equal(size(P.move(present, b.id, 0).project), '1024x576 30/1');
    assert.equal(size(P.remove(picked, b.id).project), '352x288 25/1'); // one file keeps its own pixels
    assert.equal(size(P.remove(picked, a.id).project), '720x576 30/1');
    assert.equal(P.differences(join(vcd, vcd).present), null);
    assert.equal(P.soundFor(join(dvd, { ...dvd, hasSound: false }).present).channels, 6);
});

test('files that wait in Media change nothing, and undo never takes them away', () => {
    const start = P.commit(P.createHistory(P.create(media())), P.trim(P.create(media()), 'i3', 'out', 500).project);
    const { history, id } = P.addMedia(start, media({ name: 'b.mp4' }));
    for (const state of [history.present, P.undo(history).present]) assert.equal(state.media.length, 2);
    assertValid(history.present);
    const back = P.undo(history).present;
    assert.ok(P.isUnedited(back) && P.isUntouched(back) && !P.isJoin(back));
    const added = P.commit(history, P.insert(history.present, id, 0).project);
    assert.deepEqual(items(added.present).map(({ mediaId }) => mediaId), [id, 'm1']);
    const gone = P.removeMedia(added.present, id);
    assert.deepEqual([gone.media.length, items(gone).length], [1, 1]);
    const only = P.showOnly(history.present, id).project;
    assert.ok(P.isUntouched(only) && items(only)[0].mediaId === id);
    const sound = P.addMedia(history, { kind: 'sound', name: 'a.mp3', duration: 5e6, hasSound: true });
    assert.equal(P.validate(sound.history.present), null);
    assert.match(P.insert(sound.history.present, sound.id).problem, /Add it as a layer/);
});

test('ratio and resolution give even sizes that are never too large', () => {
    const file = (displayWidth, displayHeight) => P.create({ ...media(), width: displayWidth, height: displayHeight, displayWidth, displayHeight });
    const size = (project, output, target) => Object.values(P.frameSize(P.pickOutput(project, output).project, target)).join('x');
    const hd = file(1920, 1080);
    const fill = { picture: 'fill' };
    assert.deepEqual(['9:16', '1:1', '2.35:1', '16:9'].map(ratio => size(hd, { ratio, ...fill })), ['608x1080', '1080x1080', '1920x818', '1920x1080']);
    assert.deepEqual(['9:16', '1:1', '2.35:1'].map(ratio => size(hd, { ratio })), ['1920x3414', '1920x1920', '2538x1080']);
    const box = { resolution: '1920x1080', scale: 2 };
    assert.deepEqual(['9:16', '1:1', '2.35:1', 'original'].map(ratio => size(hd, { ratio, ...fill }, box)), ['1080x1920', '1080x1080', '1920x816', '1920x1080']);
    for (const [w, h] of [[352, 288], [353, 241], [768, 576], [1080, 1920], [4096, 2160]]) {
        for (const ratio of Object.keys(P.RATIOS).slice(1)) for (const picture of P.PICTURES) for (const resolution of ['source', '854x480', '1280x720', '3840x2160']) {
            const { width, height } = P.frameSize(P.pickOutput(file(w, h), { ratio, picture }).project, { resolution });
            assert.ok(width % 2 === 0 && height % 2 === 0, `${width}x${height}`);
            assert.ok(Math.abs(width / height / P.RATIOS[ratio] - 1) < 0.01, `${ratio}: ${width}x${height}`);
            if (resolution === 'source') continue;
            const [long, short] = resolution.split('x').map(Number);
            assert.ok(Math.max(width, height) <= long && Math.min(width, height) <= short);
        }
    }
    assert.equal(P.isUntouched(P.pickOutput(hd, { ratio: '1:1' }).project), false);
    assert.match(P.validate(P.pickOutput(hd, { ratio: '4:1' }).project), /ratio/);
    assert.match(P.validate(P.pickOutput(hd, { ratio: 'toString' }).project), /ratio/);
});

test('a project of the version before gets what it did not know', () => {
    const { displayWidth, displayHeight, sampleRate, channels, layout, hdr, ...known } = P.create(media()).media[0];
    const old = { ...P.create(media()), version: 1, output: { width: 352, height: 288, fps: '25/1' }, media: [known] };
    assert.equal(P.validate(P.upgrade(old)), null);
    const { ratio, picture, ...output } = P.create(media()).output; // version 2 had no ratio
    const two = P.upgrade({ ...P.create(media()), version: 2, output: { ...output, pickedSize: '1x1' } });
    assert.deepEqual([P.validate(two), two.output.ratio, two.output.picture, two.output.pickedSize], [null, 'original', 'fit', '1x1']);
    const facts = { ...known, displayWidth: 384, displayHeight: 288, sampleRate: 44100, channels: 2, layout: 'stereo', hdr: false };
    const { project, change } = P.renumber(P.upgrade(old), 'm1', facts);
    assert.equal(change, null); // nothing the user has to know
    assert.equal(project.media[0].displayWidth, 384);
});

test('the same file works in the page', () => {
    const context = vm.createContext({});
    vm.runInContext(`${['fonts', 'effects', 'project'].map(name => fs.readFileSync(path.join(__dirname, `../public/${name}.js`), 'utf8')).join('\n')}\nthis.result = VideoForgeProject.VERSION;`, context);
    assert.equal(context.result, P.VERSION);
});

/** A project of 1000 frames at 25 fps with a video on top (50 fps, id i5) and a sound (id i8). */
function layered() {
    let history = P.createHistory(P.create(media()));
    let project = history.present;
    const ids = {};
    for (const [name, more] of Object.entries({ top: { fps: '50/1', frames: 200 }, sound: { kind: 'sound', fps: P.SOUND_FPS, frames: 4000, sampleRate: 44100, channels: 2, layout: 'stereo' } })) {
        const added = P.addMedia(history, media({ name, path: name, ...more }));
        history = added.history;
        ids[name] = added.id;
    }
    project = edit('addLayer', history.present, ids.top, 100);
    const top = project.layers[0].items[0].id;
    project = edit('addLayer', project, ids.sound, 990);
    return { project, ids, top, sound: project.layers.at(-1).items[0].id };
}
const placed = (project, id) => { const { start, length } = P.placedLayers(project).find(({ item }) => item.id === id); return [start, length]; };

test('clips in other layers keep their place, whatever happens to the main video', () => {
    const { project, ids, top, sound } = layered();
    assert.deepEqual([placed(project, top), placed(project, sound)], [[100, 100], [990, 100]]);
    assert.equal(P.find(project, top).item.volume, 0); // a video on top is muted at first
    assert.equal(P.endOf(project), 1090);
    assert.deepEqual(P.pastEnd(project).map(({ item }) => item.id), [sound]);
    assert.equal(P.exportProblem(project), null); // it may be exported
    const main = items(project)[0].id;
    const short = edit('trim', project, main, 'out', 150);
    assert.deepEqual([placed(short, top), placed(short, sound), P.pastEnd(short).length], [[100, 100], [990, 100], 2]);
    const empty = edit('remove', project, main);
    assert.equal(empty.layers.length, 3);
    assert.match(P.exportProblem(empty), /empty/);

    // Gaps, and a neighbour that is never covered
    let two = edit('addLayer', project, ids.top, 150, project.layers[0].id);
    const second = two.layers[0].items[1].id;
    assert.deepEqual(placed(two, second), [200, 100]);
    two = edit('moveTo', two, second, 400);
    assert.deepEqual([placed(two, top), placed(two, second)], [[100, 100], [400, 100]]);
    assert.deepEqual(placed(edit('moveTo', two, second, 120), second), [200, 100]);
    assert.deepEqual(placed(edit('moveTo', two, second, 20), second), [0, 100]); // the nearest free place is in front
    const cut = edit('trim', two, second, 'in', 40);
    assert.deepEqual(placed(cut, second), [420, 80]); // the pictures stay where they are
    assert.equal(edit('remove', edit('remove', two, second), top).layers.length, 2); // an empty layer goes
});

test('a split layer shows the same pictures and has the same sound', () => {
    const { project, top, sound } = layered();
    const shown = (one) => Array.from({ length: 100 }, (_, i) => P.placedLayers(one).filter(({ layer, start, length }) => layer.type === 'video' && 100 + i >= start && 100 + i < start + length).map(({ frameOf }) => frameOf(100 + i)));
    const parts = edit('split', edit('split', project, top, 77), top, 30);
    assert.equal(parts.layers[0].items.length, 3);
    assert.deepEqual(shown(parts), shown(project));
    const faded = edit('setLook', project, sound, { fadeIn: 1, fadeOut: 2, volume: 60 });
    const [first, last] = edit('split', faded, sound, 1500).layers.at(-1).items;
    assert.deepEqual([first.fadeIn, first.fadeOut, last.fadeIn, last.fadeOut, first.volume, last.volume], [1, 0, 0, 2, 60, 60]);
});

test('a locked layer cannot be changed in any way, and says why', () => {
    const { project, ids, top } = layered();
    const [layer] = project.layers;
    const main = P.mainLayer(project);
    const locked = edit('setLayer', edit('setLayer', project, layer.id, { locked: true }), main.id, { locked: true });
    const before = JSON.stringify(locked);
    const tries = [
        ['trim', top, 'in', 5], ['trim', top, 'out', 50], ['split', top, 50], ['remove', top], ['moveTo', top, 5], ['setLook', top, { x: 5 }], ['addLayer', ids.top, 500, layer.id],
        ['setLayer', layer.id, { hidden: true }], ['setLayer', layer.id, { muted: true }], ['moveLayer', layer.id, 1],
        ['trim', items(project)[0].id, 'out', 5], ['remove', items(project)[0].id], ['split', items(project)[0].id, 5], ['insert', ids.top],
    ];
    for (const [name, ...args] of tries) {
        const { project: same, problem } = P[name](locked, ...args);
        assert.match(problem || '', /locked/, name);
        assert.equal(JSON.stringify(same), before);
    }
    assert.match(P.whyKeepMedia(locked, ids.top), /locked/);
    assert.equal(P.whyKeepMedia(locked, ids.sound), null);
    edit('setLook', edit('setLayer', locked, layer.id, { locked: false }), top, { x: 5 });
});

test('every edit of a layer is one step back, and a whole drag too', () => {
    const { project, top, sound } = layered();
    let history = P.createHistory(project);
    const steps = [project];
    const does = (name, ...args) => { history = P.commit(history, edit(name, history.present, ...args)); steps.push(history.present); };
    does('setLook', top, { x: 5, y: 7 });
    does('moveTo', sound, 300);
    does('moveLayer', project.layers[0].id, 2);
    does('setLayer', project.layers[0].id, { locked: true });
    does('setLayer', project.layers[0].id, { locked: false });
    does('remove', top);
    history = P.addMedia(P.commit(P.drag(P.drag(history, edit('moveTo', history.present, sound, 310)), edit('moveTo', history.present, sound, 320))), media({ name: 'late', path: 'late' })).history;
    for (const step of steps.reverse()) {
        history = P.undo(history);
        assert.deepEqual(history.present.layers, step.layers);
    }
    while (history.future.length) history = P.redo(history);
    assert.deepEqual(placed(history.present, sound), [320, 100]);
});

test('a clip on top has the same place in every size, and old projects still open', () => {
    const item = { x: 60, y: 10, w: 30, angle: 20, round: 50, opacity: 40 };
    const [small, large] = [1, 4].map(n => P.placeLayer({ width: 480 * n, height: 270 * n }, media({ displayWidth: 640, displayHeight: 360 }), item));
    for (const key of ['x', 'y', 'width', 'height', 'radius']) assert.ok(Math.abs(large[key] / 4 - small[key]) <= 0.51, key);
    assert.deepEqual([large.angle, large.opacity, large.radius], [20, 0.4, large.height / 4]);
    const now = P.create(media());
    for (const version of [1, 2, 3, 4, 5]) {
        const old = structuredClone(now);
        old.version = version;
        if (version < 3) { delete old.output.ratio; delete old.output.picture; }
        const opened = P.upgrade(old);
        assertValid(opened);
        assert.deepEqual([P.normalize(opened).layers, P.isLayered(opened)], [now.layers, false]);
    }
});

test('a crop is kept inside the picture, and decides the size of the export only for the first clip', () => {
    const source = media({ width: 352, height: 288, displayWidth: 384, displayHeight: 288 });
    const project = P.create(source);
    const crop = { x: 15, y: 9, width: 300, height: 250 };
    const { project: cropped, problem } = P.setCrop(project, 'i3', { crop, turn: 0 });
    assert.equal(problem, null);
    assertValid(cropped);
    const [item] = items(cropped);
    assert.ok(Object.values(item.crop).every(value => value % 2 === 0));
    assert.deepEqual(P.fitCrop(source, { x: -5, y: 280, width: 900, height: 3 }), { x: 0, y: 256, width: 352, height: 32 });
    assert.equal(P.fitCrop(source, { x: 0, y: 0, width: 352, height: 288 }), null);
    const { displayWidth, displayHeight } = P.seen(source, item);
    assert.deepEqual([P.frameSize(cropped), P.isFramed(cropped), P.isUntouched(cropped), P.isUnedited(cropped)], [{ width: displayWidth, height: displayHeight }, true, false, true]);
    // Turned: width and height change places, and the crop still belongs to the picture as it is in the file
    const turned = P.setCrop(cropped, 'i3', { crop: item.crop, turn: 90 }).project;
    assert.deepEqual(P.frameSize(turned), { width: displayHeight, height: displayWidth });
    for (const turn of [0, 90, 180, 270]) {
        const size = turn % 180 ? { width: 288, height: 352 } : { width: 352, height: 288 };
        assert.deepEqual(P.turnRect(P.turnRect(item.crop, source, turn), size, (360 - turn) % 360), item.crop);
    }
    // A split keeps it, and only the first clip decides the size
    const two = P.split(cropped, 'i3', 20).project;
    assert.deepEqual([P.keptParts(two).length, items(two)[1].crop], [1, item.crop]);
    const second = P.setCrop(two, items(two)[1].id, { crop: null, turn: 0 }).project;
    assert.deepEqual([P.keptParts(second).length, P.frameSize(second)], [2, P.frameSize(cropped)]);
    // Nothing at all brings the project back that was there before
    assert.deepEqual(P.setCrop(cropped, 'i3', { crop: null, turn: 0 }).project, project);
    assert.equal(P.setCrop(project, 'i3', { crop: null, turn: 0 }).project, project);
    const locked = P.setLayer(project, 'l2', { locked: true }).project;
    assert.match(P.setCrop(locked, 'i3', { crop, turn: 0 }).problem, /is locked/);
    for (const bad of [{ crop: { x: 0, y: 0, width: 400, height: 50 } }, { crop: {} }, { turn: 45 }, { crop: null }, { crop: { ...crop, more: 1 } }]) {
        const broken = structuredClone(project);
        Object.assign(items(broken)[0], bad);
        assert.match(P.validate(broken), /crop/, JSON.stringify(bad));
    }
});

test('what is left of a cropped layer stays where it was', () => {
    let { history, id } = P.addMedia(P.createHistory(P.create(media({ width: 640, height: 480 }))), { ...media({ name: 'top' }), width: 640, height: 360, displayWidth: 640, displayHeight: 360 });
    let project = P.addLayer(history.present, id, 0).project;
    const [{ item: { id: top } }] = P.placedLayers(project);
    const frame = { width: 6400, height: 4800 }; // so rounding cannot hide anything
    for (const angle of [0, 30]) {
        project = P.setLook(project, top, { x: 20, y: 30, w: 50, angle }).project;
        const middle = (one) => { const { x, y, width, height } = P.placeLayer(frame, one.media, one.item); return [x + width / 2, y + height / 2, width, height]; };
        const before = middle(P.placedLayers(project)[0]);
        // The right half: its middle is a quarter of the width to the right, along the angle
        const [cx, cy, width, height] = middle(P.placedLayers(P.setCrop(project, top, { crop: { x: 320, y: 0, width: 320, height: 360 }, turn: 0 }, frame).project)[0]);
        const turn = angle * Math.PI / 180;
        const wanted = [before[0] + before[2] / 4 * Math.cos(turn), before[1] + before[2] / 4 * Math.sin(turn), before[2] / 2, before[3]];
        for (const [i, value] of [cx, cy, width, height].entries()) assert.ok(Math.abs(value - wanted[i]) < 2, `${angle}: ${value} ${wanted[i]}`);
        const turned = middle(P.placedLayers(P.setCrop(project, top, { crop: null, turn: 90 }, frame).project)[0]);
        for (const [i, value] of turned.entries()) assert.ok(Math.abs(value - [before[0], before[1], before[3], before[2]][i]) < 2);
    }
});

test('a clip goes to another layer and back, and never covers or cuts another one', () => {
    let project = P.create(media({ frames: 300 }));
    project = P.split(P.split(project, 'i3', 100).project, 'i4', 200).project;
    const [a, b, c] = items(project).map(({ id }) => id);
    project = P.addEffect(P.setJoin(P.setJoin(project, b, { kind: 'dissolve' }).project, c, { kind: 'black' }).project, b, 'sepia').project;
    project = P.setCrop(project, b, { crop: { x: 0, y: 0, width: 160, height: 160 }, turn: 0 }).project;

    // Out of the main video: the gap closes, both joins are gone, and the picture is as large as it was
    const up = P.toLayer(project, b, { index: 0, place: 90 });
    assertValid(up.project);
    const [layer] = up.project.layers;
    assert.deepEqual([layer.main, items(up.project).map(({ id }) => id), P.totalFrames(up.project), up.project.joins], [false, [a, c], 200, undefined]);
    const [moved] = layer.items;
    assert.deepEqual([moved.id, moved.inFrame, moved.outFrame, moved.volume, moved.crop, moved.effects.length, placed(up.project, b)], [b, 100, 200, 100, P.find(project, b).item.crop, 1, [90, 100]]);
    const frame = P.frameSize(up.project);
    const [inMain, onTop] = [P.place(P.frameSize(project), P.seen(P.find(project, b).media, moved)), P.placeLayer(frame, P.find(project, b).media, moved)];
    for (const key of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(inMain[key] - onTop[key]) <= 1, `${key}: ${inMain[key]} ${onTop[key]}`);
    assert.equal(P.joinChanges(project, up.project).length, 2);

    // Back, between the two: its looks are reset, and the user is told
    const small = P.setLook(up.project, b, { x: 10, w: 20, volume: 0 }).project;
    const back = P.toLayer(small, b, { layerId: P.mainLayer(small).id, border: 1 });
    assertValid(back.project);
    assert.match(back.note, /were reset/);
    assert.deepEqual([back.project.layers.length, items(back.project).map(({ id }) => id), Object.keys(P.find(back.project, b).item).sort()], [1, [a, b, c], ['crop', 'effects', 'id', 'in', 'inFrame', 'mediaId', 'out', 'outFrame', 'start']]);

    // A place that is taken: the nearest free one
    const two = P.addLayer(up.project, 'm1', 10).project;
    const other = two.layers[0].items[0];
    const cut = P.trim(two, other.id, 'out', 50).project; // from 10 to 60
    const joined = P.toLayer(cut, other.id, { layerId: layer.id, place: 100 }).project;
    assertValid(joined);
    assert.deepEqual([joined.layers.length, placed(joined, other.id), placed(joined, b)], [2, [40, 50], [90, 100]]);

    // Refused
    const locked = P.setLayer(up.project, layer.id, { locked: true }).project;
    assert.match(P.toLayer(locked, b, { layerId: P.mainLayer(locked).id }).problem, /locked/);
    assert.match(P.toLayer(locked, a, { layerId: layer.id }).problem, /locked/);
    const one = P.remove(up.project, a).project;
    assert.match(P.toLayer(one, c, { index: 0 }).problem, /at least one clip/);
    const titled = P.addText(up.project, 'Hello', 5).project;
    const title = titled.layers[0].items[0].id;
    assert.match(P.toLayer(titled, title, { layerId: layer.id }).problem, /does not belong/);

    // With the keyboard
    assert.deepEqual(P.nextLayer(up.project, a, -1), { layerId: layer.id, place: 0 });
    assert.deepEqual(P.nextLayer(up.project, b, 1), { layerId: P.mainLayer(up.project).id, border: 1 });
    assert.match(P.nextLayer(up.project, b, -1).problem, /already/);
    assert.match(P.nextLayer(up.project, a, 1).problem, /no layer/);
    assert.deepEqual(P.nextLayer(project, a, -1), { index: 0, place: 0 });
});
