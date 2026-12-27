/**
 * joins.js - What the user does between two clips: the tab in Effects, the button at every border in the timeline, dragging, and
 * the settings in Properties. The rules are in project.js, and how it looks is in cut-player.js and join-mixer.js.
 */
const joins = {
    TYPE: 'application/x-videoforge-join', // of a join that is dragged to a border
    REACH: 40, // pixels from a border where a dragged join still lands on it
    KINDS: {
        dissolve: { name: 'Dissolve', about: 'One melts into the next', icon: 'M3 6h11v12H3zM10 6h11v12H10z' },
        black: { name: 'Fade to black', about: 'Down to black, then up', icon: 'M3 6h7l4 6-4 6H3zM21 6h-4l-4 6 4 6h4z' },
        slide: { name: 'Slide', about: 'The next one pushes in', icon: 'M4 12h14M13 6l6 6-6 6' },
    },
    PLUS: 'M12 5v14M5 12h14',
    TICK: 'M5 12.5l4.5 4.5L19 7.5',
    cards: new Map(),
    buttons: new Map(), // id of the second clip → { node, shade, icon }
    dragged: null,      // kind
    images: [],         // the last picture of the first clip and the first one of the second
    shown: null,        // their addresses
    holds: false,       // the slider with the mouse

    kindOf: border => (border?.join ? border.join.kind : null),
    nameOf(border) { return border?.join ? this.KINDS[border.join.kind].name : 'Plain cut'; },
    /** 0.5 s */
    inSeconds: frames => `${editor.seconds(frames).toFixed(1)} s`,
    get borders() { return editor.ready ? editor.clips.slice(1).map(({ id }) => VideoForgeProject.borderOf(editor.project, id)) : []; },
    /** Where + puts it: the chosen join, else the first plain one. */
    get target() { return editor.chosenJoin || this.borders.find(({ join }) => !join) || null; },
    get isOpen() { return !$('effectsPanel').hidden && effectsPanel.group === 'joins'; },

    // ─── The tab in Effects ─────────────────────────────────────────
    make() {
        for (const [kind, { name }] of Object.entries(this.KINDS)) {
            const card = {
                canvas: el('canvas', { width: 1, height: 1, hidden: true }), state: el('span', { className: 'media-state' }), add: el('button', { type: 'button', className: 'media-add effect-add' }), key: null,
            };
            card.open = el('button', { type: 'button', className: 'media-open' }, el('span', { className: 'media-picture' }, card.canvas), el('b', { textContent: name }), card.state);
            card.node = el('div', { className: 'media-card', role: 'listitem', draggable: true, title: 'Drag it onto a join' }, card.open, card.add);
            card.node.dataset.join = kind;
            const isOn = () => this.kindOf(editor.chosenJoin) === kind;
            card.open.addEventListener('click', () => (isOn() ? panels.bring('properties') : this.add(kind)));
            card.add.addEventListener('click', () => (isOn() ? editor.setJoin(editor.chosenJoin.to.id, { kind: null }) : this.add(kind)));
            card.node.addEventListener('dragstart', (e) => {
                e.dataTransfer.setData(this.TYPE, kind);
                e.dataTransfer.effectAllowed = 'copy';
                this.dragged = kind;
                this.render();
            });
            card.node.addEventListener('dragend', () => this.endDrag());
            this.cards.set(kind, card);
            $('effectList').append(card.node);
        }
    },

    add(kind) {
        const { target } = this;
        if (target) return editor.setJoin(target.to.id, { kind });
        if (!editor.canEdit()) return;
        showToast(this.borders.length ? 'Every join has one already. Click a join in the timeline to change it.' : 'This goes between two clips. Add another video, or split this one.');
    },

    get hint() {
        if (this.dragged) return 'Drop it where two clips meet.';
        return this.borders.length || !editor.ready ? 'Press + for the chosen join, or drag it to where two clips meet.' : 'This goes between two clips. Add another video, or split this one.';
    },

    render() {
        this.renderPanel();
        $('tlView').classList.toggle('joining', this.isOpen || Boolean(this.dragged));
        for (const [kind, card] of this.cards) {
            const { name, about } = this.KINDS[kind];
            card.node.hidden = effectsPanel.group !== 'joins';
            if (!this.isOpen) continue;
            const isOn = this.kindOf(editor.chosenJoin) === kind;
            card.state.textContent = isOn ? 'On this join' : about;
            card.state.classList.toggle('ok', isOn);
            card.open.setAttribute('aria-label', `${name}, ${card.state.textContent}`);
            if (card.add.dataset.on === String(isOn)) continue;
            card.add.dataset.on = isOn;
            card.add.replaceChildren(timeline.icon(isOn ? this.TICK : this.PLUS));
            card.add.title = isOn ? 'Make this a plain cut' : 'Use it on the join';
            card.add.setAttribute('aria-label', isOn ? `Take ${name} off this join` : `Use ${name} on the join`);
        }
        if (!this.isOpen) return;
        if ($('effectHint').textContent !== this.hint) $('effectHint').textContent = this.hint;
        this.load();
    },

    /** The cards show the two clips that meet at the chosen join. */
    async load() {
        const border = this.target || this.borders[0];
        const urls = !border ? [] : [[border.from, item => Math.min(item.outFrame, VideoForgeProject.find(editor.project, item.id).media.frames) - 1], [border.to, item => item.inFrame]].map(([item, frameOf]) => {
            const { crop, turn } = item;
            const asked = [crop && `crop=${[crop.x, crop.y, crop.width, crop.height]}`, turn && `turn=${turn}`].filter(Boolean).join('&');
            return `/api/edit/${editor.fileOf(item.mediaId).id}/picture/${frameOf(item)}${asked && `?${asked}`}`;
        });
        const key = urls.join();
        if (key === this.shown) return this.paint();
        this.shown = key;
        const images = await Promise.all(urls.map(url => new Promise((resolve) => {
            const image = new Image();
            image.onload = () => resolve(image);
            image.onerror = () => resolve(null);
            image.src = url;
        })));
        if (this.shown !== key) return;
        this.images = images.filter(Boolean).length === 2 ? images : [];
        for (const card of this.cards.values()) card.key = null;
        this.paint();
    },

    paint() {
        for (const [kind, card] of this.cards) {
            const { canvas } = card;
            canvas.hidden = !this.images.length;
            if (canvas.hidden || card.node.hidden) continue;
            const { width: wide, height: high } = canvas.parentNode.getBoundingClientRect();
            if (!wide || card.key === wide) continue;
            card.key = wide;
            const density = Math.min(2, window.devicePixelRatio || 1);
            const [width, height] = [Math.round(wide * density), Math.round(high * density)];
            Object.assign(canvas, { width, height });
            const pen = canvas.getContext('2d');
            const draw = (image, by = 0) => {
                const scale = Math.max(width / image.naturalWidth, height / image.naturalHeight);
                pen.drawImage(image, (width - image.naturalWidth * scale) / 2 + by, (height - image.naturalHeight * scale) / 2, image.naturalWidth * scale, image.naturalHeight * scale);
            };
            const right = (action) => { pen.save(); pen.beginPath(); pen.rect(width / 2, 0, width, height); pen.clip(); action(); pen.restore(); };
            const [first, second] = this.images;
            if (kind === 'dissolve') {
                draw(first);
                pen.globalAlpha = 0.5;
                draw(second);
            } else if (kind === 'slide') {
                draw(first, -width / 2);
                right(() => draw(second, width / 2));
                pen.fillStyle = '#fff';
                pen.fillRect(width / 2 - density, 0, 2 * density, height);
            } else {
                draw(first);
                right(() => draw(second));
                pen.fillStyle = pen.createLinearGradient(0, 0, width, 0);
                for (const [at, dark] of [[0, 0], [0.42, 1], [0.58, 1], [1, 0]]) pen.fillStyle.addColorStop(at, `rgb(0 0 0 / ${dark})`);
                pen.fillRect(0, 0, width, height);
            }
        }
    },

    // ─── The buttons in the timeline ────────────────────────────────
    /** list: of the clips of the main video, see timeline.list(). */
    renderButtons(list) {
        const gone = new Set(this.buttons.keys());
        const isShown = editor.ready && !editor.trimming;
        for (const [i, clip] of (isShown ? list : []).entries()) {
            if (!i) continue;
            const room = Math.min(clip.length, list[i - 1].length) * timeline.scale;
            const border = VideoForgeProject.borderOf(editor.project, clip.id);
            const isChosen = editor.chosenJoin?.to.id === clip.id;
            if (room < 26 && !isChosen) continue; // nothing of the clip would be left to click. A closer view has it.
            gone.delete(clip.id);
            if (!this.buttons.has(clip.id)) this.buttons.set(clip.id, this.makeButton(clip.id));
            const { node, shade, icon } = this.buttons.get(clip.id);
            const x = clip.start * timeline.scale - 1;
            node.style.transform = shade.style.transform = `translateX(${x}px)`;
            node.classList.toggle('small', room < 60);
            node.classList.toggle('on', Boolean(border.join));
            shade.hidden = !border.join;
            const path = border.join ? this.KINDS[border.join.kind].icon : this.PLUS;
            if (node.dataset.path !== path) {
                node.dataset.path = path;
                icon.firstElementChild.setAttribute('d', path);
            }
            node.setAttribute('aria-pressed', isChosen);
            node.title = `${this.nameOf(border)} between ${border.names.join(' and ')}`;
            node.setAttribute('aria-label', node.title);
            for (const one of [shade, node]) if (!one.isConnected) $('lane').append(one);
        }
        for (const id of gone) {
            const { node, shade } = this.buttons.get(id);
            if (node === document.activeElement) $('playhead').focus();
            node.remove();
            shade.remove();
            this.buttons.delete(id);
        }
    },

    makeButton(id) {
        const icon = timeline.icon(this.PLUS, 17);
        const node = el('button', { type: 'button', className: 'join' }, icon);
        node.dataset.to = id;
        node.addEventListener('pointerdown', e => e.stopPropagation()); // not the clip below it
        node.addEventListener('click', () => editor.selectJoin(id));
        return { node, icon, shade: el('div', { className: 'join-shade' }) };
    },

    // ─── Dragging ───────────────────────────────────────────────────
    /** The id of the clip after the border that is near the pointer, or null. */
    borderAt({ clientX, clientY }) {
        const lane = $('lane').getBoundingClientRect();
        if (clientY < lane.top - 10 || clientY > lane.bottom + 10) return null;
        const found = timeline.list().slice(1).map(({ id, start }) => ({ id, away: Math.abs(lane.left + start * timeline.scale - clientX) })).sort((a, b) => a.away - b.away)[0];
        return found && found.away <= this.REACH ? found.id : null;
    },
    showDrop(id) { for (const [to, { node }] of this.buttons) node.classList.toggle('taking', to === id); },
    endDrag() {
        this.dragged = null;
        this.showDrop(null);
        this.render();
    },

    // ─── The settings in Properties ─────────────────────────────────
    renderPanel() {
        const border = editor.ready ? editor.chosenJoin : null;
        $('propJoin').hidden = !border;
        if (!border) return;
        const { join, used, names } = border;
        const locked = VideoForgeProject.mainLayer(editor.project).locked;
        $('joinNames').textContent = $('joinNames').title = names.join(' to ');
        $('joinLocked').hidden = !locked;
        $('joinFields').disabled = locked;
        for (const button of $('joinKinds').children) button.setAttribute('aria-pressed', button.dataset.kind === (join?.kind || 'plain'));
        $('joinLengthRow').hidden = !join;
        const wanted = (join?.length ?? 500) / 1000;
        if (Number($('joinLength').value) !== wanted) $('joinLength').value = wanted;
        $('joinSeconds').textContent = `${wanted.toFixed(1)} s`;
        $('joinLength').setAttribute('aria-valuetext', `${wanted.toFixed(1)} seconds`);
        const total = Math.round(editor.seconds(editor.frames) * 10) / 10;
        $('joinInfo').textContent = !join ? 'The next clip starts where this one ends. Nothing happens in between.'
            : join.kind === 'black' ? 'The length stays the same. The sound goes down and up with the picture.'
                : `The two clips overlap, so the video gets ${this.inSeconds(used?.overlap || 0)} shorter. New length: ${formatClock(total + 0.001)}.${Math.round(total * 10) % 10}. The sound fades across too.`;
        const isShort = Boolean(used) && used.side < used.wanted;
        const have = isShort ? this.inSeconds(used.length) : '';
        $('joinShort').hidden = !isShort;
        $('joinShort').textContent = isShort ? `The clip of ${VideoForgeProject.find(editor.project, used.limit.id).media.name} has too little room here, so this join takes ${have}, not ${wanted.toFixed(1)} s. Make the clip longer to get all of it.` : '';
        $('joinForAll').hidden = editor.clips.length < 3;
    },
};

