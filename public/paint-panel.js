/**
 * paint-panel.js - The paints of a text, a shape or a drawing in Properties: fill, outline, shadow and background.
 * Each colour is one button that opens the picker, see picker.js. Everything goes through setStyle() in project.js.
 */
const paintPanel = {
    PAINTS: { fill: 'Fill', outline: 'Outline', shadow: 'Shadow', background: 'Background' },
    SLIDERS: { outline: ['width', 'Thickness'], shadow: ['soft', 'Softness'] },
    rows: {}, // name of a paint → its nodes

    get item() { return editor.chosen?.media.isDrawn ? editor.chosen.item : null; },
    /** Which paints the selected clip has. */
    kinds(item = this.item) { return item && !VideoForgeProject.isBlur(item) ? Object.keys(this.PAINTS).filter(kind => item[kind] !== undefined) : []; },
    nameOf(kind) { return kind === 'outline' && this.item?.strokes ? 'Line' : this.PAINTS[kind]; },

    set(changes) {
        if (editor.canEdit() && this.item) editor.apply(VideoForgeProject.setStyle(editor.project, editor.selected, changes));
    },

    /** Change a part of a paint. isLive: more is coming, and all of it is one step that ends with end(). */
    paint(kind, part, isLive = false) {
        if (isLive && editor.changing?.id !== editor.selected && !editor.startChange()) return this.render();
        if (!isLive && !editor.canEdit()) return this.render();
        const edit = project => VideoForgeProject.setStyle(project, editor.selected, { [kind]: { ...VideoForgeProject.find(project, editor.selected).item[kind], ...part } });
        if (isLive) editor.tryChange(edit);
        else editor.apply(edit(editor.project));
    },
    end() { if (editor.changing && !editor.changing.typing) editor.endChange(); },

    /** A slider ends its step itself. Only then: the next one may have begun before this one loses the keyboard. */
    endWith(slider) {
        let isOpen = false;
        slider.addEventListener('input', () => { isOpen = true; });
        for (const event of ['change', 'blur']) slider.addEventListener(event, () => { if (isOpen) { isOpen = false; this.end(); } });
    },

    make(kind) {
        const icon = (path) => timeline.icon(path, 17);
        const eye = el('button', { type: 'button', className: 'tool' }, icon(''));
        const add = el('button', { type: 'button', className: 'tool' }, icon(''));
        const swatch = el('span', { className: 'swatch' }, el('span'));
        const [code, percent] = [el('span', { className: 'paint-code' }), el('span', { className: 'num mute' })];
        const colour = el('button', { type: 'button', className: 'paint-colour' }, swatch, code, percent);
        colour.setAttribute('aria-haspopup', 'dialog');
        const [head, body] = [el('h2'), el('div', { className: 'paint-body' }, colour)];
        const node = el('div', { className: 'paint', role: 'group' }, el('div', { className: 'paint-head' }, head, eye, add), body);
        const row = { node, head, eye, add, body, colour, swatch, code, percent };
        eye.addEventListener('click', () => this.paint(kind, { hidden: !this.item[kind].hidden }));
        add.addEventListener('click', () => this.set({ [kind]: this.item[kind] ? null : VideoForgeProject.paint(kind) }));
        colour.addEventListener('click', () => picker.toggle(kind));
        if (this.SLIDERS[kind]) {
            const [key, label] = this.SLIDERS[kind];
            const [least, most] = VideoForgeProject.PAINTS[kind][key];
            const input = el('input', { type: 'range', min: least, max: most, step: 1 });
            const value = el('span', { className: 'num' });
            input.addEventListener('input', () => this.paint(kind, { [key]: Number(input.value) }, true));
            this.endWith(input);
            input.setAttribute('aria-label', `${this.PAINTS[kind]}: ${label}`);
            body.append(el('label', { className: 'prop-volume' }, el('span', { textContent: label }), input, value));
            row.slider = { key, input, value };
        }
        this.rows[kind] = row;
        return node;
    },

    /** CSS for a paint, the same as shape.js draws it. */
    cssOf({ color, to, turn }) { return to ? `linear-gradient(${turn}deg, ${color}, ${to})` : `linear-gradient(${color}, ${color})`; },

    render() {
        const { item } = this;
        const kinds = this.kinds();
        for (const kind of Object.keys(this.PAINTS)) {
            this.rows[kind].node.hidden = !kinds.includes(kind);
            if (kinds.includes(kind)) this.renderRow(kind, item[kind]);
        }
        picker.render();
    },

    renderRow(kind, paint) {
        const { node, head, eye, add, body, colour, swatch, code, percent, slider } = this.rows[kind];
        const name = this.nameOf(kind);
        const draw = (button, path, label) => {
            button.querySelector('path').setAttribute('d', path);
            button.title = label;
            button.setAttribute('aria-label', label);
        };
        head.textContent = name;
        node.setAttribute('aria-label', name);
        draw(eye, timeline.LAYER_BUTTONS.hidden[2][Number(Boolean(paint?.hidden))], `${paint?.hidden ? 'Show' : 'Hide'} the ${name.toLowerCase()}`);
        draw(add, paint ? 'M5 12h14' : 'M12 5v14M5 12h14', `${paint ? 'Remove' : 'Add'} the ${name.toLowerCase()}`);
        eye.setAttribute('aria-pressed', Boolean(paint?.hidden));
        eye.hidden = body.hidden = !paint;
        add.hidden = name === 'Line'; // a drawing has nothing else
        if (!paint) return;
        body.classList.toggle('off', paint.hidden);
        swatch.firstChild.style.background = this.cssOf(paint);
        swatch.firstChild.style.opacity = paint.opacity / 100;
        code.textContent = paint.to ? 'Gradient' : paint.color.toUpperCase();
        percent.textContent = `${Math.round(paint.opacity)}%`;
        colour.setAttribute('aria-label', `${name} colour, ${paint.to ? `gradient from ${paint.color} to ${paint.to}` : paint.color}, ${Math.round(paint.opacity)}%`);
        colour.setAttribute('aria-expanded', picker.kind === kind);
        if (!slider) return;
        slider.input.value = paint[slider.key];
        slider.value.textContent = Math.round(paint[slider.key]);
    },
};
$('paints').append(...Object.keys(paintPanel.PAINTS).map(kind => paintPanel.make(kind)));
