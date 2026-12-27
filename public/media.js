/**
 * media.js - The Media panel with every imported file.
 * The files are in editor.js. This only shows them, and calls it for every change.
 */

// media: true or false after the user opened or closed it. open: it opened by itself, only for now
// properties: like media, for the Properties panel
const view = { media: undefined, open: false, properties: undefined };

/** Media opens by itself for a second file, unless the user closed it before. */
function openMedia() {
    if (view.media !== undefined || view.open || editor.files.length < 2) return;
    view.open = true;
    panels.render();
}

// ─── Media ──────────────────────────────────────────────────────────
const media = {
    TYPE: 'application/x-videoforge-media', // of a file that is dragged to the timeline
    filter: 'all',
    cards: new Map(), // key of the file → its parts
    dragged: null,

    isSound: ({ kind, info }) => (info ? !info.video : kind === 'sound'), // also of a file that is missing
    kindOf(file) { return this.isSound(file) ? 'sound' : editor.isImage(file) ? 'image' : 'video'; },

    /** [text, class, longer text, damaged: also say that parts are damaged] */
    stateOf(file) {
        const isUsed = editor.uses(file);
        const where = isUsed ? 'In the timeline' : 'Not used yet';
        if (file.copied === 'error') return ['Cannot be played', 'bad', where];
        if (file.state === 'missing') return ['Missing', 'bad', `${file.reason || 'It was moved, renamed or deleted.'} Click to locate it.`];
        if (file.state === 'sound' && !isUsed) return ['Sound', '', 'Press + to add it as a layer'];
        if (['waiting', 'running'].includes(file.state)) return [file.state === 'waiting' ? 'Waiting to be checked' : `Checking${file.progress === null ? '' : ` ${file.progress}%`}`, '', where];
        if (['error', 'cancelled'].includes(file.state)) return [file.state === 'error' ? 'Cannot be cut' : 'Not checked', '', file.error || where];
        if (!file.found?.damaged.length) return [where, isUsed ? 'ok' : '', where];
        const more = `${where}. Damaged at ${formatDamage(file.found.damaged)}`;
        return isUsed ? [where, 'ok', more, true] : ['Damaged parts', 'bad', more];
    },

    render() {
        if ($('mediaPanel').hidden) return;
        const files = editor.listed;
        const shown = files.filter(file => this.filter === 'all' || this.kindOf(file) === this.filter);
        const gone = new Set(this.cards.keys());
        for (const [i, file] of shown.entries()) {
            gone.delete(file.key);
            const card = this.cards.get(file.key) || this.makeCard(file);
            const [text, className, more, damaged = false] = this.stateOf(file);
            const isImage = editor.isImage(file);
            const length = isImage ? 'Image' : lengthOf(file) ? formatClock(lengthOf(file)) : '';
            card.name.textContent = file.name;
            card.length.textContent = length;
            card.length.hidden = !length;
            card.picture.classList.toggle('whole', isImage);
            card.state.textContent = text;
            card.state.className = `media-state ${className}`;
            card.damaged.hidden = !damaged;
            card.open.title = `${file.name}\n${more}`;
            card.open.setAttribute('aria-label', `${file.name}, ${length}, ${text}${damaged ? ', Damaged parts' : ''}`);
            card.add.setAttribute('aria-label', `Add ${file.name} to the timeline`);
            card.node.draggable = ['ready', 'sound'].includes(file.state);
            card.add.title = this.isSound(file) ? 'Add as a new layer at the playhead' : 'Add to the end of the timeline';
            const picture = file.id && file.info?.video ? `/api/frame/${file.id}/2` : null;
            if (picture && card.picture.getAttribute('src') !== picture) card.picture.src = picture;
            card.picture.hidden = !picture;
            card.wave.toggleAttribute('hidden', !this.isSound(file));
            if ($('mediaList').children[i] !== card.node) $('mediaList').insertBefore(card.node, $('mediaList').children[i] ?? null);
        }
        for (const key of gone) {
            const { node } = this.cards.get(key);
            if (node.contains(document.activeElement)) $('mediaImport').focus();
            node.remove();
            this.cards.delete(key);
        }
        $('mediaEmpty').hidden = shown.length > 0;
        $('mediaEmpty').textContent = files.length ? 'No files of this kind' : 'Drop files here, or press Import';
    },

    makeCard(file) {
        const card = {
            picture: el('img', { alt: '', draggable: false }), length: el('span', { className: 'media-length num' }),
            name: el('b'), state: el('span'), damaged: el('span', { className: 'media-state bad', textContent: 'Damaged parts' }), add: el('button', { type: 'button', className: 'media-add', title: 'Add to the end of the timeline' }),
        };
        card.wave = $('waveIcon').content.firstElementChild.cloneNode(true);
        card.add.append($('plusIcon').content.firstElementChild.cloneNode(true));
        card.open = el('button', { type: 'button', className: 'media-open' }, el('span', { className: 'media-picture' }, card.picture, card.wave, card.length), card.name, card.state, card.damaged);
        card.open.setAttribute('aria-haspopup', 'menu');
        card.node = el('div', { className: 'media-card', role: 'listitem' }, card.open, card.add);
        card.picture.addEventListener('error', () => { card.picture.hidden = true; });
        card.add.addEventListener('click', () => editor.add(file));
        card.open.addEventListener('click', () => this.openMenu(file, card.open));
        card.open.addEventListener('keydown', (e) => {
            if (e.key !== 'Delete') return;
            e.stopPropagation(); // not the clip in the timeline
            this.remove(file);
        });
        card.node.addEventListener('contextmenu', (e) => { e.preventDefault(); this.openMenu(file, card.open); });
        card.node.addEventListener('dragstart', (e) => {
            e.dataTransfer.setData(this.TYPE, file.key);
            e.dataTransfer.effectAllowed = 'copy';
            this.dragged = file;
        });
        card.node.addEventListener('dragend', () => this.endDrag());
        this.cards.set(file.key, card);
        return card;
    },

    openMenu(file, anchor) {
        openMenu(anchor, [
            ...(file.state === 'missing' ? [{ label: 'Locate', action: () => work.locate(file) }] : [
                ...(this.isSound(file) ? [] : [{ label: 'Add to the end', action: () => editor.add(file) }]),
                { label: 'Add as a new layer', action: () => editor.addLayer(file) },
            ]),
            ...(['error', 'cancelled'].includes(file.state) ? [{ label: 'Check again', action: () => editor.prepare(file) }] : []),
            ...(file.info ? [{ label: 'File info', action: () => showFileInfo(file, anchor) }] : []),
            null,
            { label: 'Remove from Media', keys: 'Delete', action: () => this.remove(file) },
        ]);
    },

    async remove(file) {
        if (editor.opening) return showToast('The project is still being opened. Try again in a moment.');
        const isUsed = editor.uses(file);
        const { present } = editor.history || {};
        const problem = !editor.main && present && file.mediaId ? VideoForgeProject.whyKeepMedia(present, file.mediaId) : null;
        if (problem) return showToast(problem);
        const clips = editor.main ? 1 : (present?.layers || []).flatMap(({ items }) => items).filter(({ mediaId }) => mediaId === file.mediaId).length;
        if (isUsed && !await ask('Remove from the project?', `${file.name} is in the timeline. ${clips === 1 ? 'Its clip is' : `Its ${clips} clips are`} removed too. The file on your disk stays.`, 'Remove')) return;
        const wasAlone = editor.main === file;
        editor.removeFile(file);
        if (!editor.files.length) return clearWorkspace();
        if (wasAlone && editor.main) openInPlayer(editor.main);
        work.showMissing();
    },

    // ─── Drag to the timeline ───────────────────────────────────────
    isDragged: e => e.dataTransfer.types.includes(media.TYPE),

    endDrag() {
        this.dragged = null;
        this.showNoDrop();
    },

    showNoDrop() {
        timeline.showLanding(null);
        timeline.showDrop(null);
    },

    /** Where a dragged file lands: { id: of a layer with the same kind, or null for a new one }, or null for the main video. */
    layerAt(e) {
        const { layer: id } = e.target.closest?.('.lane')?.dataset || {};
        const layer = editor.layered && editor.project.layers.find(one => one.id === id);
        const kind = this.dragged && this.isSound(this.dragged) ? 'sound' : 'video';
        if (layer && !layer.main) return { id: layer.type === kind ? id : null };
        return kind === 'sound' ? { id: null } : null;
    },
};

$('tlView').addEventListener('dragover', (e) => {
    if (!media.isDragged(e) || !editor.ready) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    timeline.showLanding(media.layerAt(e) ? null : timeline.borderAt(e.clientX));
    timeline.showDrop(media.layerAt(e) ? e : null);
});
$('tlView').addEventListener('dragleave', (e) => { if (!$('tlView').contains(e.relatedTarget)) media.showNoDrop(); });
$('tlView').addEventListener('drop', (e) => {
    if (!media.isDragged(e) || !media.dragged) return;
    e.preventDefault();
    const layer = media.layerAt(e);
    if (layer) editor.addLayer(media.dragged, Math.round(timeline.timeAt(e.clientX) * timeline.fps), layer.id);
    else editor.add(media.dragged, timeline.borderAt(e.clientX));
    media.endDrag();
});

$('mediaImport').addEventListener('click', () => chooseFile());
$('mediaFilter').addEventListener('click', (e) => {
    const button = e.target.closest('[data-filter]');
    if (!button) return;
    media.filter = button.dataset.filter;
    pressOne('mediaFilter', 'filter', media.filter);
    media.render();
});
$('smallExport').addEventListener('click', () => startExport());
