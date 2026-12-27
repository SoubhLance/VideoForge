/**
 * text-panel.js - What Properties shows for a text: the words, the looks and the font.
 * Everything goes through setStyle() in project.js. While somebody types, all of it is one step, see editor.js.
 */
const textPanel = {
    get item() { return editor.chosen?.layer.type === 'text' ? editor.chosen.item : null; },

    set(changes) {
        if (editor.canEdit() && this.item) editor.apply(VideoForgeProject.setStyle(editor.project, editor.selected, changes));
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
    },

    hasStyle: (item, name) => Object.entries(VideoForgeProject.STYLES[name].style).every(([key, value]) => JSON.stringify(item[key]) === JSON.stringify(value)),

    /** Write a name in its own font, when that is there. */
    showIn(node, key, bold = false) {
        node.style.fontFamily = `"VF ${key}", var(--font)`;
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
        fitPopup([$('exportBtn'), $('smallExport'), $('textWords')], 320);
        buttons.find((button, i) => fonts[i][0] === item.font)?.focus();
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
