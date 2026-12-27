/**
 * timeline.js - The timeline panel: clips, playhead, ruler, zoom, trim handles and small pictures.
 * It shows what is in editor.js and calls it for every change. A file that is not ready for
 * editing is one plain clip, which can be played and searched, but not changed.
 *
 * A clip has a file of its own, so its pictures, wave and damage come from there.
 *
 * All places are in seconds, and "scale" is pixels for one second. Only what is in view is made.
 */
const MOVE_DISTANCE = 6; // pixels until a press on a clip is a drag. A hand that shakes stays below.
const MOVE_EDGE = 32;    // pixels from the side of the view where a dragged clip scrolls it
const SNAP_DISTANCE = 8; // pixels from which a dragged clip jumps to an edge or the playhead
const TIMELINE_SIDE = 8; // room beside the first and the last frame for the handle of the playhead. Also in styles.css.

const timeline = {
    hadProperties: false,
    scale: 0,
    fitted: true,   // the scale follows the window
    fitFor: 0,      // seconds that fill the view then. An edit does not change the scale.
    drag: null,     // { move(clientX), end(keep) } while the pointer is down
    pointer: 0,     // last clientX of the drag
    free: false,    // Alt is held, so nothing snaps
    clickedAt: null, // clientX of the last click on a clip, until the pointer leaves that place
    planned: false,
    room: 0,        // width of everything in pixels, or 0 if it fits
    clips: new Map(), // id → { node, pictures, damage }
    rows: new Map(),  // id of a layer → { row, lane, wave, head, ... }. The lane of the main video is always in the page.
    damage: [],       // [{ from, to }] reported by an export, for a file that is not ready
    shownFor: null,   // editor.session the panel was set up for

    // ─── Places ─────────────────────────────────────────────────────
    get total() { return editor.project ? editor.seconds(editor.frames) : player.duration; },
    /** Up to the end of the last clip in any layer. The playhead only goes to the end of the main video. */
    get length() { return editor.layered ? editor.seconds(VideoForgeProject.endOf(editor.project)) : this.total; },
    get fps() { return editor.project ? editor.fps() : 25; },
    get width() { return $('tlView').clientWidth - 2 * TIMELINE_SIDE; },

    /** Where the playhead is. While a clip is trimmed, it is at the edge that moves. */
    get time() {
        if (!editor.project || !player.edited) return player.finished ? player.duration : video.currentTime;
        if (editor.trimming) {
            const clip = this.clipOf(editor.trimming.id);
            return editor.trimming.edge === 'in' ? clip.start : clip.start + clip.length;
        }
        return editor.finished ? this.total : editor.seconds(editor.position);
    },

    /**
     * [{ id, start, length, from, whole, skip }]: from is where it starts in the file. Where two clips overlap, each has its half here.
     * whole: with all of the overlaps. skip: what the clip in front of it covers. All in seconds.
     */
    list() {
        if (!editor.project) return player.duration ? [{ id: 'file', start: 0, length: player.duration, whole: player.duration, skip: 0, from: 0 }] : [];
        const placed = VideoForgeProject.layout(editor.project).clips;
        // The start of a clip follows the pointer while it is moved. The gap closes at the end of the drag.
        let gap = 0;
        return editor.clips.map((item, i) => {
            if (this.drag?.trim?.id === item.id && this.drag.trim.edge === 'in') gap = Math.max(0, item.inFrame - this.drag.trim.first);
            const { start, length, from, to } = placed[i].clip === item ? placed[i] : { start: 0, length: 0, from: 0, to: 0 };
            const skip = editor.seconds(from - start);
            const media = editor.project.media.find(({ id }) => id === item.mediaId);
            const [num, den = 1] = media.fps.split('/').map(Number);
            const rate = num / den; // frames of the file in a second
            if (gap) gap = (item.id === this.drag.trim.id ? item.inFrame - this.drag.trim.first : 0) / rate || gap;
            return {
                id: item.id, item, media, rate, file: editor.fileOf(item.mediaId), start: editor.seconds(from) + gap, length: editor.seconds(to - from), whole: editor.seconds(length), skip, from: item.inFrame / rate + skip,
            };
        });
    },

    /** The clips of all other layers, like list(): Map of layer id → clips. */
    layerLists() {
        const lists = new Map();
        if (!editor.layered) return lists;
        for (const { layer, item, media, start, length } of VideoForgeProject.placedLayers(editor.project)) {
            const [num, den = 1] = media.fps.split('/').map(Number);
            const rate = num / den;
            if (!lists.has(layer.id)) lists.set(layer.id, []);
            lists.get(layer.id).push({ id: item.id, item, media, layer, rate, file: editor.fileOf(item.mediaId), start: editor.seconds(start), length: editor.seconds(length), whole: editor.seconds(length), skip: 0, from: item.inFrame / rate });
        }
        return lists;
    },

    clipOf(id) { return this.list().find(clip => clip.id === id) || [...this.layerLists().values()].flat().find(clip => clip.id === id); },

    // ─── Zoom ───────────────────────────────────────────────────────
    fitScale(seconds = this.length) { return seconds ? Math.max(1, this.width - 2) / seconds : 0; },

    fit() {
        this.fitted = true;
        this.fitFor = this.length;
        $('tlView').scrollLeft = 0;
        this.render();
    },

    /** The playhead stays where it is on the screen, or comes to the middle. */
    zoom(factor) {
        const view = $('tlView');
        const longest = Math.max(0, ...this.list().map(({ media }) => (media ? media.duration / 1e6 : 0))); // room to pull a clip out again
        const least = Math.min(this.scale, this.fitScale(Math.max(this.length, longest)));
        const next = Math.max(least, Math.min(this.fps * 24, this.scale * factor)); // at most 24 pixels for one frame
        let at = this.time * this.scale - view.scrollLeft;
        if (at < 0 || at > this.width) at = this.width / 2;
        this.scale = next;
        this.fitted = false;
        this.render(); // makes room first
        view.scrollLeft = this.time * next - at;
        this.render();
    },

    /** A clip was added. The view that showed everything still does. */
    grown() {
        if (this.fitted) this.fitFor = this.length;
        this.plan();
    },

    /** Bring the playhead into view. While playing, a page at a time. */
    follow() {
        if (this.drag) return;
        const view = $('tlView');
        const x = this.time * this.scale;
        if (x >= view.scrollLeft && x <= view.scrollLeft + this.width) return;
        view.scrollLeft = x - this.width * 0.1;
    },

    // ─── Show everything ────────────────────────────────────────────
    /** Many changes in one moment are shown once. */
    plan() {
        if (this.planned) return;
        this.planned = true;
        requestAnimationFrame(() => {
            this.planned = false;
            this.render();
        });
    },

    changed() {
        if (this.shownFor !== editor.session) {
            this.shownFor = editor.session;
            this.damage = [];
            this.fitted = true;
            pictures.clear();
        }
        if (editor.ready) this.loadWaves();
        this.showTools();
        this.plan();
    },

    showTools() {
        const { state, ready, empty, selected, canUndo, canRedo, progress, error } = editor;
        $('editTools').hidden = !ready;
        $('trackName').textContent = state === 'sound' ? 'Sound' : 'Video';
        this.showLayerButton();
        $('undoBtn').disabled = !canUndo;
        $('redoBtn').disabled = !canRedo;
        // A locked layer says why. Without a selected clip, Split belongs to the main video.
        const layer = editor.project && (editor.chosen?.layer || VideoForgeProject.mainLayer(editor.project));
        const locked = layer?.locked ? `The layer ${layer.name} is locked. Unlock it first.` : '';
        $('splitBtn').disabled = empty || Boolean(locked);
        $('splitBtn').title = locked || 'Split at the playhead (S)';
        const join = editor.chosenJoin?.join;
        $('deleteBtn').disabled = (!selected && !join) || Boolean(locked);
        $('deleteBtn').title = join && !locked ? 'Make this a plain cut (Delete)' : !selected ? 'Click a clip first' : locked || 'Delete the clip (Delete)';
        const noCrop = ready && !editor.cropping ? cropper.problem() : '';
        $('cropBtn').disabled = Boolean(noCrop);
        $('cropBtn').title = noCrop || 'Crop or turn the clip (C)';
        $('cropBtn').setAttribute('aria-pressed', Boolean(editor.cropping));
        for (const id of ['zoomOutBtn', 'zoomFitBtn', 'zoomInBtn']) $(id).disabled = !this.total;

        const working = state === 'waiting' || state === 'running';
        const text = (editor.saved && {
            waiting: 'Waiting to check the video. Your cuts are shown after that.',
            running: 'Checking the video. Your cuts are shown after that.',
            cancelled: 'Your cuts can only be shown after the video is checked. Press Try again.',
            error: `Your cuts cannot be shown: ${error}`,
        }[state]) || {
            missing: 'A file is missing. Your cuts are safe, but nothing can be exported.',
            waiting: 'Waiting to check the video for cutting. You can play and export it now.',
            running: 'Checking the video for cutting. You can play and export it now.',
            cancelled: 'Cutting is off for this video. You can still play and export it.',
            error: `This video cannot be cut: ${error}`,
            sound: 'Import a video to use this as a layer. You can play and export it on its own.',
        }[state] || this.layerNote();
        $('editStatus').hidden = !text;
        if ($('editText').textContent !== text) $('editText').textContent = $('editText').title = text; // read out once
        $('editBar').hidden = !working;
        $('editBar').classList.toggle('unknown', progress === null);
        if (progress === null) $('editBar').removeAttribute('aria-valuenow');
        else $('editBar').setAttribute('aria-valuenow', progress);
        $('editBar').firstElementChild.style.width = `${progress ?? 0}%`;
        $('editPercent').textContent = working && progress !== null ? `${progress}%` : '';
        $('editCancel').hidden = !working;
        $('editRetry').hidden = !['cancelled', 'error'].includes(state);
        if (player.edited) $('playBtn').disabled = !ready || empty;
        if (editor.project) $('emptyView').hidden = !empty; // it lies on top of the picture
    },

    render() {
        const { length: total } = this;
        if (!editor.trimming && ((!editor.canUndo && !editor.canRedo) || VideoForgeProject.isUntouched(editor.project))) this.fitFor = total;
        if (this.fitted) this.scale = this.fitScale(this.fitFor);
        const content = Math.ceil(total * this.scale);
        const room = content > this.width ? content + 40 : 0;
        this.room = this.drag ? Math.max(this.room, room) : room; // a view that gets shorter would move under the pointer
        $('tlInner').style.width = this.room ? `${this.room}px` : '100%';
        const list = this.list();
        const lists = this.layerLists();
        const gone = new Set(this.clips.keys());
        const wanted = [];
        this.renderRows(lists);
        for (const layer of editor.layered ? editor.project.layers : []) if (!layer.main) this.renderClips(lists.get(layer.id) || [], this.rows.get(layer.id).lane, gone, wanted);
        this.renderClips(list, $('lane'), gone, wanted);
        this.removeClips(gone);
        if (this.shownFor !== null) joins.renderButtons(list); // not while the page is still loading
        pictures.want(wanted);
        this.renderHandles(list);
        this.renderRuler();
        this.renderWave($('wave'), list);
        for (const [id, { wave }] of this.rows) if (wave) this.renderWave(wave, lists.get(id) || []);
        this.renderOutside();
        this.renderPlayhead();
    },

    /** The rest of the layers after the end of the main video. */
    renderOutside() {
        const { total, length } = this;
        $('outside').hidden = length - total < 1e-6;
        $('outside').style.transform = `translateX(${total * this.scale}px)`;
        $('outside').style.width = `${(length - total) * this.scale}px`;
    },

    renderPlayhead() {
        const { time, total } = this;
        const head = $('playhead');
        head.hidden = !total;
        head.style.transform = `translate(${time * this.scale}px, ${$('tlView').scrollTop}px)`;
        if (player.edited || editor.state === 'missing') {
            $('timeNow').textContent = formatClock(time);
            $('timeTotal').textContent = `of ${formatClock(total)}`;
        }
        head.setAttribute('aria-valuemax', Math.round(total * 100) / 100);
        head.setAttribute('aria-valuenow', Math.round(time * 100) / 100);
        head.setAttribute('aria-valuetext', `${formatClock(time)} of ${formatClock(total)}${editor.project ? `, frame ${editor.position + 1}` : ''}`);
    },

    /** gone: ids of clips that are not there any more. wanted: gets the pictures that have to be loaded. */
    renderClips(list, lane, gone, wanted) {
        const focused = document.activeElement;
        const view = [$('tlView').scrollLeft - 200, $('tlView').scrollLeft + this.width + 200];
        for (const [i, clip] of list.entries()) {
            gone.delete(clip.id);
            const entry = this.clips.get(clip.id) || this.makeClip(clip.id);
            const { node } = entry;
            const left = clip.start * this.scale;
            const width = Math.max(1, clip.length * this.scale - (list.length > 1 || clip.layer ? 2 : 0));
            node.style.transform = `translateX(${left}px)`;
            node.style.width = `${width}px`;
            const isSelected = clip.id === editor.selected;
            node.classList.toggle('selected', isSelected);
            node.classList.toggle('short', width < 130); // only the name fits
            node.classList.toggle('narrow', width < 80);
            const length = formatClock(clip.whole);
            if (editor.project) {
                node.setAttribute('aria-pressed', isSelected);
                node.setAttribute('aria-label', `Clip ${i + 1} of ${list.length}${clip.layer ? ` in the layer ${clip.layer.name}` : ''}, ${VideoForgeProject.nameOf(clip.item, clip.media)}, ${length}`);
            }
            const outside = Boolean(clip.item && clip.item.outFrame > clip.media.frames);
            const missing = clip.file?.state === 'missing';
            node.classList.toggle('broken', missing || outside);
            node.classList.toggle('sound', clip.media?.kind === 'sound');
            node.classList.toggle('text', Boolean(clip.media?.isDrawn));
            const note = missing ? 'Missing: ' : outside ? 'After the end: ' : '';
            if (note) node.setAttribute('aria-label', `${note}clip ${i + 1} of ${list.length}, ${length}`);
            const name = clip.media ? VideoForgeProject.nameOf(clip.item, clip.media) : editor.current.name;
            entry.name.textContent = note + name;
            entry.length.textContent = length;
            const count = clip.item?.effects?.length || 0;
            entry.count.hidden = !count;
            entry.count.lastChild.textContent = count;
            if (count) node.setAttribute('aria-label', `${node.getAttribute('aria-label')}, ${count} ${count === 1 ? 'effect' : 'effects'}`);
            node.title = clip.layer ? `${name}. Drag to move. Ctrl+Left and Ctrl+Right also move the selected clip.` : editor.project && list.length > 1 ? `${name}. Drag to move. Ctrl+Left and Ctrl+Right also move the selected clip.` : '';
            // The name stays in view when the start of the clip is not
            const hidden = Math.max(0, $('tlView').scrollLeft - TIMELINE_SIDE - left);
            entry.label.style.transform = `translateX(${Math.max(0, Math.min(hidden, width - 200))}px)`;
            // The same order as on the screen, for the Tab key
            if (lane.children[i] !== node) lane.insertBefore(node, lane.children[i] ?? null);
            // After a split, the new clip is selected. The keyboard goes with it.
            if (isSelected && document.activeElement !== node && document.activeElement.classList.contains('clip')) node.focus();
            this.renderDamage(entry, clip);
            wanted.push(...this.placePictures(entry, clip, left, width, view));
        }
        if (document.activeElement === document.body && focused.isConnected && focused.closest('.clip')) focused.focus(); // it was put at another place
    },

    removeClips(gone) {
        for (const id of gone) {
            const { node } = this.clips.get(id);
            if (node.contains(document.activeElement)) $('playhead').focus({ focusVisible: true });
            node.remove();
            this.clips.delete(id);
        }
    },

    makeClip(id) {
        const entry = {
            pictures: el('div', { className: 'clip-pictures' }), damage: el('div'), label: el('div', { className: 'clip-label' }), name: el('span'), length: el('span', { className: 'num' }), images: new Map(),
            count: el('span', { className: 'clip-count' }, this.icon('M4 8h9M17 8h3M15 5.5v5M4 16h3M11 16h9M9 13.5v5', 14), ''),
        };
        entry.label.append(entry.name, entry.length, entry.count);
        entry.node = el('div', { className: 'clip' }, entry.pictures, entry.damage, entry.label);
        entry.node.dataset.clip = id;
        if (id !== 'file') {
            entry.node.setAttribute('role', 'button');
            entry.node.tabIndex = 0;
        }
        this.clips.set(id, entry);
        return entry;
    },

    /** Damaged parts keep their place in the file, whatever is cut. */
    renderDamage(entry, { from, length, file }) {
        const damaged = (file?.found?.damaged || (editor.project ? [] : this.damage)).filter(part => part.to >= from && part.from < from + length);
        entry.damage.replaceChildren(...damaged.map((part) => {
            const start = Math.max(part.from, from);
            const end = Math.min(part.to, from + length);
            const node = el('div', { className: 'damage', title: `Damaged in the file, ${formatClock(part.from)} to ${formatClock(part.to)}` });
            node.style.left = `min(${(start - from) * this.scale}px, 100% - 6px)`;
            node.style.width = `${(end - start) * this.scale}px`;
            return node;
        }));
    },

    /** Small pictures for the part of a clip that is in view. Returns what still has to be loaded. */
    placePictures(entry, clip, left, width, [viewStart, viewEnd]) {
        const size = Math.max(50, entry.pictures.clientHeight) * pictures.shape(clip.media && VideoForgeProject.seen(clip.media, clip.item));
        const tiles = [];
        if (clip.media && (!clip.file?.found || clip.media.kind === 'sound')) return []; // missing, or not counted yet
        if (clip.media?.kind === 'image') { // the same picture again and again
            const { crop, turn } = clip.item;
            const asked = [crop && `crop=${[crop.x, crop.y, crop.width, crop.height]}`, turn && `turn=${turn}`].filter(Boolean).join('&');
            for (let i = Math.max(0, Math.floor((viewStart - left) / size)); i * size < width && left + i * size < viewEnd; i++) tiles.push({ url: `/api/edit/${clip.file.id}/picture/0${asked && `?${asked}`}#${i}`, x: i * size, width: size });
        } else if (!editor.project) {
            for (let i = 0; i < 12; i++) tiles.push({ url: `/api/frame/${player.id}/${i}`, x: i * width / 12, width: width / 12 });
        } else {
            const { rate } = clip;
            const onePicture = size / this.scale * rate; // in frames
            const step = pictures.step(onePicture);
            const tile = step / rate * this.scale;
            const { inFrame, outFrame } = clip.item;
            const x = (frame) => ((frame - inFrame) / rate - clip.skip) * this.scale;
            const first = Math.floor((inFrame + (clip.skip + Math.max(0, (viewStart - left) / this.scale)) * rate) / step) * step;
            for (let frame = first; frame < Math.min(outFrame, clip.media.frames) && left + x(frame) < viewEnd; frame += step) {
                const start = Math.max(frame, inFrame); // never a picture from in front of the clip
                const { crop, turn } = clip.item;
                const asked = [step / rate > 8 && 'nearest=1', crop && `crop=${[crop.x, crop.y, crop.width, crop.height]}`, turn && `turn=${turn}`].filter(Boolean).join('&');
                tiles.push({ url: `/api/edit/${clip.file.id}/picture/${start}${asked && `?${asked}`}`, x: x(start), width: tile - x(start) + x(frame) });
            }
        }
        const missing = [];
        const old = new Set(entry.images.keys());
        for (const { url, x, width: tileWidth } of tiles) {
            let image = entry.images.get(url);
            if (!image) {
                image = el('img', { alt: '', draggable: false });
                entry.images.set(url, image);
                entry.pictures.append(image);
            }
            old.delete(url);
            image.style.transform = `translateX(${x}px)`;
            image.style.width = `${tileWidth}px`;
            if (image.getAttribute('src')) continue;
            if (pictures.loaded.has(url)) image.src = url;
            else if (!pictures.failed.has(url)) missing.push({ url, image });
        }
        for (const url of old) {
            entry.images.get(url).remove();
            entry.images.delete(url);
        }
        return missing;
    },

    renderHandles(list) {
        const { chosen } = editor;
        const clip = editor.ready && chosen && !chosen.layer.locked && (chosen.layer.main ? list.find(({ id }) => id === chosen.item.id) : this.clipOf(chosen.item.id));
        const lane = clip && (chosen.layer.main ? $('lane') : this.rows.get(chosen.layer.id).lane);
        for (const [id, edge] of [['trimIn', 'in'], ['trimOut', 'out']]) {
            const handle = $(id);
            if (!clip && handle === document.activeElement) $('playhead').focus();
            handle.hidden = !clip;
            if (!clip) continue;
            const width = Math.max(1, clip.length * this.scale - (list.length > 1 || clip.layer ? 2 : 0));
            handle.style.top = editor.layered ? `${lane.offsetTop + lane.parentNode.offsetTop * (lane.parentNode !== $('tlInner'))}px` : '';
            handle.style.height = editor.layered ? `${lane.offsetHeight}px` : '';
            const outside = width < 40 ? 12 : 0; // a small clip has no room for them
            const x = clip.start * this.scale + (edge === 'in' ? -outside : width - 12 + outside);
            handle.style.transform = `translateX(${Math.max(0, x)}px)`;
            if (clip.media.isDrawn || clip.media.kind === 'image') { // it has no file with frames
                const at = clip.start + (edge === 'in' ? 0 : clip.length);
                handle.setAttribute('aria-valuemax', Math.ceil(this.length));
                handle.setAttribute('aria-valuenow', Math.round(at * 100) / 100);
                handle.setAttribute('aria-valuetext', `At ${formatClock(at)}. It is ${formatClock(clip.length)} long.`);
                continue;
            }
            const frame = edge === 'in' ? clip.item.inFrame : clip.item.outFrame;
            handle.setAttribute('aria-valuemax', clip.media.frames);
            handle.setAttribute('aria-valuenow', frame);
            handle.setAttribute('aria-valuetext', `${formatClock(frame / clip.rate)} in the file, frame ${edge === 'in' ? frame + 1 : frame}. The clip is ${formatClock(clip.whole)} long.`);
        }
    },

    renderRuler() {
        const { scale, length: total } = this;
        if (!total) return $('ruler').replaceChildren();
        const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 18000, 36000];
        const step = steps.find(seconds => seconds * scale >= 84) || steps.at(-1);
        const parts = 5;
        const start = Math.floor(Math.max(0, $('tlView').scrollLeft - TIMELINE_SIDE) / scale / step) * step;
        const end = ($('tlView').scrollLeft + this.width + TIMELINE_SIDE) / scale;
        const ticks = [];
        for (let i = Math.round(start / step) * parts; i * step / parts <= end; i++) {
            const time = i * step / parts;
            const main = i % parts === 0;
            const tick = el('span', { className: main ? 'main' : '', textContent: main ? formatClock(time + 0.001) + (step < 1 ? `.${Math.round(time * 10) % 10}` : '') : '' });
            tick.style.transform = `translateX(${time * scale}px)`;
            ticks.push(tick);
        }
        $('ruler').replaceChildren(...ticks);
    },

    renderWave(canvas, list) {
        const width = $('tlView').clientWidth;
        const density = window.devicePixelRatio || 1;
        const waves = list.filter(({ file }) => file?.wave);
        canvas.hidden = !waves.length;
        if (!waves.length) return;
        if (canvas.width !== Math.round(width * density)) Object.assign(canvas, { width: Math.round(width * density), height: Math.round(22 * density) });
        const view = $('tlView').scrollLeft - TIMELINE_SIDE;
        const pen = canvas.getContext('2d');
        pen.setTransform(density, 0, 0, density, 0, 0);
        pen.clearRect(0, 0, width, 22);
        pen.fillStyle = '#8fc3cf';
        for (const clip of waves) {
            const { wave } = clip.file;
            const left = clip.start * this.scale - view;
            const right = left + clip.length * this.scale - 2;
            const valueAt = x => (clip.from + (x - left) / this.scale) * 100;
            // One line for every 2 pixels, always at the same places, so nothing flickers while it scrolls
            for (let x = Math.max(0, left + (left < 0 ? Math.ceil(-left / 2) * 2 : 0)); x < Math.min(width, right); x += 2) {
                let loudest = 0;
                for (let i = Math.max(0, Math.floor(valueAt(x))), end = Math.max(i + 1, valueAt(x + 2)); i < end; i++) loudest = Math.max(loudest, wave[i] || 0);
                const height = Math.max(1, Math.sqrt(loudest / 255) * 20);
                pen.fillRect(x, 11 - height / 2, 1, height);
            }
        }
    },

    /** The loudness of the files that are used, 100 values for each second. One after the other. */
    async loadWaves() {
        if (this.loadingWave) return;
        const file = editor.allUsed.find(({ found, waveAsked, state, copied }) => (found?.hasSound || (state === 'sound' && copied === 'ready')) && !waveAsked);
        if (!file) return;
        this.loadingWave = file.waveAsked = true;
        try {
            file.wave = new Uint8Array(await (await request(`/api/edit/${file.id}/wave`)).arrayBuffer());
            this.plan();
        } catch (err) { /* only decoration */ }
        this.loadingWave = false;
        if (editor.ready) this.loadWaves();
    },

    // ─── Layers ─────────────────────────────────────────────────────
    /** What the player says about the layers now, or an empty text. */
    layerNote() {
        if (!editor.layered && editor.copyingSounds) return 'Reading the sound for the joins. Until then, it does not fade across.';
        if (!editor.layered || !editor.cut?.layers) return '';
        if (editor.copyingSounds && VideoForgeProject.heardSounds(editor.project).some(({ main }) => !main)) return 'Reading the sound of the layers. Until then, only the main video is heard.';
        if (editor.playing && editor.cut.layers.tooMany) return `Only the ${LayerPlayer.MOST} layers in front are shown here. The export has all of them.`;
        if (editor.playing && editor.cut.layers.level) return 'The layers play in lower quality, to keep up. The export is not affected.';
        return '';
    },

    showLayerButton() {
        const isOpen = editor.state !== 'none' && editor.state !== 'sound' && (editor.current?.info?.video || Boolean(editor.history));
        $('layerTools').hidden = !isOpen;
        if ($('tracks').classList.contains('layered') === editor.layered && this.hadProperties === editor.hasProperties) return;
        $('tracks').classList.toggle('layered', editor.layered);
        this.hadProperties = editor.hasProperties;
        panels.render(); // it is higher with layers, and Properties open with the first layer or effect
    },

    /** The names on the left and a lane for each layer. Without layers there is only the lane of the video. */
    renderRows(lists) {
        const layers = editor.layered ? editor.project.layers : [];
        $('layerNames').hidden = !layers.length;
        $('trackHead').hidden = layers.length > 0;
        $('layerCount').textContent = `${layers.length} ${layers.length === 1 ? 'layer' : 'layers'}`;
        const gone = new Set(this.rows.keys());
        for (const [i, layer] of layers.entries()) {
            gone.delete(layer.id);
            const entry = this.rows.get(layer.id) || this.makeRow(layer);
            const isChosen = layer.items.some(({ id }) => id === editor.selected);
            const { head, name, buttons, lane, row } = entry;
            const chosen = layer.items.find(({ id }) => id === editor.selected) || layer.items[0];
            const label = ['text', 'shape', 'drawing'].includes(layer.type) && chosen ? VideoForgeProject.nameOf(chosen, { name: 'Drawing' }) : layer.name;
            const shape = layer.type === 'shape' && layer.items[0]?.shape;
            entry.select.querySelector('path').setAttribute('d', tools.ICONS[shape] || this.LAYER_ICONS[layer.main ? 'main' : layer.type]);
            name.textContent = label;
            entry.select.title = `${label}. Drag up or down to change what is in front. Ctrl+Up and Ctrl+Down also do it.`;
            entry.select.setAttribute('aria-label', `Layer ${i + 1} of ${layers.length}, ${label}${layer.locked ? ', locked' : ''}`);
            entry.select.setAttribute('aria-pressed', isChosen);
            head.classList.toggle('chosen', isChosen);
            for (const [key, button] of Object.entries(buttons)) {
                const [on, off, icons] = this.LAYER_BUTTONS[key];
                const isSilent = key === 'muted' && this.isSilent(layer);
                button.hidden = key === 'muted' && this.hasOnlyImages(layer);
                button.setAttribute('aria-pressed', layer[key] || isSilent);
                button.title = isSilent ? 'Muted, because the volume is 0. Raise it in Properties.' : layer[key] ? off : on;
                button.setAttribute('aria-label', isSilent ? `${label}: ${button.title}` : `${layer[key] ? off : on} ${label}`);
                const path = icons[Number(layer[key] || isSilent)];
                if (button.dataset.path !== path) {
                    button.dataset.path = path;
                    button.querySelector('path').setAttribute('d', path);
                }
            }
            lane.classList.toggle('locked', layer.locked);
            lane.classList.toggle('off', layer.hidden || (layer.type === 'sound' && layer.muted));
            if ($('layerHeads').children[i] !== head) $('layerHeads').insertBefore(head, $('layerHeads').children[i] ?? null);
            // The lanes lie in the same order, and the main video has a second node for its wave
            const nodes = layers.slice(0, i).reduce((sum, { main }) => sum + (main ? 2 : 1), 1); // the ruler is the first one
            if ($('tlInner').children[nodes] !== row) {
                $('tlInner').insertBefore(row, $('tlInner').children[nodes]);
                if (layer.main) row.after($('wave'));
            }
        }
        for (const id of gone) {
            const { head, row, lane } = this.rows.get(id);
            if (head.contains(document.activeElement)) $('playhead').focus();
            head.remove();
            if (lane === $('lane')) lane.classList.remove('locked', 'off');
            else row.remove();
            this.rows.delete(id);
        }
        const others = layers.filter(({ main }) => !main).length * 48;
        $('tracks').style.setProperty('--others', `${others}px`);
    },

    /** Nothing in this layer can have a sound, so there is nothing to mute. */
    hasOnlyImages: ({ items }) => items.length > 0 && items.every(({ mediaId }) => VideoForgeProject.isImage(editor.project.media.find(({ id }) => id === mediaId))),

    /** Not muted, but nothing is heard: the volume of all its clips is 0. */
    isSilent: ({ main, muted, items }) => !main && !muted && items.every(({ volume }) => volume === 0),

    /** [to switch it on, to switch it off, [icon off, icon on]] */
    LAYER_BUTTONS: {
        hidden: ['Hide', 'Show', ['M2 12s4-6.5 10-6.5S22 12 22 12s-4 6.5-10 6.5S2 12 2 12zM12 9.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6z', 'M4 5l16 14M9.5 6a10 10 0 0 1 2.5-.4C18 5.6 22 12 22 12a17 17 0 0 1-3 3.6M6 8a17 17 0 0 0-4 4s4 6.4 10 6.4a10 10 0 0 0 3.6-.7']],
        muted: ['Mute', 'Unmute', ['M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11', 'M4 9.5v5h3.5L12 18.5v-13L7.5 9.5zM16 9.5l5 5M21 9.5l-5 5']],
        locked: ['Lock', 'Unlock', ['M6 11h12v9H6zM9 11V8a3 3 0 0 1 5.8-1', 'M6 11h12v9H6zM9 11V8a3 3 0 0 1 6 0v3']],
    },
    LAYER_ICONS: { video: 'M3 5h18v14H3zM12 12h7v5h-7z', sound: 'M9 18V6l10-2v12M9 18a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zM19 16a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0z', text: 'M5 6V4h14v2M12 4v16M9 20h6', shape: 'M4 6h16v12H4z', drawing: 'M5 19l1.5-5L16 4.5l3.5 3.5L10 17.5zM14 6.5l3.5 3.5', main: 'M3 5h18v14H3zM10 9l5 3-5 3z' },

    icon(path, size = 16) {
        const icon = $('layerIcon').content.firstElementChild.cloneNode(true);
        icon.setAttribute('width', size);
        icon.setAttribute('height', size);
        icon.firstElementChild.setAttribute('d', path);
        return icon;
    },

    makeRow(layer) {
        const button = (key) => {
            const node = el('button', { type: 'button', className: 'layer-button' }, this.icon(''));
            node.dataset.path = '-';
            node.addEventListener('click', () => {
                const now = editor.project?.layers.find(({ id }) => id === layer.id);
                if (now && key === 'muted' && this.isSilent(now)) {
                    this.selectLayer(layer.id);
                    showToast('The volume is 0. Raise it in Properties to hear this layer.');
                } else if (now) editor.setLayer(layer.id, { [key]: !now[key] });
            });
            return node;
        };
        const keys = layer.type === 'sound' ? ['muted', 'locked'] : ['text', 'shape', 'drawing'].includes(layer.type) ? ['hidden', 'locked'] : ['hidden', 'muted', 'locked'];
        const entry = { name: el('span'), buttons: Object.fromEntries(keys.map(key => [key, button(key)])), wave: null };
        entry.select = el('button', { type: 'button', className: 'layer-name' }, this.icon(''), entry.name);
        entry.head = el('div', { className: `layer-head${layer.main ? ' main' : ''}`, role: 'group' }, entry.select, ...Object.values(entry.buttons));
        entry.head.dataset.layer = layer.id;
        if (layer.main) entry.lane = entry.row = $('lane');
        else {
            entry.lane = el('div', { className: 'lane' });
            entry.row = el('div', { className: 'layer-row' }, entry.lane);
            if (layer.type === 'sound') {
                entry.wave = el('canvas', { className: 'wave' });
                entry.wave.setAttribute('aria-hidden', 'true');
                entry.row.append(entry.wave);
            }
        }
        entry.lane.dataset.layer = layer.id;
        this.rows.set(layer.id, entry);
        return entry;
    },

    /** Select the clip of a layer that is at the playhead, or its first one. */
    selectLayer(layerId) {
        const layer = editor.project.layers.find(({ id }) => id === layerId);
        const at = layer.main ? VideoForgeProject.frameAt(editor.project, editor.position)?.item : layer.items.find(item => editor.frameOfLayer(item));
        const item = at || layer.items[0];
        if (!item) return;
        editor.select(item.id);
        this.render();
        this.reveal(item.id);
    },

    /** Bring a clip and its layer into view. */
    reveal(id) {
        this.render();
        const clip = this.clipOf(id);
        const view = $('tlView');
        const { lane } = this.rows.get(clip?.layer?.id) || {};
        if (!lane) return;
        const top = lane.parentNode.offsetTop;
        const { offsetHeight: ruler } = $('ruler');
        if (top - ruler < view.scrollTop) view.scrollTop = top - ruler;
        else if (top + lane.offsetHeight > view.scrollTop + view.clientHeight) view.scrollTop = top + lane.offsetHeight - view.clientHeight + 4;
        const [left, right] = [clip.start * this.scale, (clip.start + clip.length) * this.scale];
        if (right < view.scrollLeft + 40 || left > view.scrollLeft + this.width - 40) view.scrollLeft = left - 40;
        this.said(`${clip.layer.name}, at ${formatClock(clip.start)}`);
    },

    /** For a screen reader. */
    said(text) { $('moveText').textContent = text; },

    /** Drag the name of a layer up or down. A click selects its clip. */
    dragLayer(e, layerId) {
        const heads = $('layerHeads');
        const startY = e.clientY;
        const places = () => [...heads.children].map(node => node.getBoundingClientRect());
        const index = editor.project.layers.findIndex(({ id }) => id === layerId);
        let place = null;
        heads.setPointerCapture(e.pointerId);
        const move = ({ clientY }) => {
            if (place === null && Math.abs(clientY - startY) < MOVE_DISTANCE) return;
            const { locked, name } = editor.project.layers[index];
            if (locked) {
                showToast(`The layer ${name} is locked.`);
                return end(false);
            }
            const names = $('layerNames').getBoundingClientRect();
            if (clientY > names.bottom - 16) $('tlView').scrollTop += 12;
            if (clientY < names.top + 40) $('tlView').scrollTop -= 12;
            const boxes = places();
            const border = boxes.filter(({ top, height }) => clientY > top + height / 2).length;
            place = border > index ? border - 1 : border;
            const at = boxes[Math.min(border, boxes.length - 1)];
            $('layerLanding').hidden = place === index;
            $('layerLanding').style.top = `${(border === boxes.length ? at.bottom : at.top) - heads.getBoundingClientRect().top - 3}px`;
            this.rows.get(layerId).head.classList.add('leaving');
        };
        const end = (keep) => {
            heads.removeEventListener('pointermove', move);
            heads.removeEventListener('pointerup', up);
            heads.removeEventListener('pointercancel', cancel);
            document.removeEventListener('keydown', escape, true);
            $('layerLanding').hidden = true;
            this.rows.get(layerId)?.head.classList.remove('leaving');
            if (!keep) return;
            if (place === null) return this.selectLayer(layerId);
            if (place !== index) editor.moveLayer(layerId, place);
        };
        const up = () => end(true);
        const cancel = () => end(false);
        const escape = (key) => { if (key.key === 'Escape') { key.stopPropagation(); end(false); } };
        heads.addEventListener('pointermove', move);
        heads.addEventListener('pointerup', up);
        heads.addEventListener('pointercancel', cancel);
        document.addEventListener('keydown', escape, true);
    },

    // ─── Snapping ───────────────────────────────────────────────────
    /** Where something that is dragged can snap to, in seconds: the playhead, and both ends of all clips but these. */
    snapTimes(without) {
        const clips = [...this.list(), ...[...this.layerLists().values()].flat()].filter(({ id }) => !without.includes(id));
        return [0, this.time, ...clips.flatMap(({ start, length }) => [start, start + length])];
    },

    /** How far to move so that one of the edges is on one of the times: { by, at }, or null. Alt turns it off. */
    snap(edges, times) {
        if (this.free) return null;
        const all = edges.flatMap(edge => times.map(at => ({ by: at - edge, at })));
        const best = all.reduce((nearest, one) => (Math.abs(one.by) < Math.abs(nearest.by) ? one : nearest));
        return Math.abs(best.by) * this.scale <= SNAP_DISTANCE ? best : null;
    },

    /** A line where it snapped, if an edge of the clip really is there. */
    showSnap(at, id) {
        const clip = at === null ? null : this.clipOf(id);
        const isThere = Boolean(clip) && [clip.start, clip.start + clip.length].some(edge => Math.abs(edge - at) < 0.75 / this.fps);
        $('snapLine').hidden = !isThere;
        if (isThere) $('snapLine').style.transform = `translateX(${at * this.scale}px)`;
    },

    /** Move a clip of a layer in time. The clip itself follows the pointer. A click puts the playhead there. */
    dragLayerClip(e, id) {
        const { clientX: startX, clientY: startY } = e;
        const dragged = this.dragFrom(startX);
        const { start, length, layer } = VideoForgeProject.placedLayers(editor.project).find(({ item }) => item.id === id);
        const times = this.snapTimes([id]);
        const { node } = this.clips.get(id);
        const { lane } = this.rows.get(layer.id);
        let isMoving = false;
        let ghost = null; // while the pointer is over another row
        let to = null;    // where it lands there
        this.startDrag(e, {
            edge: () => (isMoving ? MOVE_EDGE : 0),
            move: (clientX, clientY = startY) => {
                if (!isMoving && Math.hypot(clientX - startX, clientY - startY) < MOVE_DISTANCE) return;
                if (!isMoving) {
                    if (layer.locked) {
                        showToast(`The layer ${layer.name} is locked.`);
                        return this.endDrag(false);
                    }
                    if (!editor.startChange(id)) return this.endDrag(false);
                    isMoving = true;
                    $('tlView').classList.add('moving');
                }
                const wanted = editor.seconds(start) + dragged(clientX);
                const snapped = this.snap([wanted, wanted + editor.seconds(length)], times);
                const row = this.rowAt(clientY, layer);
                if (row.layer !== layer) {
                    if (!ghost) {
                        editor.tryChange(project => ({ project }), { isPlace: true }); // back to where it was
                        ghost = this.makeGhost(node, lane);
                    }
                    to = row.refused ? row : this.placeIn(row, wanted + (snapped?.by ?? 0), clientX);
                    this.placeGhost(ghost, wanted * this.scale, clientY, lane, true);
                    this.showRow(id, row.refused ? null : to, Boolean(row.refused));
                    this.showSnap(null);
                    return;
                }
                if (ghost) {
                    this.endGhost(ghost, node);
                    $('tlView').classList.add('moving');
                    ghost = to = null;
                }
                editor.tryChange(project => VideoForgeProject.moveTo(project, id, Math.round((wanted + (snapped?.by ?? 0)) * this.fps)), { isPlace: true });
                this.showSnap(snapped?.at ?? null, id);
            },
            end: (keep) => {
                this.endGhost(ghost, node);
                if (isMoving) editor.endChange(keep && !ghost);
                if (keep && ghost) return to.refused ? showToast(to.refused) : editor.toLayer(id, to);
                if (isMoving) return;
                if (keep) this.clickAt(startX);
            },
        });
    },

    // ─── To another row ─────────────────────────────────────────────
    /**
     * The row at the pointer, for a clip of layer: { layer }, { index } for a new layer at that place, or { refused: why }.
     * Free space is above the first row, and for a sound also below the last one.
     */
    rowAt(clientY, layer) {
        const view = $('tlView');
        const { layers } = editor.project;
        const rows = layers.map(one => ({ layer: one, box: (editor.layered ? this.rows.get(one.id).lane : $('lane')).getBoundingClientRect() }));
        const box = view.getBoundingClientRect();
        const top = box.top + (editor.layered ? $('ruler').offsetHeight : 0);
        if (clientY > box.bottom - 14) view.scrollTop += 8;
        if (clientY < top + 6 && view.scrollTop > 0) view.scrollTop -= 8;
        else if (clientY < rows[0].box.top) return { index: 0 };
        if (clientY > rows.at(-1).box.bottom + 4 && layer.type === 'sound') return { index: layers.length };
        const { layer: found } = rows.find(row => clientY <= row.box.bottom + 4) || rows.at(-1);
        if (found === layer) return { layer };
        if (found.type !== layer.type) return { refused: 'This clip does not belong in this layer.' };
        return found.locked ? { refused: `The layer ${found.name} is locked.` } : { layer: found };
    },

    /** What toLayer() in project.js needs for a row. start: where the clip starts, in seconds. */
    placeIn({ layer, index }, start, clientX) {
        const place = Math.max(0, Math.round(start * this.fps));
        if (layer?.main) return { layerId: layer.id, border: this.borderAt(clientX) };
        return layer ? { layerId: layer.id, place } : { index, place };
    },

    /** Show where a clip lands in another row. to: see placeIn(), or null. */
    showRow(id, to, refused = false) {
        const node = $('rowLanding');
        $('tlView').classList.toggle('refused', refused);
        const target = to?.layerId && editor.project.layers.find(layer => layer.id === to.layerId);
        this.showLanding(target?.main ? to.border : null);
        const { project } = to && !target?.main ? VideoForgeProject.toLayer(editor.project, id, to) : {};
        node.hidden = !project || project === editor.project;
        if (node.hidden) return;
        const { start, length } = VideoForgeProject.placedLayers(project).find(({ item }) => item.id === id);
        const seconds = frames => VideoForgeProject.toMicroseconds(frames, project.output.fps) / 1e6;
        const lane = !editor.layered ? $('lane') : this.rows.get(target?.id ?? editor.project.layers[Math.min(to.index, editor.project.layers.length - 1)].id).lane;
        const top = lane.offsetTop + (lane.parentNode === $('tlInner') ? 0 : lane.parentNode.offsetTop);
        node.classList.toggle('new', !target);
        node.firstElementChild.textContent = 'New layer';
        node.style.top = `${target ? top : to.index ? top + lane.offsetHeight + 1 : top - 3}px`;
        node.style.height = target ? `${lane.offsetHeight}px` : '';
        node.style.transform = `translateX(${seconds(start) * this.scale}px)`;
        node.style.width = `${seconds(length) * this.scale}px`;
    },

    /** A copy of a clip that follows the pointer. The clip itself stays where it is until the end. */
    makeGhost(node, lane) {
        const ghost = node.cloneNode(true);
        ghost.classList.add('ghost');
        for (const name of ['tabindex', 'role']) ghost.removeAttribute(name);
        ghost.setAttribute('aria-hidden', 'true');
        delete ghost.dataset.clip;
        ghost.style.setProperty('--lane', `${lane.offsetHeight}px`);
        $('tlInner').append(ghost);
        node.classList.add('leaving');
        $('tlView').classList.add('moving');
        return ghost;
    },

    /** between: it is over another row, so it follows the pointer up and down too. */
    placeGhost(ghost, x, clientY, lane, between) {
        const own = lane.offsetTop + (lane.parentNode === $('tlInner') ? 0 : lane.parentNode.offsetTop);
        ghost.classList.toggle('between', between);
        ghost.style.top = `${between ? Math.max(0, clientY - $('tlInner').getBoundingClientRect().top - 14) : own}px`;
        ghost.style.transform = `translateX(${x}px)`;
    },

    endGhost(ghost, node) {
        ghost?.remove();
        node.classList.remove('leaving');
        $('tlView').classList.remove('moving', 'refused');
        $('landing').hidden = $('rowLanding').hidden = true;
    },

    /** Put the playhead where a clip was clicked. */
    clickAt(clientX) {
        const { playing } = editor;
        this.clickedAt = clientX;
        editor.pause();
        editor.seek(Math.min(editor.frames - 1, Math.floor(this.timeAt(clientX) * this.fps + 0.001)));
        if (playing) editor.toggle();
    },

    /** The menu of Add layer: files from Media, or another one. */
    openLayerMenu(anchor) {
        const files = kind => editor.listed.filter(file => file.state !== 'missing' && media.kindOf(file) === kind)
            .map(file => ({ label: file.name, action: () => editor.addLayer(file) }));
        openMenu(anchor, [
            ...(editor.ready && !editor.empty ? [{ label: 'Text', keys: 'T', action: () => editor.addText() }, null] : []),
            { heading: 'Video on top' }, ...files('video'), { label: 'Choose a video file', action: () => chooseLayerFile('video') },
            null,
            { heading: 'Image on top' }, ...files('image'), { label: 'Choose an image', action: () => chooseLayerFile('image') },
            null,
            { heading: 'Sound' }, ...files('sound'), { label: 'Choose a sound file', action: () => chooseLayerFile('sound') },
        ]);
    },

    // ─── Dragging ───────────────────────────────────────────────────
    timeAt(clientX) {
        const view = $('tlView');
        return Math.max(0, Math.min(this.total, (clientX - view.getBoundingClientRect().left - TIMELINE_SIDE + view.scrollLeft) / this.scale));
    },

    /** Follow the pointer until it is let go. At the side of the view, the timeline scrolls. */
    startDrag(e, drag) {
        this.drag = drag;
        this.pointer = e.clientX;
        const view = $('tlView');
        view.setPointerCapture(e.pointerId);
        const scroll = () => {
            if (this.drag !== drag) return;
            const box = view.getBoundingClientRect();
            const edge = drag.edge?.() ?? 0;
            const over = Math.min(0, this.pointer - box.left - edge) + Math.max(0, this.pointer - box.right + edge);
            if (over) {
                const before = view.scrollLeft;
                view.scrollLeft += Math.max(-40, Math.min(40, over / 3));
                if (view.scrollLeft !== before) drag.move(this.pointer);
            }
            requestAnimationFrame(scroll);
        };
        requestAnimationFrame(scroll);
    },

    endDrag(keep = true) {
        const { drag } = this;
        this.drag = null;
        $('snapLine').hidden = true;
        drag?.end(keep);
        this.plan();
    },

    /** Move the playhead with the pointer. The picture follows as fast as it can be found. */
    dragPlayhead(e) {
        if (!this.total || editor.state === 'missing') return;
        const direct = editor.ready; // the original is searched only when the pointer is let go
        const wasPlaying = editor.playing;
        let time = 0;
        const move = (clientX) => {
            time = this.timeAt(clientX);
            if (direct) editor.seek(Math.min(editor.frames - 1, Math.floor(time * this.fps + 0.001)));
            else showTime(time);
        };
        editor.pause();
        move(e.clientX);
        this.startDrag(e, {
            move,
            end: () => {
                if (!direct) player.seek(time);
                else if (wasPlaying) editor.toggle();
            },
        });
    },

    /** Is the pointer on the line of the playhead? Then a drag moves it, also in front of a clip.
     *  Not after a click on a clip put it there: the next drag from the same place is for the clip. */
    isAtPlayhead(clientX) { return this.clickedAt === null && Math.abs(this.timeAtFree(clientX) * this.scale - $('tlView').getBoundingClientRect().left - TIMELINE_SIDE - this.time * this.scale) <= 5; },

    /** The border between two clips that is nearest to the pointer: 0 is in front of the first one. */
    borderAt(clientX) {
        const time = this.timeAt(clientX);
        const borders = [...this.list().map(clip => clip.start), this.total];
        return borders.reduce((best, at, i) => (Math.abs(at - time) < Math.abs(borders[best] - time) ? i : best), 0);
    },

    showLanding(border) {
        $('landing').hidden = border === null;
        $('landing').style.top = editor.layered ? `${$('lane').offsetTop - 6}px` : '';
        $('landing').style.bottom = editor.layered ? 'auto' : '';
        $('landing').style.height = editor.layered ? `${$('lane').offsetHeight + 6}px` : '';
        if (border !== null) $('landing').style.transform = `translateX(${([...this.list().map(clip => clip.start), this.total][border]) * this.scale}px)`;
    },

    /** Where a file from Media starts in a layer. e: of the pointer, or null. */
    showDrop(e) {
        if (!e) {
            $('dropLine').hidden = true;
            return;
        }
        $('dropLine').hidden = false;
        $('dropLine').style.transform = `translateX(${this.timeAt(e.clientX) * this.scale}px)`;
    },

    /** Drag a clip to another place, or just click it to put the playhead there. */
    dragClip(e, id) {
        const { x: startX, y: startY } = { x: e.clientX, y: e.clientY };
        const list = this.list();
        const index = list.findIndex(clip => clip.id === id);
        const { node } = this.clips.get(id);
        const from = this.timeAtFree(startX);
        const layer = VideoForgeProject.mainLayer(editor.project);
        let place = index;
        let ghost = null;
        let to = null; // in another row
        const begin = () => {
            editor.moving = true;
            ghost = this.makeGhost(node, $('lane'));
        };
        this.startDrag(e, {
            edge: () => (ghost ? MOVE_EDGE : 0),
            move: (clientX, clientY = startY) => {
                if (!ghost && Math.hypot(clientX - startX, clientY - startY) < MOVE_DISTANCE) return;
                if (!ghost && VideoForgeProject.mainLayer(editor.project).locked) {
                    showToast(`The layer ${VideoForgeProject.mainLayer(editor.project).name} is locked.`);
                    return this.endDrag(false);
                }
                if (!ghost) begin();
                const start = list[index].start + this.timeAtFree(clientX) - from;
                const row = this.rowAt(clientY, layer);
                this.placeGhost(ghost, start * this.scale, clientY, $('lane'), row.layer !== layer);
                to = row.layer === layer ? null : row.refused ? row : this.placeIn(row, start, clientX);
                this.showRow(id, to?.refused ? null : to, Boolean(to?.refused));
                if (to) return;
                const border = this.borderAt(clientX);
                place = border > index ? border - 1 : border;
                this.showLanding(place === index ? null : border);
            },
            end: (keep) => {
                editor.moving = false;
                this.endGhost(ghost, node);
                if (!keep) return;
                if (to) return to.refused ? showToast(to.refused) : editor.toLayer(id, to);
                if (ghost) return editor.move(id, place);
                this.clickAt(startX);
            },
        });
    },

    /** After a move with the keyboard: bring the clip into view, and say where it is. */
    moved(id) {
        this.render();
        const list = this.list();
        const place = list.findIndex(clip => clip.id === id);
        const view = $('tlView');
        const [left, right] = [list[place].start * this.scale, (list[place].start + list[place].length) * this.scale];
        if (right < view.scrollLeft + 40 || left > view.scrollLeft + this.width - 40) view.scrollLeft = left - 40;
        $('moveText').textContent = `Clip ${place + 1} of ${list.length}`;
    },

    dragHandle(e, edge) {
        const id = editor.selected;
        const clip = this.clipOf(id);
        // What comes after a clip of the main video moves with its end
        const later = clip.layer ? [id] : editor.clips.slice(editor.clips.findIndex(item => item.id === id)).map(item => item.id);
        const times = this.snapTimes(later); // now, because the playhead is at the dragged end after this
        if (!editor.startTrim(id, edge)) return;
        const { item } = VideoForgeProject.find(editor.project, id);
        const { rate } = clip;
        const first = edge === 'in' ? item.inFrame : item.outFrame;
        const dragged = this.dragFrom(e.clientX);
        const start = edge === 'in' ? clip.start : clip.start + clip.length;
        this.startDrag(e, {
            trim: { id, edge, first },
            move: (clientX) => {
                const wanted = start + dragged(clientX);
                const snapped = this.snap([wanted], times);
                editor.moveTrim(first + Math.round((wanted + (snapped?.by ?? 0) - start) * rate));
                this.showSnap(snapped?.at ?? null, id);
            },
            end: keep => editor.endTrim(keep),
        });
    },

    /** How far a drag went, in seconds. The scale can change a little on the way, when a scroll bar appears. */
    dragFrom(startX) {
        const { scrollLeft } = $('tlView');
        return clientX => (clientX - startX + $('tlView').scrollLeft - scrollLeft) / this.scale;
    },

    /** Like timeAt, but also outside of the timeline. */
    timeAtFree(clientX) { return (clientX + $('tlView').scrollLeft) / this.scale; },
};

