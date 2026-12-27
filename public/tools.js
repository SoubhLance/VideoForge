/**
 * tools.js - The strip of tools beside the video: select, pen, shape, hand and text, and the eyedropper of the picker.
 * Everything that is drawn is one step for undo, from the first point to the last. See addShape() and addStroke() in project.js.
 *
 * Without a mouse, the pen and the eyedropper have a cross that the arrow keys move.
 */
const tools = {
    ICONS: { box: 'M4 6h16v12H4z', circle: 'M12 5a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', arrow: 'M4 12h15M13 6l6 6-6 6', blur: 'M4 5h16v14H4zM8 9h.01M12 9h.01M16 9h.01M8 12h.01M12 12h.01M16 12h.01M8 15h.01M12 15h.01M16 15h.01' },
    tool: 'select', // or 'pen' or 'shape'. The hand belongs to viewer.js, and a text is added at once
    shape: 'box',   // what the tool shape draws
    picking: null,  // what happens with the colour of the eyedropper
    snapshot: null, // the picture that it reads
    aim: { x: 50, y: 50 }, // the cross, in percent of the picture
    line: null,     // the look of the last drawing, for the next one
    down: null,     // points of the pen while the keyboard draws
    byKeys: false,  // the last thing the user did was a key

    get canDraw() { return editor.ready && !editor.empty && !editor.cropping; },
    /** A tool that uses the picture itself. */
    get isActive() { return Boolean(this.picking) || this.tool !== 'select'; },

    // ─── Choose a tool ──────────────────────────────────────────────
    choose(name) {
        this.stopPicking();
        this.liftPen(true);
        if (name === 'hand') return viewer.toggleHand();
        if (viewer.hand) viewer.toggleHand();
        this.tool = 'select';
        if (name === 'text') editor.addText();
        else if (name === 'shape') openMenu($('toolShape'), Object.entries(VideoForgeProject.SHAPES).map(([shape, label]) => ({ label, action: () => this.chooseShape(shape) })));
        else if (name === 'pen' && editor.canEdit()) { // that also brings the canvas that is drawn on
            this.tool = 'pen';
            editor.pause();
            if (this.byKeys) this.showAim();
        }
        this.render();
    },

    chooseShape(shape) {
        if (!editor.canEdit()) return;
        this.shape = shape;
        if (this.byKeys) return this.addShape({}); // in the middle, and the arrow keys move it
        this.tool = 'shape';
        editor.pause();
        this.render();
    },

    render() {
        $('toolStrip').hidden = $('viewerBar').hidden;
        const isHand = $('preview').classList.contains('hand');
        for (const button of $('toolStrip').children) {
            const { tool } = button.dataset;
            if (tool !== 'hand') button.disabled = !this.canDraw;
            if (tool !== 'text') button.setAttribute('aria-pressed', tool === 'hand' ? isHand : !isHand && tool === this.tool);
        }
        if (!this.canDraw && this.isActive) {
            this.tool = 'select';
            this.stopPicking();
        }
        $('preview').classList.toggle('drawing', this.isActive);
        $('aim').hidden = !this.picking && this.tool !== 'pen';
        $('aim').setAttribute('aria-label', this.picking ? 'Pick a colour. Arrows move the cross, Enter takes the colour, Escape ends.' : 'Pen. Arrows move the cross, Enter puts the pen down or lifts it, Escape ends.');
        this.renderAim();
    },

    // ─── Places in the picture ──────────────────────────────────────
    /** Percent of the picture at a point of the page. */
    placeOf({ clientX, clientY }) {
        const { left, top, zoom, picture } = properties.view;
        const box = $('preview').getBoundingClientRect();
        return { x: (clientX - box.left - left) / zoom / picture.width * 100, y: (clientY - box.top - top) / zoom / picture.height * 100 };
    },

    renderAim() {
        const { view } = properties;
        if (!view || $('aim').hidden) return;
        $('aim').style.transform = `translate(${view.left + this.aim.x / 100 * view.picture.width * view.zoom}px, ${view.top + this.aim.y / 100 * view.picture.height * view.zoom}px)`;
    },
    showAim() {
        $('aim').hidden = false;
        requestAnimationFrame(() => { this.render(); $('aim').focus({ focusVisible: true }); });
    },

    // ─── Shapes ─────────────────────────────────────────────────────
    /** What a shape is like that goes from one point to another, in percent. isEven: as wide as it is high. */
    looksOf(from, to, isEven) {
        const frame = editor.frame();
        const [dx, dy] = [(to.x - from.x) / 100 * frame.width, (to.y - from.y) / 100 * frame.height];
        const middle = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
        if (this.shape === 'arrow') {
            const length = Math.max(1, Math.hypot(dx, dy));
            const side = Math.min(frame.width, frame.height);
            const angle = Math.atan2(dy, dx) * 180 / Math.PI;
            return { ...middle, w: length / frame.width * 100, h: Math.max(side * 0.03, Math.min(side * 0.12, length * 0.25)) / frame.height * 100, angle: isEven ? Math.round(angle / 45) * 45 : angle };
        }
        if (!isEven) return { ...middle, w: Math.abs(dx) / frame.width * 100, h: Math.abs(dy) / frame.height * 100 };
        const size = Math.max(Math.abs(dx), Math.abs(dy));
        const end = [Math.sign(dx || 1) * size / frame.width * 100, Math.sign(dy || 1) * size / frame.height * 100];
        return { x: from.x + end[0] / 2, y: from.y + end[1] / 2, w: Math.abs(end[0]), h: Math.abs(end[1]) };
    },

    /** The size of a shape that was not dragged. */
    usualLooks() {
        const frame = editor.frame();
        const high = this.shape === 'arrow' ? 9 : 28;
        return { w: (this.shape === 'arrow' ? 40 : 28) * Math.min(1, frame.height / frame.width) * 1.2, h: high * Math.min(1, frame.width / frame.height) * 1.2 };
    },

    addShape(looks) {
        const place = editor.startNew();
        if (place === null) return;
        const { shape } = this;
        editor.tryChange(project => VideoForgeProject.addShape(project, shape, { ...this.usualLooks(), ...looks }, place));
        this.finish();
        $('layerBox').focus({ focusVisible: this.byKeys });
    },

    finish() {
        const { selected } = editor;
        editor.endChange();
        this.tool = this.tool === 'pen' ? 'pen' : 'select';
        this.render();
        if (editor.selected !== selected) return;
        timeline.grown();
        timeline.reveal(selected);
        panels.bring('properties');
    },

    drawShape(e) {
        const from = this.placeOf(e);
        let place = null;
        this.follow(e, (now, isMoving) => {
            if (!isMoving) return;
            if (place === null) place = editor.startNew({ isQuiet: true });
            if (place === null) return;
            const looks = this.looksOf(from, this.placeOf(now), now.shiftKey);
            editor.tryChange(project => VideoForgeProject.addShape(project, this.shape, looks, place));
        }, (keep, isMoving) => {
            if (place !== null) {
                if (keep) return this.finish();
                editor.endChange(false);
            } else if (keep && !isMoving) return this.addShape(from);
            this.render();
        });
    },

    // ─── Pen ────────────────────────────────────────────────────────
    /** The drawing that the next line belongs to: the selected one, if it is seen now and has room. */
    get drawing() {
        const { chosen } = editor;
        if (chosen?.layer.type !== 'drawing' || chosen.layer.locked || chosen.layer.hidden || !editor.frameOfLayer(chosen.item)) return null;
        return chosen.item.strokes.reduce((sum, points) => sum + points.length / 2, 0) < 15000 ? chosen.item.id : null;
    },

    /** Begin a line: returns what shows it with these points, or null if nothing can be drawn now. */
    startLine() {
        const itemId = this.drawing;
        const place = itemId ? editor.startChange(itemId) && 0 : editor.startNew({ isQuiet: true });
        if (place === null || place === false) return null;
        const id = itemId || editor.changing.id;
        const outline = itemId ? null : this.line;
        return points => editor.tryChange((project) => {
            const drawn = VideoForgeProject.addStroke(project, points, { itemId, place, frame: editor.frame() });
            return outline && !drawn.problem ? VideoForgeProject.setStyle(drawn.project, id, { outline }).project === drawn.project ? drawn : VideoForgeProject.setStyle(drawn.project, id, { outline }) : drawn;
        });
    },

    drawLine(e) {
        const start = this.placeOf(e);
        const points = [start.x, start.y];
        const show = this.startLine();
        if (!show) return;
        const { picture, zoom } = properties.view;
        const isFar = ({ x, y }) => Math.hypot((x - points.at(-2)) / 100 * picture.width, (y - points.at(-1)) / 100 * picture.height) * zoom >= 2;
        let waits = false;
        show(points);
        this.follow(e, (now) => {
            for (const one of now.getCoalescedEvents?.() || [now]) {
                const place = this.placeOf(one);
                if (isFar(place)) points.push(place.x, place.y);
            }
            if (waits) return;
            waits = true;
            requestAnimationFrame(() => { // not more often than it can be seen
                waits = false;
                if (editor.changing) show(points);
            });
        }, (keep) => {
            if (!keep) return editor.endChange(false);
            show(points);
            this.finish();
        });
    },

    /** The keyboard lifts the pen. keep: the line stays. */
    liftPen(keep) {
        if (!this.down) return;
        this.down = null;
        $('aim').classList.remove('down');
        if (keep) this.finish();
        else editor.endChange(false);
    },

    /** Follow the pointer until it is let go. Escape gives up. */
    follow(e, move, done) {
        const target = $('preview');
        target.setPointerCapture(e.pointerId);
        let isMoving = false;
        const end = (keep) => {
            for (const [name, action] of actions) target.removeEventListener(name, action);
            document.removeEventListener('keydown', escape, true);
            done(keep, isMoving);
        };
        const escape = (key) => { if (key.key === 'Escape') { key.stopPropagation(); end(false); } };
        const actions = [['pointermove', (now) => {
            isMoving ||= Math.hypot(now.clientX - e.clientX, now.clientY - e.clientY) >= 4;
            move(now, isMoving);
        }], ['pointerup', () => end(true)], ['pointercancel', () => end(false)]];
        for (const [name, action] of actions) target.addEventListener(name, action);
        document.addEventListener('keydown', escape, true);
    },

    // ─── Eyedropper ─────────────────────────────────────────────────
    /** The next click in the picture gives its colour. */
    pickColour(use, { byKeys = false } = {}) {
        if (this.picking) return this.stopPicking();
        const { view } = properties;
        if (!view) return;
        editor.pause();
        this.picking = use;
        this.snapshot = new OffscreenCanvas(view.picture.width, view.picture.height).getContext('2d', { willReadFrequently: true });
        this.snapshot.drawImage($('cutView'), 0, 0);
        this.render();
        if (byKeys) {
            this.showAim();
            this.showLoupe(this.aim);
        }
    },

    stopPicking() {
        if (!this.picking) return;
        const hadFocus = $('aim') === document.activeElement;
        this.picking = this.snapshot = null;
        $('loupe').hidden = true;
        this.render();
        if (hadFocus) picker.nodes.drop.focus();
    },

    colourAt({ x, y }) {
        const { width, height } = this.snapshot.canvas;
        const at = (part, size) => Math.max(0, Math.min(size - 1, Math.floor(part / 100 * size)));
        return VideoForgeColours.toHex([...this.snapshot.getImageData(at(x, width), at(y, height), 1, 1).data].slice(0, 3));
    },

    /** The pixels around a place, much larger. */
    showLoupe(place) {
        const { view } = properties;
        if (!view || !this.picking) return;
        const [canvas, loupe] = [$('loupePicture'), $('loupe')];
        const pen = canvas.getContext('2d');
        const { width, height } = this.snapshot.canvas;
        pen.imageSmoothingEnabled = false;
        pen.fillStyle = '#05090c';
        pen.fillRect(0, 0, 90, 90);
        pen.drawImage(this.snapshot.canvas, Math.floor(place.x / 100 * width) - 4, Math.floor(place.y / 100 * height) - 4, 9, 9, 0, 0, 90, 90);
        pen.strokeStyle = '#000';
        pen.strokeRect(39.5, 39.5, 11, 11);
        pen.strokeStyle = '#fff';
        pen.strokeRect(40.5, 40.5, 9, 9);
        const color = this.colourAt(place);
        $('loupeText').textContent = color.toUpperCase();
        loupe.hidden = false;
        const [x, y] = [view.left + place.x / 100 * width * view.zoom, view.top + place.y / 100 * height * view.zoom];
        const { clientWidth, clientHeight } = $('preview');
        loupe.style.transform = `translate(${x + 130 > clientWidth ? x - 116 : x + 18}px, ${Math.max(6, Math.min(clientHeight - 126, y - 60))}px)`;
    },

    takeColour(place) {
        const { picking: use } = this;
        const color = this.colourAt(place);
        this.stopPicking();
        use(color);
    },

    // ─── Keys on the cross ──────────────────────────────────────────
    aimKey(e) {
        const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        if (e.ctrlKey || e.altKey || e.metaKey || !(step || ['Enter', ' ', 'Escape'].includes(e.key))) return;
        e.preventDefault();
        e.stopPropagation(); // not a frame of the video
        if (step) {
            const { width, height } = properties.view.picture;
            const size = Math.min(width, height) / 100 * (e.shiftKey ? 5 : 1);
            this.aim = { x: Math.max(0, Math.min(100, this.aim.x + step[0] * size / width * 100)), y: Math.max(0, Math.min(100, this.aim.y + step[1] * size / height * 100)) };
            this.renderAim();
            if (this.picking) this.showLoupe(this.aim);
            else if (this.down) {
                this.down.points.push(this.aim.x, this.aim.y);
                this.down.show(this.down.points);
            }
            return;
        }
        if (e.repeat) return;
        if (this.picking) return this.takeColour(this.aim);
        if (this.down) this.liftPen(true);
        else {
            const show = this.startLine();
            if (!show) return;
            this.down = { show, points: [this.aim.x, this.aim.y] };
            $('aim').classList.add('down');
            show(this.down.points);
        }
        $('aim').focus({ focusVisible: true });
        timeline.said(this.down ? 'The pen is down' : 'The pen is up');
    },

    /** End what the tools do, one after the other. */
    escape() {
        if (this.picking) return this.stopPicking();
        if (this.down) return this.liftPen(false);
        const hadFocus = $('aim') === document.activeElement;
        this.tool = 'select';
        this.render();
        if (hadFocus) $('toolPen').focus();
    },
};

