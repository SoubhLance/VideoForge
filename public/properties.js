/**
 * properties.js - The Properties panel, and the frame with handles around the selected clip in the picture.
 * Both change the same settings, see LOOKS in project.js. A whole drag, or a key that is held, is one step.
 */
const properties = {
    /** key → [unit, size of one step with a key, pixels to drag for one step] */
    FIELDS: { x: ['%', 1, 3], y: ['%', 1, 3], w: ['%', 1, 3], h: ['%', 1, 3], strength: ['', 1, 2], size: ['%', 1, 4], angle: ['°', 1, 2], round: ['', 1, 2], opacity: ['%', 1, 2], fadeIn: [' s', 0.1, 6], fadeOut: [' s', 0.1, 6] },

    get placed() {
        const { chosen } = editor;
        return chosen && !chosen.layer.main ? VideoForgeProject.placedLayers(editor.project).find(({ item }) => item === chosen.item) : null;
    },

    /** Height of a clip in percent of the frame, when it is w percent wide. */
    heightOf(whole, w, item = editor.chosen.item) {
        const frame = editor.frame();
        const media = VideoForgeProject.seen(whole, item);
        return w * media.displayHeight / media.displayWidth * frame.width / frame.height;
    },

    /** Where a clip is in a picture of this size, in pixels: like placeLayer() in project.js. Null while the font of a text is loading. */
    boxOf(size, media, item) {
        if (!media.isDrawn) return VideoForgeProject.placeLayer(size, media, item);
        if (!VideoForgeText.isLoaded(item)) return null;
        const { x, y, width, height, angle } = VideoForgeText.layout(item, size);
        return { width, height, x: x - width / 2, y: y - height / 2, angle };
    },

    /** What a button of the panel sets. */
    placeFor(name) {
        const { item, media } = editor.chosen;
        if (media.isDrawn) {
            const frame = editor.frame();
            const box = this.boxOf(frame, media, item);
            if (!box) return {};
            const [halfX, halfY] = [box.width / frame.width * 50, box.height / frame.height * 50];
            return { left: { x: halfX }, centre: { x: 50 }, right: { x: 100 - halfX }, top: { y: halfY }, middle: { y: 50 }, bottom: { y: 100 - halfY } }[name];
        }
        const [w, h] = [item.w, this.heightOf(media, item.w)];
        const full = Math.min(100, 100 / this.heightOf(media, 1));
        return {
            left: () => ({ x: 0 }), centre: () => ({ x: (100 - w) / 2 }), right: () => ({ x: 100 - w }),
            top: () => ({ y: 0 }), middle: () => ({ y: (100 - h) / 2 }), bottom: () => ({ y: 100 - h }),
            topLeft: () => ({ x: 6, y: 6, w: 28 }), topRight: () => ({ x: 66, y: 6, w: 28 }),
            full: () => ({ x: (100 - full) / 2, y: (100 - this.heightOf(media, full)) / 2, w: full, angle: 0, round: 0 }),
        }[name]();
    },

    set(looks) {
        if (!editor.canEdit() || !editor.chosen) return;
        editor.apply(VideoForgeProject.setLook(editor.project, editor.selected, looks));
    },

    // ─── Show ───────────────────────────────────────────────────────
    render() {
        const { chosen } = editor;
        const isShown = editor.ready && chosen && (editor.layered || chosen.item.effects);
        $('propEmpty').hidden = Boolean(isShown || editor.chosenJoin);
        $('propBody').hidden = !isShown;
        if (isShown) {
            const { layer, item, media } = chosen;
            const { layers } = editor.project;
            const kind = layer.main ? 'main' : VideoForgeProject.isBlur(item) ? 'blur' : VideoForgeProject.isImage(media) ? 'image' : layer.type;
            $('propName').textContent = $('propName').title = VideoForgeProject.nameOf(item, media);
            $('propUp').hidden = $('propDown').hidden = !editor.layered;
            $('propUp').disabled = layer.locked || layers[0] === layer;
            $('propDown').disabled = layer.locked || layers.at(-1) === layer;
            for (const node of $('propBody').querySelectorAll('[data-for]')) node.hidden = !node.dataset.for.split(' ').includes(kind);
            $('propLocked').hidden = !layer.locked;
            $('propFields').disabled = layer.locked;
            for (const input of $('propFields').querySelectorAll('[data-look]')) {
                const { look } = input.dataset;
                if (item[look] === undefined || (input === document.activeElement && input.dataset.typed)) continue;
                input.value = `${Math.round(item[look] * 10) / 10}${this.FIELDS[look][0]}`;
            }
            if (item.volume !== undefined) {
                const isSilent = !media.hasSound;
                $('propVolume').disabled = isSilent;
                $('propVolume').value = item.volume;
                $('propVolume').setAttribute('aria-valuetext', `${item.volume}%${item.volume ? '' : ', muted'}`);
                $('propPercent').textContent = `${Math.round(item.volume)}%`;
                $('propMuted').textContent = isSilent ? 'This video has no sound.' : layer.muted ? 'The layer is muted with the speaker in the timeline.' : item.volume ? '' : 'Muted. Raise the volume to hear it.';
                $('propMuted').hidden = !$('propMuted').textContent;
            }
            if (kind === 'text') textPanel.render();
            for (const button of $('shapeKinds').children) button.setAttribute('aria-pressed', button.dataset.shape === item.shape);
            if (kind === 'video' || kind === 'image') {
                for (const button of $('propPlaces').children) {
                    const looks = this.placeFor(button.dataset.place);
                    button.setAttribute('aria-pressed', Object.entries(looks).every(([key, value]) => Math.abs(item[key] - value) < 0.05));
                }
            }
        }
        clipEffects.render();
        paintPanel.render();
        this.renderBox();
    },

    /** Another kind of shape. One that was a blur box needs something to be seen. */
    setShape(shape) {
        const { item } = editor.chosen;
        if (!editor.canEdit() || item.shape === shape) return;
        const isSeen = item.fill || item.outline;
        const usual = shape === 'arrow' ? { fill: VideoForgeProject.paint('fill', { color: '#f9b17a' }) } : { outline: VideoForgeProject.paint('outline', { color: '#f9b17a', width: 5 }) };
        editor.apply(VideoForgeProject.setStyle(editor.project, item.id, { shape, ...(shape === 'blur' || isSeen ? {} : usual) }));
    },

    // ─── The frame in the picture ───────────────────────────────────
    /** Pixels of the page: { left, top: of the picture, zoom: for one pixel of the picture }, or null. */
    get view() {
        const { state, picture } = viewer;
        if (!state || !picture || $('cutView').hidden || !$('compareView').hidden) return null;
        const zoom = state.zoom / (window.devicePixelRatio || 1);
        const { clientWidth, clientHeight } = $('preview');
        return { left: clientWidth / 2 + viewer.x - picture.width * zoom / 2, top: clientHeight / 2 + viewer.y - picture.height * zoom / 2, zoom, picture };
    },

    renderBox() {
        const { placed } = this;
        const { view } = this;
        const isSeen = placed && view && !editor.cropping && editor.ready && player.edited && placed.layer.type !== 'sound' && !placed.layer.hidden && editor.position >= placed.start && editor.position < placed.start + placed.length;
        const place = isSeen && this.boxOf(view.picture, placed.media, placed.item);
        const box = $('layerBox');
        if (!isSeen && box.contains(document.activeElement)) $('playhead').focus();
        box.hidden = !place;
        if (!place) return;
        const { width, height, x, y, angle } = place;
        Object.assign(box.style, { width: `${width * view.zoom}px`, height: `${height * view.zoom}px`, transform: `translate(${view.left + x * view.zoom}px, ${view.top + y * view.zoom}px) rotate(${angle}deg)` });
        box.classList.toggle('locked', placed.layer.locked);
        box.setAttribute('aria-label', `${VideoForgeProject.nameOf(placed.item, placed.media)} in the picture. Arrows move it.`);
    },

    /** The clip in front at a point of the page, or null. */
    clipAt({ clientX, clientY }) {
        const { view } = this;
        if (!view || !editor.layered || !editor.ready) return null;
        const box = $('preview').getBoundingClientRect();
        const [px, py] = [(clientX - box.left - view.left) / view.zoom, (clientY - box.top - view.top) / view.zoom];
        const { project, position } = editor;
        const main = project.layers.findIndex(layer => layer.main);
        const shown = [...VideoForgeProject.shownLayers(project), ...VideoForgeProject.shownDrawn(project), ...VideoForgeProject.shownBlurs(project)].sort((a, b) => project.layers.indexOf(a.layer) - project.layers.indexOf(b.layer));
        return shown.find((one) => {
            if (position < one.start || position >= one.start + one.length || (project.layers.indexOf(one.layer) > main && !project.layers[main].hidden)) return false;
            const place = this.boxOf(view.picture, one.media, one.item);
            if (!place) return false;
            const { width, height, x, y, angle } = place;
            const inside = this.turned(px - x - width / 2, py - y - height / 2, -angle);
            const isIn = (less) => Math.abs(inside.x) <= width / 2 - less && Math.abs(inside.y) <= height / 2 - less;
            // In the middle of a shape that is only a line, what is below it is meant
            const isLine = ['box', 'circle'].includes(one.item.shape) && !(one.item.fill && !one.item.fill.hidden && one.item.fill.opacity);
            return isIn(-5 / view.zoom) && !(isLine && isIn(12 / view.zoom));
        }) || null;
    },

    turned(x, y, angle) {
        const [cos, sin] = [Math.cos(angle * Math.PI / 180), Math.sin(angle * Math.PI / 180)];
        return { x: x * cos - y * sin, y: x * sin + y * cos };
    },

    /** The nearest of three lines (both sides and the middle) for one of the places, or null: { by, at } in pixels. */
    nearestLine(places, size, reach) {
        const all = places.flatMap(place => [0, size / 2, size].map(at => ({ by: at - place, at })));
        const best = all.reduce((nearest, one) => (Math.abs(one.by) < Math.abs(nearest.by) ? one : nearest));
        return Math.abs(best.by) <= reach ? best : null;
    },

    /** Snap a dragged clip to the middle and the sides of the frame. Returns the looks, and shows the guide lines. */
    snapped({ item, media }, corner, looks) {
        const { picture, zoom } = this.view;
        const reach = 7 / zoom;
        const boxOf = (now) => { // as large as it is after it was turned
            const { x, y, width, height, angle } = this.boxOf(picture, media, { ...item, ...now });
            const [cos, sin] = [Math.abs(Math.cos(angle * Math.PI / 180)), Math.abs(Math.sin(angle * Math.PI / 180))];
            const [wide, high] = [width * cos + height * sin, width * sin + height * cos];
            return { left: x + width / 2 - wide / 2, top: y + height / 2 - high / 2, wide, high };
        };
        if (!corner) {
            const { left, top, wide, high } = boxOf(looks);
            const x = this.nearestLine([left, left + wide / 2, left + wide], picture.width, reach);
            const y = this.nearestLine([top, top + high / 2, top + high], picture.height, reach);
            this.showGuides(x?.at ?? null, y?.at ?? null);
            return { x: looks.x + (x?.by ?? 0) / picture.width * 100, y: looks.y + (y?.by ?? 0) / picture.height * 100 };
        }
        if (item.angle || media.kind === 'text') return looks; // its corners do not move along the sides of the frame
        const { left, top, wide, high } = boxOf(looks);
        const [sx, sy] = corner;
        const x = this.nearestLine([sx > 0 ? left + wide : left], picture.width, reach);
        const y = this.nearestLine([sy > 0 ? top + high : top], picture.height, reach);
        if (media.isDrawn) { // each side for itself
            this.showGuides(x?.at ?? null, y?.at ?? null);
            const part = (one, all, sign, size, name, middle) => (one && all + sign * one.by > 0 ? { [name]: (all + sign * one.by) / size * 100, [middle]: looks[middle] + one.by / 2 / size * 100 } : {});
            return { ...looks, ...part(x, wide, sx, picture.width, 'w', 'x'), ...part(y, high, sy, picture.height, 'h', 'y') };
        }
        const useX = x && (!y || Math.abs(x.by) <= Math.abs(y.by * wide / high));
        if (!x && !y) this.showGuides(null, null);
        if (!x && !y) return looks;
        this.showGuides(useX ? x.at : null, useX ? null : y.at);
        // The other corner stays, so the clip is as wide as it is from there to the line
        const before = boxOf({});
        const wider = Math.max(picture.width * 0.02, useX ? wide + sx * x.by : (high + sy * y.by) * wide / high);
        const higher = wider * high / wide;
        return {
            w: wider / picture.width * 100,
            x: (sx > 0 ? before.left : before.left + before.wide - wider) / picture.width * 100, y: (sy > 0 ? before.top : before.top + before.high - higher) / picture.height * 100,
        };
    },

    /** x, y: in pixels of the picture, or null. */
    showGuides(x, y) {
        const { view } = this;
        $('guideX').hidden = x === null || !view;
        $('guideY').hidden = y === null || !view;
        if (x !== null && view) $('guideX').style.transform = `translateX(${Math.max(0, Math.min($('preview').clientWidth - 1, view.left + x * view.zoom))}px)`;
        if (y !== null && view) $('guideY').style.transform = `translateY(${Math.max(0, Math.min($('preview').clientHeight - 1, view.top + y * view.zoom))}px)`;
    },

    /** Move (no corner) or resize the clip. dx, dy: in pixels of the picture. The opposite corner stays. isEven: keep the shape of a shape. */
    dragged({ item, media }, corner, dx, dy, isEven = false) {
        const { picture } = this.view;
        if (!corner) return { x: item.x + dx / picture.width * 100, y: item.y + dy / picture.height * 100 };
        const [sx, sy] = corner;
        if (media.kind === 'text') { // its middle stays, because its lines can break at other places
            const box = this.boxOf(picture, media, item);
            const inside = this.turned(dx, dy, -item.angle);
            return { size: item.size * Math.max(0.05, 1 + sx * inside.x / box.width + sy * inside.y / box.height) };
        }
        if (media.isDrawn) {
            const { width: wide, height: high } = this.boxOf(picture, media, item);
            const { x, y } = this.turned(dx, dy, -item.angle);
            const least = Math.min(picture.width, picture.height) * 0.01;
            let [w, h] = [Math.max(least, wide + sx * x), Math.max(least, high + sy * y)];
            if (isEven) [w, h] = [wide, high].map(length => length * Math.max(w / wide, h / high));
            const by = this.turned(sx * (w - wide) / 2, sy * (h - high) / 2, item.angle);
            return { w: w / picture.width * 100, h: h / picture.height * 100, x: item.x + by.x / picture.width * 100, y: item.y + by.y / picture.height * 100 };
        }
        const width = picture.width * item.w / 100;
        const seen = VideoForgeProject.seen(media, item);
        const height = width * seen.displayHeight / seen.displayWidth;
        const inside = this.turned(dx, dy, -item.angle);
        const wider = Math.max(picture.width * 0.02, Math.min(picture.width * 4, width + (sx * inside.x + sy * inside.y * width / height) / 2));
        const higher = wider * height / width;
        const moved = this.turned(sx * (wider - width) / 2, sy * (higher - height) / 2, item.angle);
        return {
            w: wider / picture.width * 100,
            x: item.x + (width / 2 + moved.x - wider / 2) / picture.width * 100,
            y: item.y + (height / 2 + moved.y - higher / 2) / picture.height * 100,
        };
    },

    startDrag(e, corner) {
        const found = editor.chosen;
        const { view } = this;
        const target = $('preview');
        target.setPointerCapture(e.pointerId);
        let isMoving = false;
        const move = ({ clientX, clientY, altKey, shiftKey }) => {
            const [dx, dy] = [clientX - e.clientX, clientY - e.clientY];
            if (!isMoving && Math.hypot(dx, dy) < 4) return;
            if (!isMoving && !editor.startChange()) return end(false);
            isMoving = true;
            let looks = this.dragged(found, corner, dx / view.zoom, dy / view.zoom, shiftKey);
            if (altKey || (corner && shiftKey)) this.showGuides(null, null);
            else looks = this.snapped(found, corner, looks);
            editor.tryChange(project => VideoForgeProject.setLook(project, found.item.id, looks));
        };
        const end = (keep) => {
            for (const [name, action] of actions) target.removeEventListener(name, action);
            document.removeEventListener('keydown', escape, true);
            this.showGuides(null, null);
            if (isMoving) editor.endChange(keep);
        };
        const escape = (key) => { if (key.key === 'Escape') { key.stopPropagation(); end(false); } };
        const actions = [['pointermove', move], ['pointerup', () => end(true)], ['pointercancel', () => end(false)]];
        for (const [name, action] of actions) target.addEventListener(name, action);
        document.addEventListener('keydown', escape, true);
    },

    /** One step with a key. Holding it is one step for undo. */
    step(looksOf) {
        if (!editor.startChange(editor.selected, true)) return;
        const { item, media } = editor.chosen;
        editor.tryChange(project => VideoForgeProject.setLook(project, item.id, looksOf(item, media)), { isStep: true });
    },

    // ─── Fields ─────────────────────────────────────────────────────
    /** Drag the name of a field sideways to change its number. */
    dragField(e, input) {
        const { look } = input.dataset;
        const [, size, pixels] = this.FIELDS[look];
        const label = e.currentTarget;
        const { item } = editor.chosen;
        const from = item[look];
        let isMoving = false;
        label.setPointerCapture(e.pointerId);
        const move = ({ clientX, shiftKey }) => {
            const dx = clientX - e.clientX;
            if (!isMoving && Math.abs(dx) < 3) return;
            if (!isMoving && !editor.startChange()) return end(false);
            isMoving = true;
            const value = from + Math.round(dx / pixels) * size * (shiftKey ? 10 : 1);
            editor.tryChange(project => VideoForgeProject.setLook(project, item.id, { [look]: value }));
        };
        const end = (keep) => {
            for (const [name, action] of actions) label.removeEventListener(name, action);
            document.removeEventListener('keydown', escape, true);
            if (isMoving) editor.endChange(keep);
            else if (keep) { input.focus(); input.select(); }
        };
        const escape = (key) => { if (key.key === 'Escape') { key.stopPropagation(); end(false); } };
        const actions = [['pointermove', move], ['pointerup', () => end(true)], ['pointercancel', () => end(false)]];
        for (const [name, action] of actions) label.addEventListener(name, action);
        document.addEventListener('keydown', escape, true);
    },

    /** Take over what was typed. Anything else than a number brings the old one back. */
    read(input) {
        if (!input.dataset.typed) return;
        delete input.dataset.typed;
        const value = parseFloat(input.value.replace(',', '.'));
        if (Number.isFinite(value)) this.set({ [input.dataset.look]: value });
        this.render();
    },
};

