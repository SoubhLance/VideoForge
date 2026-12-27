/**
 * effects-panel.js - What the user does with effects: the Effects panel, the settings in Properties, and Before and after.
 * What an effect does is in effects.js, and which clip has it is in the project.
 */
// ─── The Effects panel ──────────────────────────────────────────────
const effectsPanel = {
    TYPE: 'application/x-videoforge-effect', // of an effect that is dragged to a clip
    HINTS: {
        joins: '', // see joins.js
        repair: 'Point at one to try it. Press + to keep it, or drag it onto a clip.',
        looks: 'Point at a look to try it. Press + to keep it. A clip has one look at a time.',
    },
    group: 'repair',
    cards: new Map(),
    dragged: null,  // kind
    tried: null,    // kind that the pointer or the keyboard is on
    shown: null,    // address of the picture in the cards
    picture: null,  // the same, loaded
    timer: null,

    make() {
        for (const [kind, { name, group }] of Object.entries(VideoForgeEffects.KINDS)) {
            const card = {
                canvas: el('canvas', { width: 1, height: 1 }), name: el('b', { textContent: name }), state: el('span', { className: 'media-state' }),
                add: el('button', { type: 'button', className: 'media-add effect-add' }), key: null,
            };
            card.open = el('button', { type: 'button', className: 'media-open' }, el('span', { className: 'media-picture' }, card.canvas), card.name, card.state);
            card.node = el('div', { className: `media-card${kind === 'fix' ? ' wide' : ''}`, role: 'listitem', draggable: true }, card.open, card.add);
            card.node.dataset.group = group;
            card.node.dataset.kind = kind;
            card.node.addEventListener('pointerenter', (e) => { if (e.pointerType !== 'touch') this.try(kind); });
            card.node.addEventListener('pointerleave', () => this.try(null));
            card.node.addEventListener('focusin', (e) => { if (e.target.matches(':focus-visible')) this.try(kind); });
            card.node.addEventListener('focusout', (e) => { if (!card.node.contains(e.relatedTarget)) this.try(null); });
            card.open.addEventListener('click', () => {
                const clip = editor.effectClip;
                if (!this.has(kind, clip)) return editor.keepEffect(kind);
                editor.select(clip.item.id);
                panels.bring('properties');
            });
            card.add.addEventListener('click', () => editor.keepEffect(kind, !this.has(kind, editor.effectClip)));
            card.node.addEventListener('dragstart', (e) => {
                e.dataTransfer.setData(this.TYPE, kind);
                e.dataTransfer.effectAllowed = 'copy';
                this.dragged = kind;
                this.try(null);
            });
            card.node.addEventListener('dragend', () => this.endDrag());
            this.cards.set(kind, card);
            $('effectList').append(card.node);
        }
    },

    /** The clip whose picture the cards show. While a title is selected, that is the video at the playhead. */
    get seen() {
        if (editor.effectClip || !editor.ready || editor.empty) return editor.effectClip;
        const at = VideoForgeProject.frameAt(editor.project, editor.position);
        return at && VideoForgeProject.find(editor.project, at.item.id);
    },

    show(group) {
        this.group = group;
        pressOne('effectGroups', 'group', group);
        this.render();
        joins.render();
    },

    has: (kind, clip) => Boolean(clip?.item.effects?.some(effect => effect.kind === kind)),

    try(kind) {
        this.tried = kind;
        editor.tryEffect(kind);
        this.renderHint();
    },

    renderHint() {
        if (this.group === 'joins') return;
        const { KINDS } = VideoForgeEffects;
        const clip = editor.effectClip;
        let text = this.HINTS[this.group];
        if (!clip && editor.chosen) text = 'Effects change video clips, not titles, shapes or sounds. Click a video clip in the timeline first.';
        else if (clip?.media.hdr) text = 'This is an HDR video. This version cannot use effects on HDR.';
        else if (this.group === 'repair' && VideoForgeProject.isImage(clip?.media)) text = 'This is a photo, so Steady is not offered.';
        else if (this.tried && clip && !this.has(this.tried, clip)) {
            const { start, length } = clip.layer.main ? VideoForgeProject.placeOfItem(editor.project, clip.item.id) : VideoForgeProject.placedLayers(editor.project).find(({ item }) => item === clip.item) || {};
            if (KINDS[this.tried].study) text = `${KINDS[this.tried].name} has to look at the whole clip first. Press + to start.`;
            else if (!(editor.position >= start && editor.position < start + length)) text = 'The playhead is not on the selected clip, so you do not see it in the viewer now.';
        }
        if ($('effectHint').textContent !== text) $('effectHint').textContent = text;
    },

    render() {
        if ($('effectsPanel').hidden) return;
        const clip = editor.effectClip;
        for (const [kind, card] of this.cards) {
            const { name, about } = VideoForgeEffects.KINDS[kind];
            const isOn = this.has(kind, clip);
            const isUseless = Boolean(clip && VideoForgeProject.whyNoEffects(clip, kind) && !clip.media.hdr); // Steady for a photo
            card.node.hidden = card.node.dataset.group !== this.group || isUseless;
            card.state.textContent = isOn ? 'On this clip' : about;
            card.state.classList.toggle('ok', isOn);
            card.open.setAttribute('aria-label', `${name}, ${card.state.textContent}`);
            card.open.title = isOn ? 'Show its settings' : '';
            if (card.add.dataset.on !== String(isOn)) {
                card.add.dataset.on = isOn;
                card.add.replaceChildren(timeline.icon(isOn ? 'M5 12.5l4.5 4.5L19 7.5' : 'M12 5v14M5 12h14'));
                card.add.title = isOn ? 'Take it off this clip' : 'Add it to this clip';
                card.add.setAttribute('aria-label', isOn ? `Take ${name} off this clip` : `Add ${name} to this clip`);
            }
        }
        this.renderHint();
        this.follow();
    },

    /** The cards show the picture at the playhead. It is only loaded when the playhead rests. */
    follow() {
        if ($('effectsPanel').hidden || editor.playing) return;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => this.load(), this.shown ? 250 : 0);
    },

    load() {
        const clip = this.seen;
        const id = clip && editor.files.find(({ mediaId }) => mediaId === clip.item.mediaId)?.id;
        if (!id) {
            this.shown = this.picture = null;
            return this.paint();
        }
        const { inFrame, outFrame, crop, turn } = clip.item;
        const { start, length } = clip.layer.main ? VideoForgeProject.placeOfItem(editor.project, clip.item.id) : VideoForgeProject.placedLayers(editor.project).find(({ item }) => item === clip.item);
        const share = editor.position >= start && editor.position < start + length ? (editor.position - start) / length : 0.5;
        const last = Math.min(outFrame, clip.media.frames) - 1;
        const frame = Math.max(0, Math.min(last, inFrame + Math.floor(share * (outFrame - inFrame))));
        const asked = [crop && `crop=${[crop.x, crop.y, crop.width, crop.height]}`, turn && `turn=${turn}`].filter(Boolean).join('&');
        const url = `/api/edit/${id}/picture/${frame}${asked && `?${asked}`}`;
        if (url === this.shown) return this.paint();
        this.shown = url;
        const image = new Image();
        image.onload = () => {
            if (this.shown !== url) return;
            this.picture = image;
            for (const card of this.cards.values()) card.key = null;
            this.paint();
        };
        image.onerror = () => { if (this.shown === url) this.shown = null; };
        image.src = url;
    },

    /** What a card shows. Fix faded colours is worked out from this one picture until the whole clip was looked at. */
    lookOf(kind, clip, image) {
        const { make, active, studyColours } = VideoForgeEffects;
        const own = clip.item.effects?.find(effect => effect.kind === kind);
        const effect = { ...(own || make(kind, { in: 0, out: 1 })), on: true };
        if (kind === 'steady') return null;
        let list = kind === 'fix' ? VideoForgeProject.studiesOf(editor.project, clip.item.mediaId) : [];
        if (kind === 'fix' && !active([effect], list)?.fix) {
            const { data, width, height } = image;
            const rgb = Uint8Array.from({ length: width * height * 3 }, (_, i) => data[Math.floor(i / 3) * 4 + i % 3]);
            const turned = (map) => { const other = new Uint8Array(rgb.length); for (let i = 0; i < width * height; i++) other.set(rgb.subarray(map(i) * 3, map(i) * 3 + 3), i * 3); return other; };
            const mirrored = i => i - i % width + width - 1 - i % width;
            list = [{ kind, in: effect.in, out: effect.out, ...studyColours([rgb, turned(mirrored), turned(i => width * height - 1 - i)], width, height) }];
        }
        return active([effect], list);
    },

    paint() {
        const clip = this.seen;
        for (const [kind, card] of this.cards) {
            if (card.node.hidden) continue;
            const { canvas } = card;
            canvas.hidden = !this.picture || !clip;
            if (canvas.hidden) continue;
            const { width: wide, height: high } = canvas.parentNode.getBoundingClientRect();
            const own = clip.item.effects?.find(effect => effect.kind === kind);
            const studied = kind === 'fix' ? VideoForgeProject.studiesOf(editor.project, clip.item.mediaId).length : 0;
            const key = JSON.stringify([this.shown, wide, own, studied]);
            if (!wide || card.key === key) continue;
            card.key = key;
            const density = Math.min(2, window.devicePixelRatio || 1);
            const [width, height] = [Math.round(wide * density), Math.round(high * density)];
            Object.assign(canvas, { width, height });
            const pen = canvas.getContext('2d', { willReadFrequently: true });
            const { naturalWidth, naturalHeight } = this.picture;
            const scale = Math.max(width / naturalWidth, height / naturalHeight);
            pen.imageSmoothingQuality = 'high';
            pen.drawImage(this.picture, (width - naturalWidth * scale) / 2, (height - naturalHeight * scale) / 2, naturalWidth * scale, naturalHeight * scale);
            const image = pen.getImageData(0, 0, width, height);
            const fx = this.lookOf(kind, clip, image);
            if (kind === 'steady') continue; // one picture cannot show it
            if (fx) EffectPainter.change(image, fx);
            const middle = Math.round(width / 2);
            pen.putImageData(image, 0, 0, middle, 0, width - middle, height);
            pen.fillStyle = '#fff';
            pen.fillRect(middle - density, 0, 2 * density, height);
        }
    },

    // ─── Drag to a clip ─────────────────────────────────────────────
    clipAt: e => e.target.closest?.('.clip:not(.ghost)') || null,
    showDrop(node) {
        for (const other of document.querySelectorAll('.clip.taking')) if (other !== node) other.classList.remove('taking');
        node?.classList.add('taking');
    },
    endDrag() {
        this.dragged = null;
        this.showDrop(null);
    },
};

