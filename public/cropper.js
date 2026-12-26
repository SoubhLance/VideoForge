/**
 * cropper.js - Crop and turn the selected clip in the viewer.
 *
 * While it is open, the viewer shows the whole picture of the clip, already turned, with a frame around what
 * stays. Nothing in the project changes until Done, so all of it is one step for undo, and Escape leaves no trace.
 * crop is always in pixels of the file, before it is turned. See setCrop() in project.js.
 */
const cropper = {
    id: null,       // of the clip, or null while it is closed
    crop: null,     // { x, y, width, height }, also if it is all of the picture
    turn: 0,
    picture: null,  // a canvas with the last picture of the clip
    video: null,
    wanted: null,   // frame to show next
    searching: null, // AbortController while black borders are looked for

    get found() { return this.id && editor.project ? VideoForgeProject.find(editor.project, this.id) : null; },

    // ─── Open and close ─────────────────────────────────────────────
    /** Why a clip cannot be cropped now, or an empty text. */
    problem() {
        const target = editor.chosen || VideoForgeProject.frameAt(editor.project, editor.position);
        if (!target) return 'Click a clip first';
        const { layer, media } = VideoForgeProject.find(editor.project, target.item.id);
        if (media?.kind !== 'video') return 'A sound cannot be cropped';
        return layer.locked ? `The layer ${layer.name} is locked. Unlock it first.` : '';
    },

    toggle() {
        if (this.id) return this.done();
        if (!editor.canEdit() || editor.empty) return;
        const problem = this.problem();
        if (problem) return showToast(problem);
        const id = (editor.chosen || VideoForgeProject.frameAt(editor.project, editor.position)).item.id;
        editor.pause();
        compare.clear();
        editor.select(id);
        const { item, media } = VideoForgeProject.find(editor.project, id);
        const place = this.placeOf(id);
        if (editor.position < place.start || editor.position >= place.start + place.length) editor.seek(place.start);
        Object.assign(this, { id, crop: item.crop || { x: 0, y: 0, width: media.width, height: media.height }, turn: item.turn || 0, picture: null });
        editor.cropping = this;
        this.video = el('video', { className: 'layer-video', preload: 'auto', playsInline: true, muted: true, tabIndex: -1 });
        this.video.setAttribute('aria-hidden', 'true');
        this.video.addEventListener('error', () => { if (this.id === id) this.say('This picture could not be read.'); });
        this.source = editor.sourceOf(media.id, {}, null);
        this.video.src = this.source.url;
        $('cutView').before(this.video);
        $('cropStage').hidden = false;
        this.say('');
        editor.onChange();
        this.follow();
        $('cropFrame').focus({ focusVisible: false });
    },

    close() {
        if (!this.id) return;
        this.searching?.abort();
        this.video.removeAttribute('src');
        this.video.load(); // ends its requests
        this.video.remove();
        const hadFocus = $('cropStage').contains(document.activeElement);
        Object.assign(this, { id: null, picture: null, video: null, wanted: null, searching: null });
        editor.cropping = null;
        $('cropStage').hidden = true;
        if (hadFocus) $('cropBtn').focus({ focusVisible: false });
    },

    cancel() {
        if (!this.id) return;
        this.close();
        editor.onChange();
    },

    done() {
        if (!this.id) return;
        const { id, crop, turn } = this;
        this.close();
        if (!editor.apply(VideoForgeProject.setCrop(editor.project, id, { crop, turn }, editor.frame()))) editor.onChange();
    },

    // ─── The picture ────────────────────────────────────────────────
    placeOf(id) {
        return VideoForgeProject.placeOfItem(editor.project, id) || VideoForgeProject.placedLayers(editor.project).find(({ item }) => item.id === id);
    },

    /** Show the picture at the playhead, or the nearest one of the clip. */
    async follow() {
        if (!this.id) return;
        const { start, length, frameOf } = this.placeOf(this.id);
        const isSearching = this.wanted !== null;
        this.wanted = Math.min(this.source.frames - 1, frameOf(Math.max(start, Math.min(start + Math.max(1, length) - 1, editor.position))));
        if (isSearching) return; // the newest wish is enough
        const { video, source } = this;
        while (this.video === video) {
            const frame = this.wanted;
            const right = await CutPlayer.find(video, source, frame, () => this.video === video);
            if (this.video !== video) return;
            if (right) {
                const { picture } = CutPlayer.grab(video, source);
                this.picture = Object.assign(document.createElement('canvas'), { width: picture.displayWidth, height: picture.displayHeight });
                this.picture.getContext('2d').drawImage(picture, 0, 0);
                picture.close();
                this.render();
            }
            if (this.wanted === frame) break;
        }
        this.wanted = null;
    },

    /** The size of the whole picture after it was turned, in pixels of the file. */
    get turned() {
        const { width, height } = this.found.media;
        return this.turn % 180 ? { width: height, height: width } : { width, height };
    },

    /** Where the whole picture is in the viewer. */
    get box() {
        const { media } = this.found;
        const { displayWidth, displayHeight } = VideoForgeProject.seen(media, { turn: this.turn });
        const { clientWidth, clientHeight } = $('preview');
        const [wide, high] = [Math.max(40, clientWidth - 48), Math.max(40, clientHeight - 24 - $('cropBar').offsetHeight - 32)];
        const scale = Math.min(wide / displayWidth, high / displayHeight);
        const [width, height] = [displayWidth * scale, displayHeight * scale];
        return { width, height, left: (clientWidth - width) / 2, top: 24 + (high - height) / 2 };
    },

    render() {
        if (!this.id) return;
        if (!this.found || !editor.ready) return this.cancel(); // its file was taken out
        const { box, turned, turn, crop } = this;
        Object.assign($('cropArea').style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
        const at = VideoForgeProject.turnRect(crop, this.found.media, turn);
        const place = { left: `${at.x / turned.width * 100}%`, top: `${at.y / turned.height * 100}%`, width: `${at.width / turned.width * 100}%`, height: `${at.height / turned.height * 100}%` };
        Object.assign($('cropFrame').style, place);
        Object.assign($('cropShade').style, place);
        $('cropFrame').setAttribute('aria-label', `What stays of the picture: ${at.width} by ${at.height} pixels, ${at.x} from the left and ${at.y} from the top. Arrows move it.`);
        if (this.picture) {
            const canvas = $('cropPicture');
            const density = window.devicePixelRatio || 1;
            const size = { width: Math.max(2, Math.round(box.width * density)), height: Math.max(2, Math.round(box.height * density)) };
            if (canvas.width !== size.width || canvas.height !== size.height) Object.assign(canvas, size);
            const pen = canvas.getContext('2d', { alpha: false });
            pen.imageSmoothingQuality = 'high';
            CutPlayer.paint(pen, this.picture, { part: { x: 0, y: 0, width: 1, height: 1 }, turn }, 0, 0, size.width, size.height);
        }
        this.showSize();
    },

    /** The size that the export or the clip gets. */
    showSize() {
        const { layer, item } = this.found;
        const { project } = VideoForgeProject.setCrop(editor.project, item.id, { crop: this.crop, turn: this.turn }, editor.frame());
        const after = VideoForgeProject.find(project, item.id);
        const { displayWidth, displayHeight } = VideoForgeProject.seen(after.media, after.item);
        const size = layer.main && editor.clips[0].id === item.id ? finalSize(project) : null;
        $('cropSize').textContent = size ? `New export size: ${size.width} × ${size.height}` : `New size of the clip: ${displayWidth} × ${displayHeight}`;
    },

    say(text) {
        $('cropText').textContent = text;
        $('cropText').hidden = !text;
        if (this.id && this.found) this.render(); // the bar can be higher now
    },

    // ─── Change it ──────────────────────────────────────────────────
    /** rect: of the turned picture. */
    set(rect) {
        const { media } = this.found;
        const back = VideoForgeProject.turnRect(rect, this.turned, (360 - this.turn) % 360);
        this.crop = VideoForgeProject.fitCrop(media, back) || { x: 0, y: 0, width: media.width, height: media.height };
        this.render();
    },

    /** Move the whole frame (no corner), or the edges that a handle belongs to. from: the frame before. */
    moved(from, [sx, sy] = [0, 0], dx, dy) {
        const { turned } = this;
        const along = (start, length, all, side, by, isAll) => {
            const least = Math.min(all, 32);
            if (isAll) return [Math.max(0, Math.min(all - length, start + by)), length];
            if (side < 0) { const next = Math.max(0, Math.min(start + length - least, start + by)); return [next, start + length - next]; }
            return [start, side > 0 ? Math.max(least, Math.min(all - start, length + by)) : length];
        };
        const isAll = !sx && !sy;
        const [x, width] = along(from.x, from.width, turned.width, sx, dx, isAll);
        const [y, height] = along(from.y, from.height, turned.height, sy, dy, isAll);
        this.set({ x, y, width, height });
    },

    get frame() { return VideoForgeProject.turnRect(this.crop, this.found.media, this.turn); },

    rotate() {
        this.turn = (this.turn + 90) % 360;
        this.render();
    },

    reset() {
        const { media: { width, height } } = this.found;
        Object.assign(this, { crop: { x: 0, y: 0, width, height }, turn: 0 });
        this.say('');
    },

    async removeBorders() {
        if (this.searching) return;
        const { id } = this;
        const { item, media } = this.found;
        const { signal } = this.searching = new AbortController();
        $('cropBorders').disabled = true;
        this.say('Looking for black borders');
        try {
            const { crop } = await getJson(`/api/edit/${editor.fileOf(media.id).id}/borders`, { in: item.inFrame, out: Math.min(item.outFrame, media.frames) }, signal);
            if (this.id !== id || signal.aborted) return;
            if (crop) this.crop = crop;
            this.say(crop ? 'Black borders found. Drag the edges to adjust them.' : 'No black borders were found. Nothing was changed.');
        } catch (err) {
            if (!signal.aborted) this.say(`The borders could not be checked: ${err.message}`);
        } finally {
            $('cropBorders').disabled = false;
            if (this.searching?.signal === signal) this.searching = null;
        }
    },
};

$('cropBtn').addEventListener('click', () => cropper.toggle());
$('cropBorders').addEventListener('click', () => cropper.removeBorders());
$('cropRotate').addEventListener('click', () => cropper.rotate());
$('cropReset').addEventListener('click', () => cropper.reset());
$('cropDone').addEventListener('click', () => cropper.done());

const cropSides = (target) => target.closest('.crop-handle')?.dataset.side.split(' ').map(Number);
$('cropFrame').addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const { frame: from, box, turned } = cropper;
    const sides = cropSides(e.target);
    const target = $('cropFrame');
    target.setPointerCapture(e.pointerId);
    const move = ({ clientX, clientY }) => { if (cropper.id) cropper.moved(from, sides, (clientX - e.clientX) / box.width * turned.width, (clientY - e.clientY) / box.height * turned.height); };
    const end = () => {
        target.removeEventListener('pointermove', move);
        for (const name of ['pointerup', 'pointercancel']) target.removeEventListener(name, end);
    };
    target.addEventListener('pointermove', move);
    for (const name of ['pointerup', 'pointercancel']) target.addEventListener(name, end);
});
$('cropFrame').addEventListener('keydown', (e) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (!step || e.ctrlKey || e.altKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation(); // not a frame of the video
    const by = e.shiftKey ? 20 : 2;
    cropper.moved(cropper.frame, cropSides(e.target), step[0] * by, step[1] * by);
});
document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !cropper.id || popup || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    e.stopPropagation();
    cropper.cancel();
}, true);
new ResizeObserver(() => cropper.render()).observe($('preview'));