for (const input of $('propFields').querySelectorAll('[data-look]')) {
    const { look } = input.dataset;
    const label = input.previousElementSibling;
    label.title = 'Drag sideways to change the number';
    label.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || $('propFields').disabled) return;
        e.preventDefault();
        properties.dragField(e, input);
    });
    label.addEventListener('click', e => e.preventDefault()); // the drag puts the keyboard in the box
    input.addEventListener('focus', () => input.select());
    input.addEventListener('input', () => { input.dataset.typed = 'yes'; });
    input.addEventListener('change', () => properties.read(input));
    input.addEventListener('blur', () => properties.read(input));
    input.addEventListener('keydown', (e) => {
        const direction = { ArrowUp: 1, ArrowDown: -1 }[e.key];
        if (e.key === 'Enter') properties.read(input);
        if (e.key === 'Escape') {
            delete input.dataset.typed;
            properties.render();
        }
        if (!direction || e.ctrlKey || e.altKey) return;
        e.preventDefault();
        properties.read(input);
        properties.step(item => ({ [look]: item[look] + direction * properties.FIELDS[look][1] * (e.shiftKey ? 10 : 1) }));
    });
}

let holdsVolume = false; // with the mouse. Then letting go ends the step, not a key.
$('propVolume').addEventListener('pointerdown', () => { holdsVolume = true; });
$('propVolume').addEventListener('input', () => {
    const volume = Number($('propVolume').value);
    if (editor.changing || editor.startChange(editor.selected, !holdsVolume)) editor.tryChange(project => VideoForgeProject.setLook(project, editor.selected, { volume }));
    else properties.render();
});
for (const name of ['pointerup', 'pointercancel', 'change']) $('propVolume').addEventListener(name, () => {
    if (holdsVolume && name !== 'change') holdsVolume = false;
    if (editor.changing && !editor.changing.byKeys) editor.endChange();
});