/** Loads the small pictures one after the other, and only while nothing is being dragged. */
const pictures = {
    loaded: new Set(),
    failed: new Set(),
    list: [],
    busy: false,
    timer: null,

    clear() {
        this.loaded.clear();
        this.failed.clear();
        this.list = [];
    },

    shape(media) {
        const { width, height } = media ? { width: media.displayWidth, height: media.displayHeight } : player.info?.video?.square || { width: 16, height: 9 };
        return width / height;
    },

    /** Frames from one picture to the next: a round number, so other zoom levels can use it again. */
    step(least) {
        for (let size = 1; ; size *= 2) {
            if (size >= least) return size;
            if (size * 1.5 >= least && size > 1) return size * 1.5;
        }
    },

    want(list) {
        this.list = list;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.load(), 250);
    },

    async load() {
        if (this.busy) return;
        this.busy = true;
        while (this.list.length && !timeline.drag) {
            // The original has to be on the screen first
            if (!player.edited && video.readyState < 2) break;
            const { url, image } = this.list.shift();
            if (!image.isConnected) continue;
            const { session } = editor;
            const loaded = await new Promise((resolve) => {
                image.onload = () => resolve(true);
                image.onerror = () => resolve(false);
                image.src = url;
            });
            if (editor.session !== session) continue;
            (loaded ? this.loaded : this.failed).add(url);
            if (!loaded) image.removeAttribute('src');
        }
        this.busy = false;
    },
};

