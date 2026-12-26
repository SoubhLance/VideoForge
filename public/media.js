/**
 * media.js - The Media panel with every imported file, and the View menu that turns panels on and off.
 * The files are in editor.js. This only shows them, and calls it for every change.
 */

// ─── View ───────────────────────────────────────────────────────────
// What the user turned on or off is remembered. open: Media opened by itself, only for now
const view = { media: undefined, settings: true, queue: true, open: false };

const mediaIsOpen = () => view.media ?? view.open;

function loadView(saved) {
    for (const name of ['media', 'settings', 'queue']) if (typeof saved?.[name] === 'boolean') view[name] = saved[name];
    showView();
}

function showView() {
    const focused = document.activeElement;
    $('mediaPanel').hidden = !mediaIsOpen();
    $('settingsPanel').hidden = !view.settings;
    $('smallExport').hidden = view.settings;
    $('center').classList.toggle('no-queue', !view.queue);
    if (focused && focused !== document.body && !focused.checkVisibility()) document.querySelector('[data-menu="view"]').focus();
    media.render();
    timeline.plan();
}

/** Media opens by itself for a second file, unless the user closed it before. */
function openMedia() {
    if (view.media !== undefined || view.open || editor.files.length < 2) return;
    view.open = true;
    showView();
}

function setView(name, on) {
    view[name] = on;
    library.view = { media: view.media, settings: view.settings, queue: view.queue };
    saveLibrary();
    showView();
}

const viewMenu = () => [
    { label: 'Media', ticked: mediaIsOpen(), action: () => setView('media', !mediaIsOpen()) },
    { label: 'Export settings', ticked: view.settings, action: () => setView('settings', !view.settings) },
    { label: 'Queue', ticked: view.queue, action: () => setView('queue', !view.queue) },
];

// ─── Media ──────────────────────────────────────────────────────────
const media = {
    TYPE: 'application/x-videoforge-media', // of a file that is dragged to the timeline
    filter: 'all',
    cards: new Map(), // key of the file → its parts
    dragged: null,

    isSound: ({ kind, info }) => (info ? !info.video : kind === 'sound'), // also of a file that is missing

    /** [text, class, longer text] */
    stateOf(file) {
        const isUsed = editor.main === file || (!editor.main && editor.used.includes(file));
        const where = isUsed ? 'In the timeline' : 'Not used yet';
        if (file.state === 'missing') return ['Missing', 'bad', `${file.reason || 'It was moved, renamed or deleted.'} Click to locate it.`];
        if (file.state === 'sound' && !isUsed) return ['Sound', '', 'Sound layers are coming in a later version'];
        if (['waiting', 'running'].includes(file.state)) return [file.state === 'waiting' ? 'Waiting to be checked' : `Checking${file.progress === null ? '' : ` ${file.progress}%`}`, '', where];
        if (['error', 'cancelled'].includes(file.state)) return [file.state === 'error' ? 'Cannot be cut' : 'Not checked', '', file.error || where];
        if (file.found?.damaged.length) return ['Damaged parts', 'bad', `${where}. Damaged at ${formatDamage(file.found.damaged)}`];
        return [where, isUsed ? 'ok' : '', where];
    },

    render() {
        if ($('mediaPanel').hidden) return;
        const files = editor.listed;
        const shown = files.filter(file => this.filter === 'all' || this.isSound(file) === (this.filter === 'sound'));
        const gone = new Set(this.cards.keys());
        for (const [i, file] of shown.entries()) {
            gone.delete(file.key);
            const card = this.cards.get(file.key) || this.makeCard(file);
            const [text, className, more] = this.stateOf(file);
            const length = lengthOf(file) ? formatClock(lengthOf(file)) : '';
            card.name.textContent = file.name;
            card.length.textContent = length;
            card.length.hidden = !length;
            card.state.textContent = text;
            card.state.className = `media-state ${className}`;
            card.open.title = `${file.name}\n${more}`;
            card.open.setAttribute('aria-label', `${file.name}, ${length}, ${text}`);
            card.add.setAttribute('aria-label', `Add ${file.name} to the timeline`);
            card.node.draggable = file.state === 'ready';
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
            name: el('b'), state: el('span'), add: el('button', { type: 'button', className: 'media-add', title: 'Add to the end of the timeline' }),
        };
        card.wave = $('waveIcon').content.firstElementChild.cloneNode(true);
        card.add.append($('plusIcon').content.firstElementChild.cloneNode(true));
        card.open = el('button', { type: 'button', className: 'media-open' }, el('span', { className: 'media-picture' }, card.picture, card.wave, card.length), card.name, card.state);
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
            ...(file.state === 'missing' ? [{ label: 'Locate', action: () => work.locate(file) }] : [{ label: 'Add to the end', action: () => editor.add(file) }]),
            ...(['error', 'cancelled'].includes(file.state) ? [{ label: 'Check again', action: () => editor.prepare(file) }] : []),
            ...(file.info ? [{ label: 'File info', action: () => showFileInfo(file, anchor) }] : []),
            null,
            { label: 'Remove from Media', keys: 'Delete', action: () => this.remove(file) },
        ]);
    },

    async remove(file) {
        if (editor.opening) return showToast('The project is still being opened. Try again in a moment.');
        const isUsed = editor.main === file || (!editor.main && editor.used.includes(file));
        const clips = editor.main ? 1 : editor.clips.filter(({ mediaId }) => mediaId === file.mediaId).length;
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
        timeline.showLanding(null);
    },
};

$('tlView').addEventListener('dragover', (e) => {
    if (!media.isDragged(e) || !editor.ready) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    timeline.showLanding(timeline.borderAt(e.clientX));
});
$('tlView').addEventListener('dragleave', (e) => { if (!$('tlView').contains(e.relatedTarget)) timeline.showLanding(null); });
$('tlView').addEventListener('drop', (e) => {
    if (!media.isDragged(e) || !media.dragged) return;
    e.preventDefault();
    editor.add(media.dragged, timeline.borderAt(e.clientX));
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
