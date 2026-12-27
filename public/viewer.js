/**
 * viewer.js - The bar above the picture. Zoom and Fit, and the hand in the strip of tools, only change how the picture is shown here.
 * Ratio and Picture change the export: they belong to the project, and are one step for undo.
 */
const viewer = {
    LEVELS: [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 8],
    SHAPES: { '4:3': 4 / 3, '16:9': 16 / 9, '1:1': 1, '9:16': 9 / 16, '3:4': 3 / 4, '5:4': 5 / 4, '3:2': 3 / 2, '2.35:1': 2.35 },
    zoom: null, // pixels of the screen for one of the picture, or null to fit the view
    x: 0,       // how far the middle of the picture was moved
    y: 0,
    hand: false,
    drag: null,
    session: null,

    /** Width and height of the picture that is shown, or null. */
    get picture() {
        if (editor.cropping) return null; // it has its own view
        const [width, height] = !$('cutView').hidden ? [$('cutView').width, $('cutView').height] : !video.hidden ? [video.videoWidth, video.videoHeight] : [0, 0];
        return width && height ? { width, height } : null;
    },

    /** Everything about the view: { fit, zoom, room: how far it can be moved } */
    get state() {
        const { picture } = this;
        const { clientWidth, clientHeight } = $('preview');
        if (!picture || !clientWidth || !clientHeight) return null;
        const density = window.devicePixelRatio || 1;
        const fit = Math.min(clientWidth / picture.width, clientHeight / picture.height) * density;
        const zoom = this.zoom ?? fit;
        const room = (size, box) => Math.max(0, (size * zoom / density - box) / 2);
        return { fit, zoom, room: { x: room(picture.width, clientWidth), y: room(picture.height, clientHeight) } };
    },

    render() {
        const { state } = this;
        const canMove = Boolean(state) && (state.room.x > 0.5 || state.room.y > 0.5);
        if (state) {
            this.x = Math.max(-state.room.x, Math.min(state.room.x, this.x));
            this.y = Math.max(-state.room.y, Math.min(state.room.y, this.y));
        }
        const isFit = this.zoom === null || !state;
        $('preview').style.setProperty('--view', isFit ? 'none' : `translate(${this.x}px, ${this.y}px) scale(${state.zoom / state.fit})`);
        $('viewZoom').textContent = state ? `${Math.round(state.zoom * 100)}%` : '';
        $('viewOut').disabled = !state || state.zoom <= this.LEVELS[0] * 1.01;
        $('viewIn').disabled = !state || state.zoom >= this.LEVELS.at(-1) * 0.99;
        $('viewFit').disabled = isFit;
        $('viewHand').disabled = !canMove;
        $('viewHand').title = canMove ? 'Move the view (H). Drag the picture, or use the arrow keys on this button.' : 'Zoom in to move the view';
        $('viewHand').setAttribute('aria-pressed', this.hand && canMove);
        $('preview').classList.toggle('hand', this.hand && canMove);
        properties.renderBox();
        beforeAfter.render();
        tools.render();
    },

    step(direction) {
        const { state } = this;
        if (!state) return;
        const next = direction > 0 ? this.LEVELS.find(level => level > state.zoom * 1.01) : this.LEVELS.findLast(level => level < state.zoom * 0.99);
        if (!next) return;
        this.x *= next / state.zoom; // the middle stays in the middle
        this.y *= next / state.zoom;
        this.zoom = next;
        this.render();
    },

    fit() {
        Object.assign(this, { zoom: null, x: 0, y: 0 });
        this.render();
    },

    toggleHand() {
        if ($('viewHand').disabled) return;
        this.hand = !this.hand;
        this.render();
    },

    move(x, y) {
        this.x += x;
        this.y += y;
        this.render();
    },

    // ─── Ratio and picture ──────────────────────────────────────────
    shapeName({ width, height }) {
        const shape = width / height;
        return Object.keys(this.SHAPES).find(name => Math.abs(shape / this.SHAPES[name] - 1) < 0.012) || `${shape.toFixed(2)}:1`;
    },

    /** The project, the settings or the file changed. size: of the export, or null for sound. */
    update(size) {
        if (this.session !== editor.session) {
            this.session = editor.session;
            this.hand = false;
            this.fit();
        }
        const { project } = editor;
        const hasPicture = editor.state !== 'none' && editor.current?.info?.video !== null;
        $('viewerBar').hidden = !hasPicture || editor.empty;
        const canChoose = editor.ready && !editor.empty && !editor.cropping;
        const { ratio, picture } = (project || editor.saved)?.output || { ratio: 'original', picture: 'fit' };
        const base = canChoose ? VideoForgeProject.baseSize(project) : null;
        $('ratio').options[0].textContent = base ? `Original ${this.shapeName(base)}` : 'Original';
        $('ratio').value = ratio;
        $('picture').value = picture;
        $('ratio').disabled = !canChoose;
        const all = canChoose && size ? VideoForgeProject.PICTURES.map(kind => editor.placesOf({ ...project, output: { ...project.output, picture: kind } })) : [];
        const changes = all.some(places => places !== all[0]);
        $('picture').disabled = !canChoose || (!changes && picture === 'fit');
        const wait = canChoose ? '' : editor.cropping ? 'Finish the crop first' : 'Wait until the video is checked';
        $('ratio').title = wait || 'The shape of the exported video';
        $('picture').title = wait || (changes ? 'How the picture gets into another shape' : 'The picture already fills the frame');
        $('ratioSize').hidden = !size || !canChoose || (ratio === 'original' && !VideoForgeProject.isCropped(project));
        $('ratioSize').textContent = size ? `${size.width} × ${size.height}` : '';
        this.render();
    },
};

for (const name of ['ratio', 'picture']) $(name).addEventListener('change', () => {
    editor.pick({ [name]: $(name).value });
    projectChanged(); // shows the old one again if it was not possible
});
for (const [id, action] of Object.entries({ viewOut: () => viewer.step(-1), viewIn: () => viewer.step(1), viewFit: () => viewer.fit() })) {
    $(id).addEventListener('click', () => {
        const button = document.activeElement;
        action();
        if (button?.disabled) $(id === 'viewOut' ? 'viewIn' : 'viewOut').focus(); // the keyboard is not lost
    });
}
$('viewHand').addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [40, 0], ArrowRight: [-40, 0], ArrowUp: [0, 40], ArrowDown: [0, -40] }[e.key];
    if (!step || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation(); // not a frame of the video
    viewer.move(...step);
});
$('preview').addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !$('preview').classList.contains('hand') || e.target.closest('button, a')) return;
    e.preventDefault();
    $('preview').setPointerCapture(e.pointerId);
    viewer.drag = { x: e.clientX, y: e.clientY };
});
$('preview').addEventListener('pointermove', (e) => {
    if (!viewer.drag) return;
    viewer.move(e.clientX - viewer.drag.x, e.clientY - viewer.drag.y);
    viewer.drag = { x: e.clientX, y: e.clientY };
});
for (const name of ['pointerup', 'pointercancel']) $('preview').addEventListener(name, () => { viewer.drag = null; });
$('preview').addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault();
    if (e.deltaY) viewer.step(e.deltaY < 0 ? 1 : -1);
}, { passive: false });

document.addEventListener('DOMContentLoaded', () => { // the first answer can come before the other files are there
    new ResizeObserver(() => viewer.render()).observe($('preview'));
    new MutationObserver(() => viewer.render()).observe($('cutView'), { attributes: true, attributeFilter: ['width', 'height', 'hidden'] });
});
video.addEventListener('resize', () => viewer.render());