// ─── Pointer ────────────────────────────────────────────────────────
$('tlView').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || timeline.drag) return;
    if (e.offsetY >= $('tlView').clientHeight && e.target === $('tlView')) return; // the scrollbar
    const handle = e.target.closest('.trim');
    if (handle) return timeline.dragHandle(e, handle === $('trimIn') ? 'in' : 'out');
    const clip = e.target.closest('.clip');
    const isInLayer = Boolean(clip?.closest('.layer-row'));
    const canMove = clip && editor.ready && (isInLayer || editor.clips.length > 1) && !timeline.isAtPlayhead(e.clientX);
    if (editor.ready) editor.select(clip?.dataset.clip ?? null);
    if (canMove && isInLayer) timeline.dragLayerClip(e, clip.dataset.clip);
    else if (canMove) timeline.dragClip(e, clip.dataset.clip);
    else timeline.dragPlayhead(e);
});
$('tlView').addEventListener('pointermove', (e) => {
    if (!timeline.drag) {
        if (Math.abs(e.clientX - timeline.clickedAt) > MOVE_DISTANCE) timeline.clickedAt = null;
        $('tlView').classList.toggle('at-playhead', editor.ready && (editor.layered || editor.clips.length > 1) && timeline.isAtPlayhead(e.clientX));
        return;
    }
    timeline.pointer = e.clientX;
    timeline.free = e.altKey;
    timeline.drag.move(e.clientX, e.clientY);
});
$('tlView').addEventListener('pointerup', () => timeline.endDrag());
$('tlView').addEventListener('pointercancel', () => timeline.endDrag(false));
$('tlView').addEventListener('scroll', () => {
    $('layerHeads').parentNode.scrollTop = $('tlView').scrollTop;
    timeline.plan();
});
// The names scroll together with their layers, also when the keyboard brings one into view
$('layerHeads').parentNode.addEventListener('scroll', (e) => { if (Math.abs(e.target.scrollTop - $('tlView').scrollTop) > 1) $('tlView').scrollTop = e.target.scrollTop; });
$('layerNames').addEventListener('wheel', (e) => { $('tlView').scrollTop += e.deltaY; }, { passive: true });
$('layerHeads').addEventListener('pointerdown', (e) => {
    const name = e.target.closest('.layer-name');
    if (!name || e.button !== 0) return;
    e.preventDefault(); // no focus ring for the mouse
    timeline.dragLayer(e, name.parentNode.dataset.layer);
});
$('layerHeads').addEventListener('keydown', (e) => {
    const name = e.target.closest('.layer-name');
    if (!name || !['Enter', ' '].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation(); // not play
    timeline.selectLayer(name.parentNode.dataset.layer);
});
video.addEventListener('loadeddata', () => timeline.plan());
new ResizeObserver(() => timeline.plan()).observe($('tlView'));

// ─── Keys ───────────────────────────────────────────────────────────
// The keys that work everywhere are in app.js
for (const [id, edge] of [['trimIn', 'in'], ['trimOut', 'out']]) {
    const handle = $(id);
    handle.addEventListener('keydown', (e) => {
        const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
        if (e.key === 'Escape') return editor.endTrim(false);
        if (!step || e.ctrlKey || e.metaKey || e.altKey) return;
        e.preventDefault();
        e.stopPropagation();
        if (timeline.drag || (!editor.trimming && !editor.startTrim(editor.selected, edge))) return;
        const { item } = VideoForgeProject.find(editor.project, editor.selected);
        editor.moveTrim((edge === 'in' ? item.inFrame : item.outFrame) + step * (e.shiftKey ? 10 : 1));
    });
    // Holding a key is one step, like one drag
    handle.addEventListener('keyup', () => { if (!timeline.drag) editor.endTrim(); });
    handle.addEventListener('blur', () => { if (!timeline.drag) editor.endTrim(); });
}
$('tlInner').addEventListener('focusin', (e) => {
    const clip = e.target.closest('.clip');
    if (clip && editor.ready && !timeline.drag) editor.select(clip.dataset.clip);
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && timeline.drag) timeline.endDrag(false);
    else if (e.key === 'Escape' && editor.changing?.byKeys) editor.endChange(false);
}, true);

