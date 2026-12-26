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
const TIMELINE_SIDE = 8; // room beside the first and the last frame for the handle of the playhead. Also in styles.css.

const timeline = {
    scale: 0,
    fitted: true,   // the scale follows the window
    fitFor: 0,      // seconds that fill the view then. An edit does not change the scale.
    drag: null,     // { move(clientX), end(keep) } while the pointer is down
    pointer: 0,     // last clientX of the drag
    clickedAt: null, // clientX of the last click on a clip, until the pointer leaves that place
    planned: false,
    room: 0,        // width of everything in pixels, or 0 if it fits
    clips: new Map(), // id → { node, pictures, damage }
    damage: [],       // [{ from, to }] reported by an export, for a file that is not ready
    shownFor: null,   // editor.session the panel was set up for

    // ─── Places ─────────────────────────────────────────────────────
    get total() { return editor.project ? editor.seconds(editor.frames) : player.duration; },
    get fps() { return editor.project ? editor.fps() : 25; },
    get width() { return $('tlView').clientWidth - 2 * TIMELINE_SIDE; },

    /** Where the playhead is. While a clip is trimmed, it is at the edge that moves. */
    get time() {
        if (!editor.project || !player.edited) return player.finished ? player.duration : video.currentTime;
        if (editor.trimming) {
            const clip = this.list().find(({ id }) => id === editor.trimming.id);
            return editor.trimming.edge === 'in' ? clip.start : clip.start + clip.length;
        }
        return editor.finished ? this.total : editor.seconds(editor.position);
    },

    /** [{ id, start, length, from }]: from is where it starts in the file. */
    list() {
        if (!editor.project) return player.duration ? [{ id: 'file', start: 0, length: player.duration, from: 0 }] : [];
        const placed = VideoForgeProject.layout(editor.project).clips;
        // The start of a clip follows the pointer while it is moved. The gap closes at the end of the drag.
        let gap = 0;
        return editor.clips.map((item, i) => {
            if (this.drag?.trim?.id === item.id && this.drag.trim.edge === 'in') gap = Math.max(0, item.inFrame - this.drag.trim.first);
            const { start, length } = placed[i].clip === item ? placed[i] : { start: 0, length: 0 };
            const media = editor.project.media.find(({ id }) => id === item.mediaId);
            const [num, den = 1] = media.fps.split('/').map(Number);
            const rate = num / den; // frames of the file in a second
            if (gap) gap = (item.id === this.drag.trim.id ? item.inFrame - this.drag.trim.first : 0) / rate || gap;
            return {
                id: item.id, item, media, rate, file: editor.fileOf(item.mediaId), start: editor.seconds(start) + gap, length: editor.seconds(length), from: item.inFrame / rate,
            };
        });
    },

    // ─── Zoom ───────────────────────────────────────────────────────
    fitScale(seconds = this.total) { return seconds ? Math.max(1, this.width - 2) / seconds : 0; },

    fit() {
        this.fitted = true;
        this.fitFor = this.total;
        $('tlView').scrollLeft = 0;
        this.render();
    },

    /** The playhead stays where it is on the screen, or comes to the middle. */
    zoom(factor) {
        const view = $('tlView');
        const longest = Math.max(0, ...this.list().map(({ media }) => (media ? media.duration / 1e6 : 0))); // room to pull a clip out again
        const least = Math.min(this.scale, this.fitScale(Math.max(this.total, longest)));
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
        if (this.fitted) this.fitFor = this.total;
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
        $('undoBtn').disabled = !canUndo;
        $('redoBtn').disabled = !canRedo;
        $('splitBtn').disabled = empty;
        $('deleteBtn').disabled = !selected;
        $('deleteBtn').title = selected ? 'Delete the clip (Delete)' : 'Click a clip first';
        for (const id of ['zoomOutBtn', 'zoomFitBtn', 'zoomInBtn']) $(id).disabled = !this.total;

        const working = state === 'waiting' || state === 'running';
        const text = (editor.saved && {
            waiting: 'Waiting to check the video. Your cuts are shown after that.',
            running: 'Checking the video. Your cuts are shown after that.',
            cancelled: 'Your cuts can only be shown after the video is checked. Press Try again.',
            error: `Your cuts cannot be shown: ${error}`,
        }[state]) || {
            missing: 'A video is missing. Your cuts are safe, but nothing can be exported.',
            waiting: 'Waiting to check the video for cutting. You can play and export it now.',
            running: 'Checking the video for cutting. You can play and export it now.',
            cancelled: 'Cutting is off for this video. You can still play and export it.',
            error: `This video cannot be cut: ${error}`,
            sound: 'Sound files cannot be cut yet. You can still play and export this one.',
        }[state] || '';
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
        const { total } = this;
        if (!editor.trimming && ((!editor.canUndo && !editor.canRedo) || VideoForgeProject.isUntouched(editor.project))) this.fitFor = total;
        if (this.fitted) this.scale = this.fitScale(this.fitFor);
        const content = Math.ceil(total * this.scale);
        const room = content > this.width ? content + 40 : 0;
        this.room = this.drag ? Math.max(this.room, room) : room; // a view that gets shorter would move under the pointer
        $('tlInner').style.width = this.room ? `${this.room}px` : '100%';
        const list = this.list();
        this.renderClips(list);
        this.renderHandles(list);
        this.renderRuler();
        this.renderWave(list);
        this.renderPlayhead();
    },

    renderPlayhead() {
        const { time, total } = this;
        const head = $('playhead');
        head.hidden = !total;
        head.style.transform = `translateX(${time * this.scale}px)`;
        if (player.edited || editor.state === 'missing') {
            $('timeNow').textContent = formatClock(time);
            $('timeTotal').textContent = `of ${formatClock(total)}`;
        }
        head.setAttribute('aria-valuemax', Math.round(total * 100) / 100);
        head.setAttribute('aria-valuenow', Math.round(time * 100) / 100);
        head.setAttribute('aria-valuetext', `${formatClock(time)} of ${formatClock(total)}${editor.project ? `, frame ${editor.position + 1}` : ''}`);
    },

    renderClips(list) {
        const focused = document.activeElement;
        const gone = new Set(this.clips.keys());
        const view = [$('tlView').scrollLeft - 200, $('tlView').scrollLeft + this.width + 200];
        const wanted = [];
        for (const [i, clip] of list.entries()) {
            gone.delete(clip.id);
            const entry = this.clips.get(clip.id) || this.makeClip(clip.id);
            const { node } = entry;
            const left = clip.start * this.scale;
            const width = Math.max(1, clip.length * this.scale - (list.length > 1 ? 2 : 0));
            node.style.transform = `translateX(${left}px)`;
            node.style.width = `${width}px`;
            const isSelected = clip.id === editor.selected;
            node.classList.toggle('selected', isSelected);
            node.classList.toggle('short', width < 130); // only the name fits
            node.classList.toggle('narrow', width < 80);
            const length = formatClock(clip.length);
            if (editor.project) {
                node.setAttribute('aria-pressed', isSelected);
                node.setAttribute('aria-label', `Clip ${i + 1} of ${list.length}, ${clip.media.name}, ${length}`);
            }
            const outside = Boolean(clip.item && clip.item.outFrame > clip.media.frames);
            const missing = clip.file?.state === 'missing';
            node.classList.toggle('broken', missing || outside);
            const note = missing ? 'Missing: ' : outside ? 'After the end: ' : '';
            if (note) node.setAttribute('aria-label', `${note}clip ${i + 1} of ${list.length}, ${length}`);
            const { name } = clip.media || editor.current;
            entry.name.textContent = note + name;
            entry.length.textContent = length;
            node.title = editor.project && list.length > 1 ? `${name}. Drag to move. Ctrl+Left and Ctrl+Right also move the selected clip.` : '';
            // The name stays in view when the start of the clip is not
            const hidden = Math.max(0, $('tlView').scrollLeft - TIMELINE_SIDE - left);
            entry.label.style.transform = `translateX(${Math.max(0, Math.min(hidden, width - 200))}px)`;
            // The same order as on the screen, for the Tab key
            if ($('lane').children[i] !== node) $('lane').insertBefore(node, $('lane').children[i] ?? null);
            // After a split, the new clip is selected. The keyboard goes with it.
            if (isSelected && document.activeElement !== node && document.activeElement.classList.contains('clip')) node.focus();
            this.renderDamage(entry, clip);
            wanted.push(...this.placePictures(entry, clip, left, width, view));
        }
        if (focused !== document.activeElement && focused.isConnected && focused.closest('.clip')) focused.focus(); // it was put at another place
        for (const id of gone) {
            const { node } = this.clips.get(id);
            if (node.contains(document.activeElement)) $('playhead').focus({ focusVisible: true });
            node.remove();
            this.clips.delete(id);
        }
        pictures.want(wanted);
    },

    makeClip(id) {
        const entry = {
            pictures: el('div', { className: 'clip-pictures' }), damage: el('div'), label: el('div', { className: 'clip-label' }), name: el('span'), length: el('span', { className: 'num' }), images: new Map(),
        };
        entry.label.append(entry.name, entry.length);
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
        const size = Math.max(50, entry.pictures.clientHeight) * pictures.shape(clip.media);
        const tiles = [];
        if (clip.media && !clip.file?.found) return []; // missing, or not counted yet
        if (!editor.project) {
            for (let i = 0; i < 12; i++) tiles.push({ url: `/api/frame/${player.id}/${i}`, x: i * width / 12, width: width / 12 });
        } else {
            const { rate } = clip;
            const onePicture = size / this.scale * rate; // in frames
            const step = pictures.step(onePicture);
            const tile = step / rate * this.scale;
            const { inFrame, outFrame } = clip.item;
            const x = (frame) => (frame - inFrame) / rate * this.scale;
            const first = Math.floor((inFrame + Math.max(0, (viewStart - left) / this.scale * rate)) / step) * step;
            for (let frame = first; frame < Math.min(outFrame, clip.media.frames) && left + x(frame) < viewEnd; frame += step) {
                const start = Math.max(frame, inFrame); // never a picture from in front of the clip
                const nearest = step / rate > 8 ? '?nearest=1' : '';
                tiles.push({ url: `/api/edit/${clip.file.id}/picture/${start}${nearest}`, x: x(start), width: tile - x(start) + x(frame) });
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
        const clip = editor.ready && list.find(({ id }) => id === editor.selected);
        for (const [id, edge] of [['trimIn', 'in'], ['trimOut', 'out']]) {
            const handle = $(id);
            if (!clip && handle === document.activeElement) $('playhead').focus();
            handle.hidden = !clip;
            if (!clip) continue;
            const width = Math.max(1, clip.length * this.scale - (list.length > 1 ? 2 : 0));
            const outside = width < 40 ? 12 : 0; // a small clip has no room for them
            const x = clip.start * this.scale + (edge === 'in' ? -outside : width - 12 + outside);
            handle.style.transform = `translateX(${Math.max(0, x)}px)`;
            const frame = edge === 'in' ? clip.item.inFrame : clip.item.outFrame;
            handle.setAttribute('aria-valuemax', clip.media.frames);
            handle.setAttribute('aria-valuenow', frame);
            handle.setAttribute('aria-valuetext', `${formatClock(frame / clip.rate)} in the file, frame ${edge === 'in' ? frame + 1 : frame}. The clip is ${formatClock(clip.length)} long.`);
        }
    },

    renderRuler() {
        const { scale, total } = this;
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

    renderWave(list) {
        const canvas = $('wave');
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
        const file = editor.used.find(({ found, waveAsked }) => found?.hasSound && !waveAsked);
        if (!file) return;
        this.loadingWave = file.waveAsked = true;
        try {
            file.wave = new Uint8Array(await (await request(`/api/edit/${file.id}/wave`)).arrayBuffer());
            this.plan();
        } catch (err) { /* only decoration */ }
        this.loadingWave = false;
        if (editor.ready) this.loadWaves();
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
        if (border !== null) $('landing').style.transform = `translateX(${([...this.list().map(clip => clip.start), this.total][border]) * this.scale}px)`;
    },

    /** Drag a clip to another place, or just click it to put the playhead there. */
    dragClip(e, id) {
        const { x: startX, y: startY } = { x: e.clientX, y: e.clientY };
        const list = this.list();
        const index = list.findIndex(clip => clip.id === id);
        const { node } = this.clips.get(id);
        const from = this.timeAtFree(startX);
        let place = index;
        let ghost = null;
        const begin = () => {
            editor.moving = true;
            ghost = node.cloneNode(true); // the clip itself stays where it is until the end
            ghost.classList.add('ghost');
            ghost.removeAttribute('tabindex');
            ghost.removeAttribute('role');
            ghost.setAttribute('aria-hidden', 'true');
            delete ghost.dataset.clip;
            $('tlInner').append(ghost);
            node.classList.add('leaving');
            $('tlView').classList.add('moving');
        };
        this.startDrag(e, {
            edge: () => (ghost ? MOVE_EDGE : 0),
            move: (clientX, clientY = startY) => {
                if (!ghost && Math.hypot(clientX - startX, clientY - startY) < MOVE_DISTANCE) return;
                if (!ghost) begin();
                ghost.style.transform = `translateX(${(list[index].start + this.timeAtFree(clientX) - from) * this.scale}px)`;
                const border = this.borderAt(clientX);
                place = border > index ? border - 1 : border;
                this.showLanding(place === index ? null : border);
            },
            end: (keep) => {
                editor.moving = false;
                ghost?.remove();
                node.classList.remove('leaving');
                $('tlView').classList.remove('moving');
                $('landing').hidden = true;
                if (!keep) return;
                if (ghost) return editor.move(id, place);
                const { playing } = editor;
                this.clickedAt = startX;
                editor.pause();
                editor.seek(Math.min(editor.frames - 1, Math.floor(this.timeAt(startX) * this.fps + 0.001)));
                if (playing) editor.toggle();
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
        if (!editor.startTrim(id, edge)) return;
        const { item } = VideoForgeProject.find(editor.project, id);
        const { rate } = this.list().find(clip => clip.id === id);
        const first = edge === 'in' ? item.inFrame : item.outFrame;
        const from = this.timeAtFree(e.clientX);
        this.startDrag(e, {
            trim: { id, edge, first },
            move: clientX => editor.moveTrim(first + Math.round((this.timeAtFree(clientX) - from) * rate)),
            end: keep => editor.endTrim(keep),
        });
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
    const canMove = clip && editor.ready && editor.clips.length > 1 && !timeline.isAtPlayhead(e.clientX);
    if (editor.ready) editor.select(clip?.dataset.clip ?? null);
    if (canMove) timeline.dragClip(e, clip.dataset.clip);
    else timeline.dragPlayhead(e);
});
$('tlView').addEventListener('pointermove', (e) => {
    if (!timeline.drag) {
        if (Math.abs(e.clientX - timeline.clickedAt) > MOVE_DISTANCE) timeline.clickedAt = null;
        $('tlView').classList.toggle('at-playhead', editor.ready && editor.clips.length > 1 && timeline.isAtPlayhead(e.clientX));
        return;
    }
    timeline.pointer = e.clientX;
    timeline.drag.move(e.clientX, e.clientY);
});
$('tlView').addEventListener('pointerup', () => timeline.endDrag());
$('tlView').addEventListener('pointercancel', () => timeline.endDrag(false));
$('tlView').addEventListener('scroll', () => timeline.plan());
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
$('lane').addEventListener('focusin', (e) => {
    const clip = e.target.closest('.clip');
    if (clip && editor.ready && !timeline.drag) editor.select(clip.dataset.clip);
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && timeline.drag) timeline.endDrag(false);
}, true);

// ─── Buttons ────────────────────────────────────────────────────────
for (const [id, action] of Object.entries({
    undoBtn: () => editor.undo(), redoBtn: () => editor.redo(), splitBtn: () => editor.split(), deleteBtn: () => editor.remove(),
    zoomOutBtn: () => timeline.zoom(1 / 1.5), zoomInBtn: () => timeline.zoom(1.5), zoomFitBtn: () => timeline.fit(),
    editCancel: () => editor.cancel().catch(err => showError(err.message)), editRetry: () => editor.prepare(editor.deciding),
})) $(id).addEventListener('click', action);

editor.onChange = () => {
    timeline.changed();
    projectChanged();
};
editor.onMove = () => {
    timeline.follow();
    timeline.renderPlayhead();
};
timeline.showTools();
player.onTime = () => {
    if (player.edited || timeline.drag) return;
    timeline.plan();
};