$('tlView').addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes(effectsPanel.TYPE) || !editor.ready) return;
    const node = effectsPanel.clipAt(e);
    effectsPanel.showDrop(node);
    if (!node) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
});
$('tlView').addEventListener('dragleave', (e) => { if (!$('tlView').contains(e.relatedTarget)) effectsPanel.showDrop(null); });
$('tlView').addEventListener('drop', (e) => {
    const [kind, node] = [effectsPanel.dragged, effectsPanel.clipAt(e)];
    if (!e.dataTransfer.types.includes(effectsPanel.TYPE) || !kind || !node) return;
    e.preventDefault();
    const { clip } = node.dataset;
    const has = effectsPanel.has(kind, VideoForgeProject.find(editor.project, clip));
    editor.keepEffect(kind, true, clip);
    if (has) showToast(`This clip already has ${VideoForgeEffects.KINDS[kind].name}`);
    effectsPanel.endDrag();
});
$('effectGroups').addEventListener('click', (e) => {
    const { group } = e.target.closest('button')?.dataset || {};
    if (!group) return;
    effectsPanel.show(group);
});
effectsPanel.make();

// ─── The settings in Properties ─────────────────────────────────────
const clipEffects = {
    rows: new Map(), // kind → its parts
    LABELS: { strength: 'Strength', brightness: 'Brightness', contrast: 'Contrast', warmth: 'Warmth' },
    EYE: 'M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
    NO_EYE: 'M4 4l16 16M9.5 6.4A9 9 0 0 1 12 6c6 0 9.5 6 9.5 6a16 16 0 0 1-3 3.6M6 8.2A16 16 0 0 0 2.5 12s3.5 6 9.5 6a9 9 0 0 0 4-.9',
    holds: false, // a slider with the mouse. Then letting go ends the step, not a key.

    make(kind) {
        const { name, values } = VideoForgeEffects.KINDS[kind];
        const row = {
            eye: el('button', { type: 'button', className: 'tool' }), sliders: new Map(), note: el('p', { className: 'small mute' }), more: el('p', { className: 'small mute' }),
            text: el('span', { role: 'status' }), stop: el('button', { type: 'button', className: 'btn' }), bar: el('div', { className: 'study-bar', role: 'progressbar' }, el('div')),
            again: el('button', { type: 'button', className: 'btn', textContent: 'Study again', title: 'Look at the clip as it is now' }),
        };
        const minus = el('button', { type: 'button', className: 'tool', title: 'Take it off this clip' }, timeline.icon('M5 12h14', 17));
        minus.setAttribute('aria-label', `Take ${name} off this clip`);
        row.bar.setAttribute('aria-label', `Progress of ${name}`);
        row.fields = el('div');
        for (const [key, [least, most]] of Object.entries(values)) {
            const input = el('input', { type: 'range', min: least, max: most, step: 1 });
            const value = el('span', { className: 'num' });
            input.setAttribute('aria-label', `${this.LABELS[key]} of ${name}`);
            row.sliders.set(key, { input, value });
            row.fields.append(el('label', { className: 'prop-volume' }, el('span', { textContent: this.LABELS[key] }), input, value));
            input.addEventListener('pointerdown', () => { this.holds = true; });
            input.addEventListener('input', () => {
                const number = Number(input.value);
                if (editor.changing || editor.startChange(editor.selected, !this.holds)) editor.tryChange(project => VideoForgeProject.setEffect(project, editor.selected, kind, { [key]: number }));
                else this.render();
            });
            for (const event of ['pointerup', 'pointercancel', 'change']) input.addEventListener(event, () => {
                if (this.holds && event !== 'change') this.holds = false;
                if (editor.changing && !editor.changing.byKeys) editor.endChange();
            });
        }
        row.study = el('div', { className: 'study' }, el('div', { className: 'study-line' }, row.text, row.stop), row.bar);
        row.node = el('section', { className: 'effect' }, el('div', { className: 'effect-head' }, el('b', { textContent: name }), row.eye, minus), row.study, row.fields, row.note, row.more, row.again);
        row.node.setAttribute('aria-label', name);
        row.eye.addEventListener('click', () => editor.setEffect(kind, { on: !this.effect(kind).on }));
        minus.addEventListener('click', () => this.remove(kind));
        row.stop.addEventListener('click', () => (row.stop.dataset.does === 'cancel' ? this.remove(kind) : studies.again(editor.chosen.item.mediaId, this.effect(kind))));
        row.again.addEventListener('click', () => editor.setEffect(kind, {}, true));
        return row;
    },

    effect: kind => editor.chosen?.item.effects?.find(effect => effect.kind === kind),
    remove(kind) {
        editor.keepEffect(kind, false, editor.selected);
        ($('propEffects').querySelector('button') || $('propName')).focus({ focusVisible: false });
    },

    render() {
        const { chosen } = editor;
        const effects = (chosen?.layer.type === 'video' && chosen.item.effects) || [];
        $('propEffects').hidden = !effects.length;
        for (const [kind, { node }] of this.rows) if (!effects.some(effect => effect.kind === kind)) { node.remove(); this.rows.delete(kind); }
        if (!effects.length) return;
        $('propEffectFields').disabled = chosen.layer.locked;
        for (const [i, effect] of effects.entries()) {
            const { kind, on } = effect;
            if (!this.rows.has(kind)) this.rows.set(kind, this.make(kind));
            const row = this.rows.get(kind);
            const { name } = VideoForgeEffects.KINDS[kind];
            if ($('effectRows').children[i] !== row.node) $('effectRows').insertBefore(row.node, $('effectRows').children[i] ?? null);
            row.node.classList.toggle('off', !on);
            if (row.eye.dataset.on !== String(on)) {
                row.eye.dataset.on = on;
                row.eye.replaceChildren(timeline.icon(on ? this.EYE : this.NO_EYE, 17));
                row.eye.title = on ? 'Hide this effect. The export hides it too.' : 'Show this effect';
                row.eye.setAttribute('aria-label', `${on ? 'Hide' : 'Show'} ${name}`);
            }
            for (const [key, { input, value }] of row.sliders) {
                if (Number(input.value) !== effect[key]) input.value = effect[key];
                value.textContent = effect[key];
            }
        }
        this.renderStudy();
        const others = editor.project.layers.filter(({ type }) => type === 'video').flatMap(({ items }) => items).length > 1;
        $('effectsForAll').hidden = !others;
    },

    /** What the studies found, or how far they are. Often, so nothing else is drawn. */
    renderStudy() {
        const { chosen } = editor;
        for (const [kind, row] of this.rows) {
            const effect = this.effect(kind);
            if (!effect) continue;
            const { item, media } = chosen;
            const isStudied = VideoForgeEffects.KINDS[kind].study;
            const found = isStudied ? studies.stateOf(item.mediaId, effect) : null;
            const study = isStudied && !found ? VideoForgeEffects.studyOf(effect, VideoForgeProject.studiesOf(editor.project, item.mediaId)) : null;
            const state = found && !effect.on ? 'off' : found?.state;
            row.study.hidden = !found;
            row.bar.hidden = state !== 'running';
            row.stop.hidden = state === 'off';
            row.stop.dataset.does = state === 'error' ? 'again' : 'cancel';
            row.stop.textContent = state === 'error' ? 'Try again' : 'Cancel';
            const text = {
                running: `${kind === 'fix' ? 'Looking at the whole clip' : 'Studying the movement'}, ${found?.progress}%`, waiting: 'Waiting for another clip',
                error: `This did not work: ${found?.text}`, off: 'Hidden. It looks at the clip when you show it.',
            }[state] || '';
            if (row.text.textContent !== text) row.text.textContent = text;
            row.bar.setAttribute('aria-valuenow', found?.progress ?? 0);
            row.bar.firstElementChild.style.width = `${found?.progress ?? 0}%`;
            const isUseless = kind === 'fix' && study && study.found !== 'faded';
            row.fields.hidden = Boolean(found) || isUseless;
            const isLonger = study && (item.inFrame < effect.in || Math.min(item.outFrame, media.frames) > effect.out);
            let [note, more] = ['', ''];
            if (state === 'running' || state === 'waiting') note = 'You can keep working. Playing and other edits do not wait for this.';
            else if (study && kind === 'fix') {
                note = { faded: 'The same correction from start to end, so colours do not flicker.', healthy: 'The colours of this clip already look healthy, so nothing is changed.', little: 'There is too little to see in this clip, so nothing is changed. Black, damaged and nearly equal pictures do not count.' }[study.found];
                more = 'Very different scenes in one clip? Split it first, then press Study again on each part to give it its own correction.';
            } else if (study) {
                const zoom = VideoForgeEffects.zoomOf(study, effect.strength);
                note = zoom < 0.1 ? 'This clip is already calm, so almost nothing is moved.' : `Zooms in ${zoom}% to hide the moving edges.`;
            }
            if (isLonger) more = 'This clip is longer now than the part that was studied. Press Study again to include all of it.';
            row.note.textContent = note;
            row.more.textContent = more;
            row.note.hidden = !note;
            row.more.hidden = !more;
            row.again.hidden = !study || (kind === 'steady' && !isLonger);
        }
    },
};
$('effectsForAll').addEventListener('click', () => editor.effectsForAll());