$('propUp').addEventListener('click', () => editor.moveSelectedLayer(-1));
$('propDown').addEventListener('click', () => editor.moveSelectedLayer(1));
$('propUnlock').addEventListener('click', () => {
    editor.setLayer(editor.chosen.layer.id, { locked: false });
    $('propName').focus();
});
for (const id of ['propAlign', 'propPlaces']) $(id).addEventListener('click', (e) => {
    const button = e.target.closest('[data-place]');
    if (button) properties.set(properties.placeFor(button.dataset.place));
});

$('shapeKinds').addEventListener('click', (e) => {
    const { shape } = e.target.closest('button')?.dataset || {};
    if (shape) properties.setShape(shape);
});

// ─── In the picture ─────────────────────────────────────────────────
$('preview').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || editor.cropping || $('preview').classList.contains('hand') || e.target.closest('button:not(.box-corner), a, input') || !properties.view) return;
    const corner = e.target.closest('.box-corner');
    if (corner) return properties.startDrag(e, corner.dataset.corner.split(' ').map(Number));
    // The selected clip comes first, also when another one covers it
    if (!e.target.closest('#layerBox')) {
        const clip = properties.clipAt(e);
        if (!clip) return;
        editor.select(clip.item.id);
        timeline.reveal(clip.item.id);
    }
    properties.startDrag(e, null);
});
$('layerBox').addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!step || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation(); // not a frame of the video
    const corner = e.target.closest('.box-corner')?.dataset.corner.split(' ').map(Number);
    const { picture } = properties.view;
    const [dx, dy] = step.map(part => part * picture.width / 100 * (e.shiftKey ? 5 : 1));
    properties.step((item, media) => properties.dragged({ item, media }, corner, dx, dy));
});