$('toolStrip').addEventListener('click', (e) => {
    const { tool } = e.target.closest('button')?.dataset || {};
    if (tool) tools.choose(tool);
});
$('toolStrip').addEventListener('keydown', (e) => {
    const step = { ArrowUp: -1, ArrowDown: 1 }[e.key];
    if (!step || (e.target === $('viewHand') && $('preview').classList.contains('hand'))) return; // there the arrows move the view
    e.preventDefault();
    e.stopPropagation();
    const buttons = [...$('toolStrip').querySelectorAll('button:enabled')];
    buttons.at((buttons.indexOf(e.target) + step) % buttons.length).focus();
});
$('aim').addEventListener('keydown', e => tools.aimKey(e));
$('aim').addEventListener('blur', () => tools.liftPen(true));
document.addEventListener('keydown', (e) => {
    tools.byKeys = true;
    const isTyping = !tools.picking && e.target.closest?.('input, textarea, select');
    if (e.key !== 'Escape' || !tools.isActive || popup || isTyping || document.querySelector('dialog[open]') || (editor.changing && !tools.down)) return;
    e.stopPropagation();
    tools.escape();
}, true);
document.addEventListener('pointerdown', () => { tools.byKeys = false; }, true);

// Before the clips in the picture get it, see properties.js
$('preview').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !tools.isActive || !properties.view || $('preview').classList.contains('hand')) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    document.activeElement?.blur(); // ends what is typed
    if (tools.picking) tools.takeColour(tools.placeOf(e));
    else if (tools.tool === 'pen') tools.drawLine(e);
    else tools.drawShape(e);
}, true);
$('preview').addEventListener('pointermove', (e) => { if (tools.picking && properties.view) tools.showLoupe(tools.placeOf(e)); });
$('preview').addEventListener('pointerleave', () => { if (!tools.byKeys) $('loupe').hidden = true; });