// ─── Before and after ───────────────────────────────────────────────
const beforeAfter = {
    isOn: false,
    share: 0.5,

    /** Is there anything to compare at the playhead? */
    get isPossible() {
        if (!editor.ready || editor.empty || !player.edited || editor.cropping || $('cutView').hidden || !$('compareView').hidden || !viewer.picture) return false;
        const { project, position } = editor;
        const has = item => Boolean(item.effects && VideoForgeProject.lookOf(project, item).fx);
        const main = project.layers.find(layer => layer.main);
        const at = !main.hidden && main.items.some(({ effects }) => effects) && VideoForgeProject.frameAt(project, position);
        return Boolean(at && has(at.item)) || VideoForgeProject.shownLayers(project).some(({ item, start, length }) => position >= start && position < start + length && has(item));
    },

    /** Everything that depends on the place of the picture. */
    render() {
        const { isPossible } = this;
        const isShown = isPossible && this.isOn;
        $('beforeBtn').hidden = !isPossible;
        $('beforeBtn').setAttribute('aria-pressed', this.isOn);
        if (!isShown && $('effectSplit').contains(document.activeElement)) (isPossible ? $('beforeBtn') : $('playhead')).focus();
        $('effectSplit').hidden = !isShown;
        this.split(this.isOn ? this.share : null);
        const { view } = properties;
        if (!isShown || !view) return;
        Object.assign($('effectSplit').style, { left: `${view.left}px`, top: `${view.top}px`, width: `${view.picture.width * view.zoom}px`, height: `${view.picture.height * view.zoom}px` });
        $('effectSplit').style.setProperty('--split', `${this.share * 100}%`);
    },

    split(share) {
        const { cut } = editor;
        if (!cut || cut.split === share) return;
        cut.split = cut.layers.split = share;
        if (!editor.playing && editor.ready && editor.frames && player.edited && !editor.trimming) cut.show(editor.position);
    },

    toggle() {
        this.isOn = !this.isOn;
        this.render();
        if (this.isOn) $('effectRange').focus({ focusVisible: false });
    },
};
$('beforeBtn').addEventListener('click', () => beforeAfter.toggle());
$('effectRange').addEventListener('input', () => {
    beforeAfter.share = Number($('effectRange').value) / 100;
    beforeAfter.render();
});

EffectPainter.onSlow = () => {
    showToast('The graphics card cannot show the effects here, so the processor does it. The colours are the same, but playing can be slower. The export does not change.', false, 9000);
    if (editor.cut && editor.ready && editor.frames && player.edited && !editor.playing) editor.cut.show(editor.position);
};
