/**
 * picker.js - The colour picker for one paint of the selected clip.
 *
 * It sits beside the video, which moves over to make room. Dragged by its title it floats, and a button puts it back. A
 * floating picker never stays on the clip that is edited. Everything it changes goes through paintPanel, so a whole drag
 * is one step. What lies behind the clip comes from layer-player.js, which copies it just before the clip is drawn.
 */
const picker = {
    WIDTH: 264,
    BEHIND: 960, // pixels: the widest copy of the picture behind the clip
    kind: null,  // of the paint, or null while it is closed
    id: null,    // of the clip
    stop: 'color', // or 'to', the second colour of a gradient
    format: 'Hex',
    hsb: [0, 0, 0], // a grey colour alone would forget its hue
    floats: null, // { x, y } on the page, or null at its place
    behind: null, // canvas
    taken: 0,     // when it was copied
    nodes: {},

    get paint() { return this.kind && editor.selected === this.id ? paintPanel.item?.[this.kind] || null : null; },
    get color() { return this.paint[this.stop] || this.paint.color; },

    // ─── Open and close ─────────────────────────────────────────────
    toggle(kind) {
        if (this.kind === kind) return this.close();
        this.open(kind);
    },

    open(kind) {
        const isNew = this.id !== editor.selected;
        Object.assign(this, { kind, id: editor.selected, stop: 'color' });
        if (!this.paint) return this.close();
        this.hsb = VideoForgeColours.toHsb(this.color);
        if (isNew) this.behind = null;
        paintPanel.render();
        this.nodes.shades.focus({ focusVisible: false });
        this.look();
    },

    close(returnFocus = true) {
        if (!this.kind) return;
        paintPanel.end();
        const hadFocus = $('picker').contains(document.activeElement);
        const button = paintPanel.rows[this.kind].colour;
        this.kind = null;
        tools.stopPicking();
        paintPanel.render();
        if (returnFocus && hadFocus && button.offsetParent) button.focus();
    },

    /** Ask the player for what is behind the clip. */
    look() {
        const { cut } = editor;
        if (!cut) return;
        cut.layers.watch = this.kind ? { id: this.id, take: canvas => this.take(canvas) } : null;
        if (this.kind && !editor.playing && editor.ready && editor.frames) cut.show(editor.position);
    },

    /** The player is about to draw the clip on this canvas. */
    take(canvas) {
        const now = performance.now();
        if (editor.playing && now - this.taken < 300) return;
        this.taken = now;
        const scale = Math.min(1, this.BEHIND / canvas.width);
        const size = { width: Math.max(2, Math.round(canvas.width * scale)), height: Math.max(2, Math.round(canvas.height * scale)) };
        this.behind ||= document.createElement('canvas');
        if (this.behind.width !== size.width || this.behind.height !== size.height) Object.assign(this.behind, size);
        this.behind.getContext('2d').drawImage(canvas, 0, 0, size.width, size.height);
        this.measureSoon();
    },

    // ─── Change ─────────────────────────────────────────────────────
    set(color, isLive = false) { paintPanel.paint(this.kind, { [this.stop]: color }, isLive); },

    /** Take over a colour from somewhere else. */
    use(color, opacity) {
        if (!this.paint) return;
        this.hsb = this.keepHue(color);
        paintPanel.paint(this.kind, { [this.stop]: color, ...(opacity === undefined ? {} : { opacity }) });
        this.render();
    },

    /** Grey has no hue, and black no saturation: those stay as they were. */
    keepHue(color) {
        const [hue, saturation, brightness] = VideoForgeColours.toHsb(color);
        return [saturation && brightness ? hue : this.hsb[0], brightness ? saturation : this.hsb[1], brightness];
    },

    mix(hsb) {
        this.hsb = hsb;
        this.set(VideoForgeColours.fromHsb(hsb), true);
        this.render();
    },

    readColour() {
        const { value } = this.nodes;
        const typed = value.value;
        if (this.paint && typed !== this.written) {
            const found = VideoForgeColours.read(this.format, typed, (name) => {
                if (!CSS.supports('color', name) || /^(currentcolor|transparent|inherit|initial|unset|revert)$/.test(name)) return null;
                const pen = new OffscreenCanvas(1, 1).getContext('2d');
                pen.fillStyle = name;
                return /^#[0-9a-f]{6}$/.test(pen.fillStyle) ? pen.fillStyle : null;
            });
            if (found) this.use(found.color, found.opacity);
        }
        this.written = null;
        this.render();
    },

    readOpacity() {
        const value = parseFloat(this.nodes.percent.value.replace(',', '.'));
        if (this.paint && Number.isFinite(value)) paintPanel.paint(this.kind, { opacity: Math.max(0, Math.min(100, Math.round(value))) });
        this.typedPercent = false;
        this.render();
    },

    // ─── Saved colours ──────────────────────────────────────────────
    get saved() { return library.colours ||= ['#ffffff', '#f9b17a', '#3d5a80', '#8fd0a5']; },
    save(colours) {
        library.colours = colours;
        saveLibrary();
        this.renderSaved();
    },
    remove(color) {
        const place = this.saved.indexOf(color);
        this.save(this.saved.filter(other => other !== color));
        (this.nodes.saved.children[Math.min(place + 1, this.saved.length)] || this.nodes.saved.firstChild).focus();
        showToast(`${color.toUpperCase()} was removed from Saved`);
    },

    // ─── Easy to read ───────────────────────────────────────────────
    measureSoon() {
        if (this.waits) return;
        this.waits = true;
        setTimeout(() => { this.waits = false; this.measure(); }, 60);
    },

    measure() {
        const { nodes: { meter, level, bar, fix }, behind, paint } = this;
        const item = paintPanel.item;
        const isText = Boolean(paint) && typeof item.text === 'string' && VideoForgeText.isLoaded(item);
        if (paint && behind) this.renderVideo();
        const found = isText && behind ? VideoForgeMeter.measure(item, behind) : null;
        meter.hidden = !found;
        if (!found) return;
        level.textContent = { easy: 'Easy to read here', unclear: 'Could be clearer here', hard: 'Hard to read here' }[found.level];
        meter.dataset.level = found.level;
        meter.title = `Contrast ${found.ratio.toFixed(1)} to 1 with the picture at the playhead`;
        bar.style.width = `${Math.max(6, Math.min(100, found.ratio / 7 * 100))}%`;
        if (found.level === 'easy' && fix === document.activeElement) this.nodes.shades.focus();
        fix.hidden = found.level === 'easy';
    },

    fix() {
        const item = paintPanel.item;
        if (!this.behind || !editor.startChange()) return;
        const { opacity = item.opacity, ...style } = VideoForgeMeter.fix(item, this.behind);
        editor.tryChange((project) => {
            const styled = VideoForgeProject.setStyle(project, item.id, style).project;
            return { project: VideoForgeProject.setLook(styled, item.id, { opacity }).project };
        });
        editor.endChange();
        if (this.paint) this.hsb = this.keepHue(this.color);
        this.render();
    },

    // ─── Show ───────────────────────────────────────────────────────
    render() {
        if (this.kind && (!this.paint || editor.cropping || editor.chosen.layer.locked)) return this.close(false);
        const isOpen = Boolean(this.kind);
        const panel = $('picker');
        if (panel.hidden === isOpen) {
            panel.hidden = !isOpen;
            if (!isOpen) this.look();
        }
        if (!isOpen) return;
        const { nodes, paint } = this;
        if (!paint.to) this.stop = 'color';
        const color = this.color;
        if (VideoForgeColours.fromHsb(this.hsb) !== color) this.hsb = this.keepHue(color); // undo, or another paint
        const [hue, saturation, brightness] = this.hsb;
        nodes.title.textContent = `${paintPanel.nameOf(this.kind)} colour`;
        panel.setAttribute('aria-label', nodes.title.textContent);
        nodes.back.hidden = !this.floats;
        nodes.ways.hidden = this.kind !== 'fill';
        [...nodes.ways.children].forEach((button, i) => button.setAttribute('aria-pressed', Boolean(paint.to) === Boolean(i)));
        nodes.gradient.hidden = !paint.to;
        if (paint.to) {
            nodes.track.style.background = `linear-gradient(90deg, ${paint.color}, ${paint.to})`;
            for (const [key, button] of Object.entries(nodes.stops)) {
                button.style.background = paint[key];
                button.setAttribute('aria-pressed', this.stop === key);
            }
            nodes.turn.querySelector('svg').style.transform = `rotate(${paint.turn - 180}deg)`;
            nodes.turn.setAttribute('aria-label', `Turn the gradient, now ${Math.round(paint.turn)} degrees`);
        }
        nodes.shades.style.setProperty('--hue', `hsl(${hue} 100% 50%)`);
        Object.assign(nodes.knob.style, { left: `${saturation * 100}%`, top: `${(1 - brightness) * 100}%`, background: color });
        nodes.shades.setAttribute('aria-valuenow', Math.round(saturation * 100));
        nodes.shades.setAttribute('aria-valuetext', `Saturation ${Math.round(saturation * 100)}%, brightness ${Math.round(brightness * 100)}%, ${color}`);
        nodes.hue.value = hue;
        nodes.opacity.value = paint.opacity;
        nodes.opacity.style.setProperty('--colour', color);
        nodes.opacity.setAttribute('aria-valuetext', `${Math.round(paint.opacity)}%`);
        nodes.format.value = this.format;
        if (nodes.value !== document.activeElement || this.written === null || editor.changing) nodes.value.value = this.written = VideoForgeColours.write(this.format, color, paint.opacity);
        if (!this.typedPercent) nodes.percent.value = `${Math.round(paint.opacity)}%`;
        this.renderSaved();
        this.place();
        this.measureSoon();
    },

    swatch(color, label) {
        const button = el('button', { type: 'button', className: 'colour', title: color.toUpperCase() });
        button.style.background = color;
        button.dataset.color = color;
        button.setAttribute('aria-label', `${label} ${color.toUpperCase()}`);
        button.addEventListener('click', () => this.use(color));
        return button;
    },

    /** Only new buttons for new colours, so the keyboard stays on the one it is on. */
    renderSwatches(node, colours, label, first = []) {
        const now = this.paint && this.color;
        if (node.dataset.colours !== colours.join()) {
            node.dataset.colours = colours.join();
            node.replaceChildren(...first, ...colours.map(color => this.swatch(color, label)));
        }
        for (const button of node.querySelectorAll('.colour')) button.setAttribute('aria-pressed', button.dataset.color === now);
    },

    renderSaved() {
        this.renderSwatches(this.nodes.saved, this.saved, 'Saved colour', [this.nodes.add]);
        for (const button of this.nodes.saved.querySelectorAll('.colour')) button.title = `${button.dataset.color.toUpperCase()}. Delete or a right click removes it.`;
        this.nodes.add.disabled = Boolean(this.paint) && this.saved.includes(this.color);
    },

    renderVideo() {
        const { video } = this.nodes;
        if (video.contains(document.activeElement) || editor.changing) return; // they do not change under the hand
        const small = new OffscreenCanvas(96, 54).getContext('2d', { willReadFrequently: true });
        small.imageSmoothingQuality = 'medium';
        small.drawImage(this.behind, 0, 0, 96, 54);
        this.renderSwatches(video, VideoForgeColours.mainColours(small.getImageData(0, 0, 96, 54).data), 'Colour from the video');
    },

    // ─── Its place ──────────────────────────────────────────────────
    /** Beside the video, or where it was dragged to. Never on the clip that is edited, except while it is dragged. */
    place() {
        const panel = $('picker');
        panel.classList.toggle('floats', Boolean(this.floats));
        if (!this.floats) return Object.assign(panel.style, { left: '', top: '', maxHeight: '' });
        panel.style.maxHeight = `${innerHeight - 20}px`;
        const { width, height } = panel.getBoundingClientRect();
        const inside = ({ x, y }) => ({ x: Math.max(10, Math.min(innerWidth - width - 10, x)), y: Math.max(10, Math.min(innerHeight - height - 10, y)) });
        let at = inside(this.floats);
        const box = $('layerBox').hidden || this.isDragged ? null : $('layerBox').getBoundingClientRect();
        const isClear = ({ x, y }) => !box || x + width <= box.left || x >= box.right || y + height <= box.top || y >= box.bottom;
        if (!isClear(at)) {
            const others = [{ x: box.left - width - 8, y: at.y }, { x: box.right + 8, y: at.y }, { x: at.x, y: box.top - height - 8 }, { x: at.x, y: box.bottom + 8 }].map(inside).filter(isClear);
            if (!others.length) {
                this.floats = null; // there is no room beside the clip
                return this.render();
            }
            at = others.reduce((best, one) => (Math.hypot(one.x - at.x, one.y - at.y) < Math.hypot(best.x - at.x, best.y - at.y) ? one : best));
        }
        this.floats = at;
        Object.assign(panel.style, { left: `${at.x}px`, top: `${at.y}px` });
    },

    startDrag(e) {
        const panel = $('picker');
        const from = panel.getBoundingClientRect();
        const head = e.currentTarget;
        const old = this.floats;
        head.setPointerCapture(e.pointerId);
        const move = ({ clientX, clientY }) => {
            if (!this.isDragged && Math.hypot(clientX - e.clientX, clientY - e.clientY) < 5) return;
            this.isDragged = true;
            this.floats = { x: from.left + clientX - e.clientX, y: from.top + clientY - e.clientY };
            this.render();
        };
        const end = (keep) => {
            for (const [name, action] of actions) head.removeEventListener(name, action);
            this.isDragged = false;
            if (!keep) this.floats = old;
            this.render();
        };
        const actions = [['pointermove', move], ['pointerup', () => end(true)], ['pointercancel', () => end(false)]];
        for (const [name, action] of actions) head.addEventListener(name, action);
    },

    /** Move it with the keyboard, from its title. */
    push(dx, dy) {
        const { left, top } = $('picker').getBoundingClientRect();
        this.floats = { x: left + dx, y: top + dy };
        this.render();
    },

    // ─── Make it ────────────────────────────────────────────────────
    make() {
        const { nodes } = this;
        const button = (label, path, action, className = 'tool') => {
            const node = el('button', { type: 'button', className, title: label }, timeline.icon(path, 16));
            node.setAttribute('aria-label', label);
            node.addEventListener('click', action);
            return node;
        };
        const range = (label, most, action) => {
            const node = el('input', { type: 'range', min: 0, max: most, step: 1 });
            node.setAttribute('aria-label', label);
            node.addEventListener('input', () => action(Number(node.value)));
            paintPanel.endWith(node);
            return node;
        };
        const field = (label, read) => {
            const node = el('input', { type: 'text', spellcheck: false, autocomplete: 'off' });
            node.setAttribute('aria-label', label);
            node.addEventListener('focus', () => node.select());
            node.addEventListener('change', read);
            node.addEventListener('keydown', (e) => { if (e.key === 'Enter') { read(); node.select(); } });
            return node;
        };

        nodes.title = el('h2');
        nodes.back = button('Put it back beside the video', 'M4 5h16v14H4zM14 5v14', () => { this.floats = null; this.render(); nodes.grip.focus(); });
        nodes.grip = el('div', { className: 'picker-grip', tabIndex: 0, role: 'button', title: 'Drag to move. The arrow keys move it too.' }, nodes.title);
        nodes.grip.setAttribute('aria-label', 'Move the colour picker with the arrow keys');
        nodes.grip.addEventListener('pointerdown', (e) => { if (e.button === 0) this.startDrag(e); });
        nodes.grip.addEventListener('keydown', (e) => {
            const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
            if (!step) return;
            e.preventDefault();
            this.push(...step.map(part => part * (e.shiftKey ? 80 : 20)));
        });
        const head = el('div', { className: 'picker-head' }, nodes.grip, nodes.back, button('Close', 'M6 6l12 12M18 6L6 18', () => this.close()));

        const [solid, gradient] = ['Solid', 'Gradient'].map(label => el('button', { type: 'button', textContent: label }));
        solid.addEventListener('click', () => { if (this.paint.to) paintPanel.paint(this.kind, { color: this.color, to: '' }); });
        gradient.addEventListener('click', () => { if (!this.paint.to) paintPanel.paint(this.kind, { to: this.paint.color === '#e8873a' ? '#fff0c9' : '#e8873a' }); });
        nodes.ways = el('div', { className: 'scales', role: 'group' }, solid, gradient);
        nodes.ways.setAttribute('aria-label', 'Kind of colour');

        nodes.stops = Object.fromEntries([['color', 'First colour'], ['to', 'Second colour']].map(([key, label]) => {
            const node = el('button', { type: 'button', className: 'picker-stop', title: label });
            node.setAttribute('aria-label', label);
            node.addEventListener('click', () => { this.stop = key; this.hsb = this.keepHue(this.color); this.render(); });
            return [key, node];
        }));
        nodes.track = el('div', { className: 'picker-track' }, ...Object.values(nodes.stops));
        nodes.turn = button('Turn the gradient', 'M12 5v14M6 13l6 6 6-6', () => paintPanel.paint(this.kind, { turn: (this.paint.turn + 45) % 360 }));
        nodes.gradient = el('div', { className: 'picker-row' }, nodes.track, button('Swap the colours', 'M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4', () => paintPanel.paint(this.kind, { color: this.paint.to, to: this.paint.color })), nodes.turn);

        nodes.knob = el('span', { className: 'picker-knob' });
        nodes.shades = el('div', { className: 'picker-shades', tabIndex: 0, role: 'slider' }, nodes.knob);
        for (const [name, value] of [['aria-label', 'Shade. Left and Right: saturation, Up and Down: brightness'], ['aria-valuemin', 0], ['aria-valuemax', 100]]) nodes.shades.setAttribute(name, value);
        const shadeAt = ({ clientX, clientY }) => {
            const { left, top, width, height } = nodes.shades.getBoundingClientRect();
            const part = (value) => Math.max(0, Math.min(1, value));
            this.mix([this.hsb[0], part((clientX - left) / width), 1 - part((clientY - top) / height)]);
        };
        nodes.shades.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            nodes.shades.setPointerCapture(e.pointerId);
            this.shading = true;
            shadeAt(e);
        });
        nodes.shades.addEventListener('pointermove', (e) => { if (this.shading) shadeAt(e); });
        for (const name of ['pointerup', 'pointercancel']) nodes.shades.addEventListener(name, () => { this.shading = false; paintPanel.end(); });
        nodes.shades.addEventListener('keydown', (e) => {
            const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key];
            if (!step || e.ctrlKey || e.altKey || e.metaKey) return;
            e.preventDefault();
            const [hue, saturation, brightness] = this.hsb;
            const size = e.shiftKey ? 0.1 : 0.01;
            this.isByKey = true;
            this.mix([hue, Math.max(0, Math.min(1, saturation + step[0] * size)), Math.max(0, Math.min(1, brightness + step[1] * size))]);
        });
        for (const event of ['keyup', 'blur']) {
            nodes.shades.addEventListener(event, () => {
                if (this.isByKey) paintPanel.end();
                this.isByKey = false;
            });
        }

        nodes.drop = button('Pick a colour from the video', 'M13 7l4 4M4 20l1-4 9-9 3 3-9 9zM14 5l1.5-1.5a2.1 2.1 0 0 1 3 0l1 1a2.1 2.1 0 0 1 0 3L18 9', (e) => tools.pickColour(color => this.use(color), { byKeys: e.detail === 0 }), 'tool picker-drop');
        nodes.hue = range('Hue', 360, value => this.mix([value, this.hsb[1], this.hsb[2]]));
        nodes.hue.classList.add('picker-hue');
        nodes.opacity = range('Opacity', 100, value => paintPanel.paint(this.kind, { opacity: value }, true));
        nodes.opacity.classList.add('picker-opacity');
        const sliders = el('div', { className: 'picker-row' }, nodes.drop, el('div', { className: 'picker-sliders' }, nodes.hue, nodes.opacity));

        nodes.format = el('select', {}, ...VideoForgeColours.FORMATS.map(name => el('option', { textContent: name })));
        nodes.format.setAttribute('aria-label', 'How the colour is written');
        nodes.format.addEventListener('change', () => { this.format = nodes.format.value; this.written = null; this.render(); });
        nodes.value = field('The colour as text', () => this.readColour());
        nodes.percent = field('Opacity, in percent', () => this.readOpacity());
        nodes.percent.addEventListener('input', () => { this.typedPercent = true; });
        const values = el('div', { className: 'picker-row picker-values' }, nodes.format, nodes.value, nodes.percent);

        [nodes.level, nodes.bar] = [el('span', { role: 'status' }), el('div')];
        nodes.fix = el('button', { type: 'button', className: 'btn', textContent: 'Fix it', title: 'Add or correct the outline, so the text is easy to read' });
        nodes.fix.addEventListener('click', () => this.fix());
        nodes.meter = el('div', { className: 'picker-meter', hidden: true }, el('div', {}, nodes.level, nodes.fix), el('div', { className: 'picker-bar' }, nodes.bar));

        [nodes.video, nodes.saved] = ['Colours from this video', 'Saved colours'].map((label) => {
            const node = el('div', { className: 'colours', role: 'group' });
            node.setAttribute('aria-label', label);
            return node;
        });
        nodes.add = button('Save this colour', 'M12 5v14M5 12h14', () => { if (!this.saved.includes(this.color)) this.save([this.color, ...this.saved].slice(0, 24)); }, 'tool colour-add');
        nodes.saved.addEventListener('contextmenu', (e) => {
            const color = e.target.closest('.colour')?.dataset.color;
            if (color) { e.preventDefault(); this.remove(color); }
        });
        nodes.saved.addEventListener('keydown', (e) => {
            const color = e.target.closest('.colour')?.dataset.color;
            if (color && e.key === 'Delete') { e.stopPropagation(); this.remove(color); }
        });

        $('picker').append(head, el('div', { className: 'picker-body' }, nodes.ways, nodes.gradient, nodes.shades, sliders, values, nodes.meter, el('h2', { textContent: 'From this video' }), nodes.video, el('h2', { textContent: 'Saved' }), nodes.saved));
        $('picker').addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                this.close();
            } else if (!e.ctrlKey && !e.metaKey && e.key !== 'Tab') e.stopPropagation(); // not for the timeline
        });
        window.addEventListener('resize', () => { if (this.kind) this.render(); });
    },
};
picker.make();