// Holding Ctrl and an arrow is one step, like one drag
document.addEventListener('keyup', () => { if (editor.changing?.byKeys) editor.endChange(); });
window.addEventListener('blur', () => { if (editor.changing?.byKeys) editor.endChange(); });

// ─── Buttons ────────────────────────────────────────────────────────
for (const [id, action] of Object.entries({
    undoBtn: () => editor.undo(), redoBtn: () => editor.redo(), splitBtn: () => editor.split(), deleteBtn: () => editor.remove(),
    layerBtn: () => timeline.openLayerMenu($('layerBtn')),
    zoomOutBtn: () => timeline.zoom(1 / 1.5), zoomInBtn: () => timeline.zoom(1.5), zoomFitBtn: () => timeline.fit(),
    editCancel: () => editor.cancel().catch(err => showError(err.message)), editRetry: () => editor.prepare(editor.deciding),
})) $(id).addEventListener('click', action);

editor.onChange = () => {
    studies.update();
    timeline.changed();
    properties.render();
    effectsPanel.render();
    joins.render();
    beforeAfter.render();
    cropper.render();
    projectChanged();
};
editor.onMove = () => {
    timeline.follow();
    timeline.renderPlayhead();
    properties.renderBox();
    effectsPanel.follow();
    beforeAfter.render();
    cropper.follow();
};
timeline.showTools();
player.onTime = () => {
    if (player.edited || timeline.drag) return;
    timeline.plan();
};
