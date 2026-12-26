/**
 * text-panel.js - What Properties shows for a text: the words, the looks, the font and the four paints.
 * Everything goes through setText() in project.js. While somebody types, all of it is one step, see editor.js.
 */
const textPanel = {
    PAINTS: { fill: 'Fill', outline: 'Outline', shadow: 'Shadow', background: 'Background' },
    SLIDERS: { outline: ['width', 'Thickness'], shadow: ['soft', 'Softness'] },
    rows: {}, // name of a paint → its nodes

    get item() { return editor.chosen?.layer.type === 'text' ? editor.chosen.item : null; },

    set(changes) {
        if (editor.canEdit() && this.item) editor.apply(VideoForgeProject.setText(editor.project, editor.selected, changes));
    },

    /** Change a part of a paint. isLive: more is coming, and all of it is one step that ends with editor.endChange(). */
    paint(kind, part, isLive = false) {
        if (isLive && editor.changing?.id !== editor.selected && !editor.startChange()) return this.render();
        if (!isLive && !editor.canEdit()) return this.render();
        const edit = project => VideoForgeProject.setText(project, editor.selected, { [kind]: { ...VideoForgeProject.find(project, editor.selected).item[kind], ...part } });
        if (isLive) editor.tryChange(edit);
        else editor.apply(edit(editor.project));
    },

    /** Put the keyboard in the words. */
    type() {
        $('textWords').focus();
        $('textWords').select();
    },

    render() {
        const { item } = this;
        if (!item) return;
        if (!this.sampled) for (const button of $('textStyles').children) button.show();
        this.sampled = true;
        const words = $('textWords');
        if (words.value !== item.text) words.value = item.text;
        $('textFontName').textContent = VideoForgeFonts.FONTS[item.font].name;
        this.showIn($('textFontName'), item.font);
        for (const button of $('textStyles').children) button.setAttribute('aria-pressed', this.hasStyle(item, button.dataset.style));
        for (const button of $('textWays').querySelectorAll('button')) button.setAttribute('aria-pressed', button.dataset.align ? item.align === button.dataset.align : item[button.dataset.way]);
        const bold = $('textWays').querySelector('[data-way="bold"]');
        bold.disabled = !VideoForgeText.hasBold(item.font);
        bold.title = bold.disabled ? 'This font has no bold letters' : '';
        const strange = VideoForgeText.missing(item);
        const isLong = VideoForgeText.isLoaded(item) && VideoForgeText.layout(item, editor.frame()).isLong;
        const notes = [
            strange.length && `No font here has ${strange.length === 1 ? 'the letter' : 'the letters'} ${strange.slice(0, 5).join(' ')}. ${strange.length === 1 ? 'It is' : 'They are'} shown as an empty box.`,
            isLong && 'This is too much text for one frame. Split it into two titles.',
        ].filter(Boolean).join(' ');
        if ($('textNote').textContent !== notes) $('textNote').textContent = notes;
        $('textNote').hidden = !notes;
        for (const kind of Object.keys(this.PAINTS)) this.renderPaint(kind, item[kind]);
    },

    hasStyle: (item, name) => Object.entries(VideoForgeProject.STYLES[name].style).every(([key, value]) => JSON.stringify(item[key]) === JSON.stringify(value)),

    /** Write a name in its own font, when that is there. */
    showIn(node, key, bold = false) {
        node.style.fontFamily = `"VF ${key}", "Hanken Grotesk"`;
        node.style.fontWeight = bold ? 700 : 400;
        VideoForgeText.load({ text: '', font: key, bold, italic: false }).catch(() => {}); // the picture and the export say it
    },

    openFonts() {
        const { item } = this;
        const fonts = Object.entries(VideoForgeFonts.FONTS);
        openMenu($('textFont'), fonts.map(([key, { name }]) => ({ label: name, checked: item.font === key, action: () => this.set({ font: key }) })));
        const buttons = popup ? [...popup.node.querySelectorAll('button')] : [];
        popup?.node.classList.add('fonts');
        for (const [i, button] of buttons.entries()) this.showIn(button, fonts[i][0]);
        buttons.find((button, i) => fonts[i][0] === item.font)?.focus();
    },

    // ─── Paints ─────────────────────────────────────────────────────
    makePaint(kind) {
        const name = this.PAINTS[kind];
        const icon = (path) => timeline.icon(path, 17);
        const eye = el('button', { type: 'button', className: 'tool' }, icon(''));
        const add = el('button', { type: 'button', className: 'tool' }, icon(''));
        const body = el('div', { className: 'paint-body' });
        const row = { eye, add, body, colours: {} };
        eye.addEventListener('click', () => this.paint(kind, { hidden: !this.item[kind].hidden }));
        add.addEventListener('click', () => {
            const isThere = Boolean(this.item[kind]);
            this.set({ [kind]: isThere ? null : VideoForgeProject.paint(kind) });
        });

        const colour = (key, label) => {
            const swatch = el('input', { type: 'color', title: `Choose the ${label}` });
            const code = el('input', { type: 'text', spellcheck: false, autocomplete: 'off', maxLength: 7 });
            swatch.setAttribute('aria-label', `${name}: ${label}`);
            code.setAttribute('aria-label', `${name}: ${label} as a code, such as #FFD84D`);
            swatch.addEventListener('input', () => this.paint(kind, { [key]: swatch.value }, true));
            const end = () => { if (editor.changing && !editor.changing.typing) editor.endChange(); };
            swatch.addEventListener('change', end);
            swatch.addEventListener('blur', end);
            const read = () => { // anything else than a colour brings the old one back
                const typed = code.value.trim().replace(/^#?/, '#').toLowerCase().replace(/^#(.)(.)(.)$/, '#$1$1$2$2$3$3');
                if (/^#[0-9a-f]{6}$/.test(typed) && this.item?.[kind] && typed !== this.item[kind][key]) this.paint(kind, { [key]: typed });
                this.render();
            };
            code.addEventListener('change', read);
            code.addEventListener('focus', () => code.select());
            const node = el('div', { className: 'paint-colour' }, swatch, code);
            row.colours[key] = { node, swatch, code };
            return node;
        };
        const slider = (key, label, unit) => {
            const [least, most] = VideoForgeProject.PAINTS[kind][key];
            const input = el('input', { type: 'range', min: least, max: most, step: 1 });
            const value = el('span', { className: 'num' });
            input.addEventListener('input', () => this.paint(kind, { [key]: Number(input.value) }, true));
            for (const event of ['change', 'blur']) input.addEventListener(event, () => { if (editor.changing && !editor.changing.typing) editor.endChange(); });
            const node = el('label', { className: 'prop-volume' }, el('span', { textContent: label }), input, value);
            input.setAttribute('aria-label', `${name}: ${label}`);
            (row.sliders ??= []).push({ key, input, value, unit, node });
            return node;
        };
        if (kind === 'fill') {
            const [solid, gradient] = ['Solid', 'Gradient'].map(label => el('button', { type: 'button', textContent: label }));
            solid.addEventListener('click', () => this.paint(kind, { to: '' }));
            gradient.addEventListener('click', () => { if (!this.item.fill.to) this.paint(kind, { to: this.item.fill.color === '#e8873a' ? '#fff0c9' : '#e8873a' }); });
            row.ways = [solid, gradient];
            const ways = el('div', { className: 'scales', role: 'group' }, solid, gradient);
            ways.setAttribute('aria-label', 'Colours of the letters');
            body.append(ways);
        }
        body.append(el('div', { className: 'paint-colours' }, colour('color', kind === 'fill' ? 'first colour' : 'colour'), ...(kind === 'fill' ? [colour('to', 'second colour')] : [])));
        if (kind === 'fill') body.append(slider('turn', 'Turn', '°'));
        body.append(slider('opacity', 'Opacity', '%'));
        if (this.SLIDERS[kind]) body.append(slider(...this.SLIDERS[kind], ''));
        const node = el('div', { className: 'paint', role: 'group' }, el('div', { className: 'paint-head' }, el('h2', { textContent: name }), eye, add), body);
        node.setAttribute('aria-label', name);
        this.rows[kind] = row;
        return node;
    },

    renderPaint(kind, paint) {
        const { eye, add, body, colours, sliders, ways } = this.rows[kind];
        const name = this.PAINTS[kind].toLowerCase();
        const draw = (button, path, label) => {
            button.querySelector('path').setAttribute('d', path);
            button.title = label;
            button.setAttribute('aria-label', label);
        };
        const icons = timeline.LAYER_BUTTONS.hidden[2];
        draw(eye, icons[Number(Boolean(paint?.hidden))], `${paint?.hidden ? 'Show' : 'Hide'} the ${name}`);
        draw(add, paint ? 'M5 12h14' : 'M12 5v14M5 12h14', `${paint ? 'Remove' : 'Add'} the ${name}`);
        eye.setAttribute('aria-pressed', Boolean(paint?.hidden));
        eye.hidden = body.hidden = !paint;
        if (!paint) return;
        body.classList.toggle('off', paint.hidden);
        for (const [key, { node, swatch, code }] of Object.entries(colours)) {
            node.hidden = !paint[key];
            if (!paint[key]) continue;
            if (swatch.value !== paint[key]) swatch.value = paint[key];
            if (code !== document.activeElement || editor.changing) code.value = paint[key].toUpperCase();
        }
        for (const { key, input, value, unit, node } of sliders) {
            node.hidden = key === 'turn' && !paint.to;
            input.value = paint[key];
            value.textContent = `${Math.round(paint[key])}${unit}`;
            input.setAttribute('aria-valuetext', value.textContent);
        }
        ways?.forEach((button, i) => button.setAttribute('aria-pressed', Boolean(paint.to) === Boolean(i)));
    },
};

// ─── Set up ─────────────────────────────────────────────────────────
for (const [key, { name, style }] of Object.entries(VideoForgeProject.STYLES)) {
    const sample = el('canvas', { className: 'style-sample' });
    const button = el('button', { type: 'button', title: `${name}: changes the font and the colours, not the words` }, sample, el('span', { textContent: name }));
    button.dataset.style = key;
    button.addEventListener('click', () => textPanel.set(style));
    $('textStyles').append(button);
    // Drawn like any text, when the first one is selected
    button.show = async () => {
        const density = window.devicePixelRatio || 1;
        const size = { width: Math.round(92 * density), height: Math.round(38 * density) };
        const text = { ...style, text: 'Aa', align: 'centre', x: 50, y: 50, size: 64, angle: 0, opacity: 100 };
        try {
            await VideoForgeText.load(text);
        } catch (err) { return; }
        Object.assign(sample, size);
        const { canvas, left, top } = VideoForgeText.draw(text, size);
        sample.getContext('2d').drawImage(canvas, left, top);
    };
}
$('textPaints').append(...Object.keys(textPanel.PAINTS).map(kind => textPanel.makePaint(kind)));

$('textWords').maxLength = VideoForgeProject.MAX_TEXT;
$('textWords').addEventListener('input', () => editor.type($('textWords').value));
$('textWords').addEventListener('blur', () => { if (document.hasFocus()) editor.endTyping(); }); // another window is no reason to end
$('textWords').addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.stopPropagation();
    $('textWords').blur();
    $('layerBox').focus();
});
$('textFont').addEventListener('click', () => textPanel.openFonts());
$('textWays').addEventListener('click', (e) => {
    const { align, way } = e.target.closest('button')?.dataset || {};
    if (align) textPanel.set({ align });
    if (way) textPanel.set({ [way]: !textPanel.item[way] });
});
$('layerBox').addEventListener('dblclick', () => { if (textPanel.item) textPanel.type(); });