for (const button of $('joinKinds').children) button.addEventListener('click', () => editor.setJoin(editor.chosenJoin.to.id, { kind: button.dataset.kind === 'plain' ? null : button.dataset.kind }));
$('joinUnlock').addEventListener('click', () => editor.setLayer(VideoForgeProject.mainLayer(editor.project).id, { locked: false }));
$('joinPlay').addEventListener('click', () => editor.playJoin());
$('joinForAll').addEventListener('click', () => editor.joinForAll());
$('joinLength').addEventListener('pointerdown', () => { joins.holds = true; });
$('joinLength').addEventListener('input', () => { if (!editor.tryJoinLength(Math.round(Number($('joinLength').value) * 1000), !joins.holds)) joins.renderPanel(); });
for (const event of ['pointerup', 'pointercancel', 'change']) $('joinLength').addEventListener(event, () => {
    if (joins.holds && event !== 'change') joins.holds = false;
    if (editor.changing && !editor.changing.byKeys) editor.endChange();
});
$('tlView').addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(joins.TYPE) || !editor.ready) return;
    joins.showDrop(joins.borderAt(e));
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
});
$('tlView').addEventListener('dragleave', (e) => { if (!$('tlView').contains(e.relatedTarget)) joins.showDrop(null); });
$('tlView').addEventListener('drop', (e) => {
    const { dragged: kind } = joins;
    if (!e.dataTransfer.types.includes(joins.TYPE) || !kind) return;
    e.preventDefault();
    const id = joins.borderAt(e);
    joins.endDrag();
    if (id) editor.setJoin(id, { kind });
    else showToast('Drop it where two clips meet');
});
joins.make();
