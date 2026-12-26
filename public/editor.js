/**
 * editor.js - The open files and their edit: getting them ready, every change, undo and playback.
 * The timeline and Media only show what is here. The rules of the edits are in project.js.
 *
 * A file is { key, id: of the server, mediaId: in the project, name, size, ext, info: from the server,
 * state, progress, error, found: { frames, fps, damaged, ... }, wave }. Its state is waiting, running,
 * ready, cancelled, error, sound for a file without a picture, or missing.
 */
const editor = {
    files: [],        // in the order they were imported
    main: null,       // the file that is shown alone, until its frames are counted
    history: null,
    opening: false,   // a project was opened, and its videos are not counted yet
    selected: null,   // id of a clip
    trimming: null,   // { id, edge } while an end of a clip is moved
    moving: false,    // while a clip is dragged to another place
    cut: null,        // CutPlayer, made for the first file that needs it
    finished: false,  // played to the end, so the next play starts from the beginning
    session: 0,       // a new number when something else is in the timeline
    nextKey: 1,
    changes: [],      // of the numbering, for onNumbered
    target: { resolution: 'source', scale: 1 }, // what is exported, see frameSize() in project.js. null: only the sound
    onNumbered: () => {}, // the frames are not the ones that were saved, see renumber()
    onChange: () => {}, // the clips, the files, the selection or a state changed
    onMove: () => {},   // only the playhead moved

    // ─── What is there ──────────────────────────────────────────────
    /** The project as it is edited, or null until the frames are counted. */
    get project() { return this.main || this.opening ? null : this.history?.present ?? null; },
    /** A project that was opened, until its videos are counted. */
    get saved() { return this.opening ? this.history.present : null; },
    get used() { return this.history ? VideoForgeProject.usedMedia(this.history.present).map(({ id }) => this.fileOf(id)) : []; },
    /** The file that decides what the timeline can do. */
    get deciding() {
        if (this.main) return this.main;
        const { used } = this;
        return ['missing', 'error', 'cancelled', 'running', 'waiting'].map(state => used.find(file => file.state === state)).find(Boolean) || null;
    },
    get state() { return this.deciding?.state || (this.history ? 'ready' : 'none'); },
    get progress() { return this.deciding?.progress ?? null; },
    get error() { return this.deciding?.error ?? null; },
    /** The file that is alone, or the one of the first clip. */
    get current() { return this.main || this.used[0] || null; },
    get ready() { return this.state === 'ready' && Boolean(this.project); },
    get clips() { return this.project ? VideoForgeProject.mainLayer(this.project).items : []; },
    get frames() { return this.project ? VideoForgeProject.totalFrames(this.project) : 0; },
    /** Everything was deleted. Undo still works. */
    get empty() { return Boolean(this.project) && this.clips.length === 0; },
    get edited() { return Boolean(this.project) && !this.empty && !VideoForgeProject.isUnedited(this.project); },
    get joined() { return Boolean(this.project) && VideoForgeProject.isJoin(this.project); },
    /** One file whose ratio, or the way its picture is fitted, changes the export. */
    get framed() { return Boolean(this.project && this.target) && !this.empty && VideoForgeProject.isFramed(this.project, this.target); },
    /** Nothing was ever changed, apart from another whole video in the timeline. */
    get untouched() {
        const { history } = this;
        return !history || [...history.past, history.present, ...history.future].every(VideoForgeProject.isUntouched);
    },
    get canUndo() { return !this.main && Boolean(this.history?.past.length); },
    get canRedo() { return !this.main && Boolean(this.history?.future.length); },
    get position() { return this.cut?.position ?? 0; },

    fileOf(mediaId) { return this.files.find(file => file.mediaId === mediaId); },
    fps() {
        const [num, den = 1] = this.history.present.output.fps.split('/').map(Number);
        return num / den;
    },
    seconds(frames) { return VideoForgeProject.toMicroseconds(frames, this.history.present.output.fps) / 1e6; },

    // ─── Files ──────────────────────────────────────────────────────
    /** imported: { id, originalName, size, ext }. more: what is known from a project. */
    makeFile(imported, info, more = {}) {
        return {
            key: `f${this.nextKey++}`, id: imported?.id ?? null, mediaId: null, name: imported?.originalName, size: imported?.size, ext: imported?.ext, info,
            state: info && !info.video ? 'sound' : 'waiting', progress: null, error: null, found: null, wave: null, round: 0, failures: 0, stopping: null, ...more,
        };
    },

    /** The first file. It can be played and exported at once. */
    start(file) {
        this.close();
        this.files = [file];
        this.show(file);
    },

    /** Another file takes the place in the timeline. When its frames are counted, that is one step. */
    replace(file) {
        this.leavePlayer();
        this.files.push(file);
        this.show(file);
    },

    show(file) {
        this.main = file;
        file.shown = true;
        this.selected = null;
        this.session++;
        this.onChange();
        this.prepare(file);
    },

    /** Only into Media. */
    addFile(file) {
        this.files.push(file);
        this.onChange();
        this.prepare(file);
    },

    /** Show a project. files: one for each of its media, some of them missing. */
    openProject(project, files) {
        this.close();
        Object.assign(this, { files, history: VideoForgeProject.createHistory(project), opening: true });
        this.session++;
        this.endOpening();
        this.onChange();
        for (const file of [...this.used, ...files.filter(other => !this.used.includes(other))]) this.prepare(file);
    },

    /** Everything in the timeline is counted, or something is missing: show the clips. */
    endOpening() {
        if (this.opening && ['ready', 'missing'].includes(this.state)) this.opening = false;
    },

    close() {
        for (const file of this.files) if (['waiting', 'running'].includes(file.state)) this.cancel(file).catch(() => {});
        this.leavePlayer();
        Object.assign(this, { files: [], main: null, history: null, opening: false, selected: null, trimming: null, moving: false, finished: false, changes: [] });
        this.session++;
        this.onChange();
    },

    setState(file, state, { progress = null, error = null } = {}) {
        Object.assign(file, { state, progress, error });
        this.onChange();
    },

    /** Count the frames, and make a small copy if the player needs one. Playing and exporting go on. */
    async prepare(file, forceCopy = false) {
        if (!file.id || file.state === 'sound') {
            if (file.state === 'sound') this.adopt();
            return;
        }
        const round = ++file.round;
        const given = () => !this.files.includes(file) || file.round !== round; // closed, or cancelled
        this.setState(file, 'waiting');
        try {
            await file.stopping?.catch(() => {}); // the last try has to be over first
            if (given()) return;
            let answer = await getJson(`/api/edit/${file.id}`, { forceCopy });
            while (!given() && ['waiting', 'running'].includes(answer.state)) {
                if (file.state !== answer.state || file.progress !== answer.progress) this.setState(file, answer.state, answer);
                await new Promise(resolve => setTimeout(resolve, 300));
                answer = await getJson(`/api/edit/${file.id}`);
            }
            if (given()) return;
            if (answer.state === 'ready') this.counted(file, answer);
            else this.setState(file, answer.state === 'cancelled' ? 'cancelled' : 'error', answer);
        } catch (err) {
            if (!given()) this.setState(file, 'error', { error: err.message });
        }
    },

    /** Shows it at once. The program behind it needs a moment to stop. */
    async cancel(file = this.deciding) {
        file.round++;
        this.setState(file, 'cancelled');
        file.stopping = getJson(`/api/edit/${file.id}/cancel`, {});
        await file.stopping;
    },

    mediaFrom({ name, state, info, found }) {
        if (state === 'sound') return { kind: 'sound', name, path: '', duration: Math.round((Number(info.duration) || 0) * 1e6), hasSound: true };
        const { frames, numbering, fps, width, height, hasSound, displayWidth, displayHeight, sampleRate, channels, layout, hdr } = found;
        return { kind: 'video', name, path: '', frames, numbering, fps, width, height, hasSound, displayWidth, displayHeight, sampleRate, channels, layout, hdr };
    },

    /** The frames of a file are known now. */
    counted(file, found) {
        const again = file.found !== null;
        Object.assign(file, { found, state: 'ready', progress: null, error: null });
        if (file.mediaId && this.history) this.renumber(file, found);
        else if (!this.history && file.shown) this.begin(file);
        else if (this.main === file) {
            const added = VideoForgeProject.addMedia(this.history, this.mediaFrom(file));
            file.mediaId = added.id;
            this.history = VideoForgeProject.commit(added.history, VideoForgeProject.showOnly(added.history.present, added.id).project);
        }
        if (this.main === file) this.main = null;
        this.adopt();
        this.endOpening();
        this.onChange();
        if (!this.ready) return;
        if (player.edited) {
            if (again || this.used.includes(file)) this.openPlayer(this.position);
        } else if (player.playing()) video.addEventListener('pause', () => this.takeOver(), { once: true });
        else this.takeOver();
        if (this.changes.length) this.onNumbered(this.changes.splice(0));
    },

    /** The first project, with one whole video. */
    begin(file) {
        file.mediaId = 'm1';
        this.history = VideoForgeProject.createHistory(VideoForgeProject.create(this.mediaFrom(file)));
    },

    /** Files that are ready belong to the project, also when nothing uses them. */
    adopt() {
        if (!this.history) return;
        for (const file of this.files) {
            if (file.mediaId || !['ready', 'sound'].includes(file.state) || file === this.main) continue;
            const { history, id } = VideoForgeProject.addMedia(this.history, this.mediaFrom(file));
            this.history = history;
            file.mediaId = id;
        }
    },

    renumber(file, found) {
        const { change } = VideoForgeProject.renumber(this.history.present, file.mediaId, found);
        if (change && this.used.includes(file)) this.changes.push(change);
        const fit = project => (project.media.some(({ id }) => id === file.mediaId) ? VideoForgeProject.renumber(project, file.mediaId, found).project : project);
        this.history = VideoForgeProject.everywhere(this.history, fit);
    },

    /** The user found a missing video. It is counted again. */
    located(file, imported, info) {
        Object.assign(file, { id: imported.id, name: imported.originalName, size: imported.size, ext: imported.ext, info, reason: null });
        const rename = project => ({ ...project, media: project.media.map(media => (media.id === file.mediaId ? { ...media, name: file.name } : media)) });
        this.history = VideoForgeProject.everywhere(this.history, rename);
        this.prepare(file);
    },

    /** Take a file out of Media, with all its clips. That is one step. The file on the disk stays. */
    removeFile(file) {
        this.pause();
        if (!this.history || this.main === file) {
            const others = this.files.filter(other => other !== file && !other.removed);
            if (['waiting', 'running'].includes(file.state)) this.cancel(file).catch(() => {});
            const next = others.find(({ state }) => state !== 'sound') || others[0];
            if (this.main !== file || !next || this.history) {
                this.files = others;
                if (this.main !== file) return this.onChange();
                this.main = null;
                this.session++;
                if (!this.history) return this.close();
                this.onChange();
                return this.takeOver();
            }
            this.leavePlayer();
            this.files = others;
            this.show(next);
            return;
        }
        if (!file.mediaId) { // not counted yet, or it cannot be
            if (['waiting', 'running'].includes(file.state)) this.cancel(file).catch(() => {});
            this.files = this.files.filter(other => other !== file);
            return this.onChange();
        }
        this.change(VideoForgeProject.commit(this.history, VideoForgeProject.removeMedia(this.history.present, file.mediaId)));
        this.endOpening();
        if (this.ready && !this.empty) this.takeOver();
    },

    /** Files that Media shows. One that was taken out comes back with undo. */
    get listed() {
        const known = this.history && !this.main ? new Set(this.history.present.media.map(({ id }) => id)) : null;
        return this.files.filter(({ mediaId }) => !known || !mediaId || known.has(mediaId));
    },

    // ─── Playback ───────────────────────────────────────────────────
    /** Go on in the player that knows the frame numbers, at the same place. */
    takeOver() {
        if (!this.ready || player.edited) return;
        const position = VideoForgeProject.isUntouched(this.project) ? Math.floor(player.time() * this.fps() + 0.01) : 0;
        const wasPlaying = player.playing();
        video.pause();
        this.cut ??= new CutPlayer($('cutView'), {
            onFrame: () => { this.finished = false; this.onMove(); },
            onPlaying: playing => player.showPlaying(playing),
            onEnd: () => { this.finished = true; this.onMove(); },
            onProblem: source => this.playerFailed(source),
        });
        player.edited = this;
        this.openPlayer(position).then(() => {
            if (player.edited !== this) return;
            $('cutView').hidden = false;
            player.unload();
            if (wasPlaying) this.cut.play();
        });
    },

    /** The size of the result, as the player shows it. AI only changes how many pixels it has. */
    frame(project = this.project) { return VideoForgeProject.frameSize(project, { resolution: this.target?.resolution }); },

    /** Where the pictures of all files are in the result, as text to compare. */
    placesOf(project) {
        const frame = this.frame(project);
        return JSON.stringify(VideoForgeProject.usedMedia(project).map(media => VideoForgeProject.place(frame, media, project.output.picture)));
    },

    /** Where the picture of a file is in the result, or null if it is all of it. */
    placeOf(mediaId) {
        const { project } = this;
        const { ratio, picture } = project.output;
        const isWhole = !this.joined && picture === 'fit' && ratio === 'original' && (this.target?.resolution ?? 'source') === 'source';
        return isWhole ? null : VideoForgeProject.place(this.frame(), project.media.find(media => media.id === mediaId), picture);
    },

    /** Ratio, picture or resolution changed. The playback goes on, only the place of the picture is another one. */
    refit() {
        if (!this.ready || !player.edited || this.empty) return;
        const before = JSON.stringify(this.cut.parts.map(({ source }) => source.fit));
        for (const { source } of this.cut.parts) source.fit = this.placeOf(source.key);
        if (before !== JSON.stringify(this.cut.parts.map(({ source }) => source.fit)) && !this.playing && !this.trimming) this.cut.show(this.position);
    },

    /** What the export settings make of the project. */
    setTarget(target) {
        this.target = target;
        this.refit();
    },

    /** What the player needs to know about a file. */
    sourceOf(mediaId) {
        const { id, found } = this.fileOf(mediaId);
        const [num, den = 1] = found.fps.split('/').map(Number);
        return {
            key: mediaId, num, den, frames: found.frames, url: `/api/edit/${id}/video?${found.direct ? 'original' : 'copy'}`,
            fit: this.placeOf(mediaId),
        };
    },

    setParts() { this.cut.setParts(VideoForgeProject.placedParts(this.project).map(part => ({ ...part, source: this.sourceOf(part.mediaId) }))); },

    openPlayer(position) {
        this.setParts();
        return Promise.resolve(this.cut.show(position)).then(() => this.onMove());
    },

    leavePlayer() {
        if (!player.edited) return;
        player.edited = null;
        this.cut.close();
        $('cutView').hidden = true;
    },

    /** The original could not be shown right, or the copy is gone. */
    playerFailed(source) {
        const file = source && this.fileOf(source.key);
        if (!file || !this.ready) return;
        if (++file.failures > 2) this.setState(file, 'error', { error: 'The player could not show this video.' });
        else this.prepare(file, true);
    },

    get playing() { return Boolean(this.cut?.playing); },

    toggle() {
        if (!this.ready || this.empty) return;
        if (this.playing) return this.cut.stop();
        if (this.finished || this.position === this.frames - 1) this.cut.position = 0;
        this.finished = false;
        this.cut.play();
    },

    pause() { if (this.playing) this.cut.stop(); },

    /** Move the playhead to a frame of the timeline. */
    seek(position) {
        if (!this.ready || this.empty) return;
        this.takeOver();
        this.finished = false;
        this.cut.show(position);
        this.onMove();
    },

    /** One frame, or to the start or the end. */
    step(frames) {
        this.pause();
        this.seek(this.position + frames);
    },

    /** The picture at the playhead: { file, seconds }. The middle of the frame. */
    shown() {
        const { source, frame } = this.cut.sourceAt();
        return { file: this.fileOf(source.key), seconds: (frame + 0.5) * source.den / source.num };
    },
    sourceTime() { return this.empty ? 0 : this.shown().seconds; },

    // ─── Edits ──────────────────────────────────────────────────────
    /** Take over a new project. position: where the playhead goes, or nothing to leave it. */
    change(history, position = this.position) {
        const partsOf = project => JSON.stringify([VideoForgeProject.keptParts(project), { ...project.output, ratio: null, picture: null }]);
        const parts = partsOf(this.project);
        this.history = history;
        if (!VideoForgeProject.find(this.project, this.selected)) this.selected = null;
        if (this.ready && player.edited) {
            const { playing } = this;
            const moved = position !== this.position;
            if (partsOf(this.project) !== parts) {
                if (playing) this.cut.stop();
                this.setParts();
                this.finished = false;
            }
            if (this.frames && (moved || !this.playing)) this.cut.show(position);
            if (playing && !this.playing && this.frames) this.cut.play();
            this.refit();
        }
        this.onChange();
    },

    /** Do an edit of project.js as one step. Says why if it is not possible. */
    apply(edit, position) {
        const { project, problem } = edit;
        if (problem) showToast(problem);
        if (project === this.project) return false;
        this.change(VideoForgeProject.commit(this.history, project), position);
        return true;
    },

    /** Editing needs the numbered frames. Says so if they are not there yet. */
    canEdit() {
        if (this.trimming || this.moving) return false; // a drag comes first
        if (this.ready) {
            this.takeOver();
            return true;
        }
        if (['waiting', 'running'].includes(this.state)) showToast('The video is still being checked. You can cut it in a moment.');
        else if (this.state === 'missing') showToast('A video is missing. Locate it first.');
        else if (this.state === 'sound') showToast('Sound files cannot be cut yet.');
        return false;
    },

    select(id) {
        if (this.selected === id) return;
        this.selected = id;
        this.onChange();
    },

    /** Put a file from Media in the timeline. index: its place, the end if there is none. */
    add(file, index) {
        if (file.state === 'sound') return showToast('Sound layers are coming in a later version. This file cannot be added yet.');
        if (file.state === 'missing') return showToast(`${file.name} is missing. Locate it first.`);
        if (['error', 'cancelled'].includes(file.state)) return showToast(file.error ? `${file.name} cannot be cut: ${file.error}` : `${file.name} was not checked. Click it and choose Check again.`);
        if (file.state !== 'ready') return showToast(`${file.name} is still being checked. You can add it in a moment.`);
        if (this.main && !['waiting', 'running'].includes(this.main.state)) return showToast(`${this.main.name} cannot be joined with other files. Remove it from Media first.`);
        if (!this.canEdit()) return;
        const id = `i${this.project.nextId}`;
        const { frames } = this;
        const { project, problem } = VideoForgeProject.insert(this.project, file.mediaId, index);
        const before = VideoForgeProject.frameAt(this.project, this.position);
        // The playhead stays on its picture
        const position = before && frames ? VideoForgeProject.placeOfItem(project, before.item.id).placeOf(before.frame) : 0;
        if (this.apply({ project, problem }, position)) {
            this.select(id);
            timeline.grown();
        }
    },

    /** The size or the rate of a join, the ratio or the picture. See pickOutput(). */
    pick(picked) { if (this.canEdit()) this.apply(VideoForgeProject.pickOutput(this.project, picked)); },

    split() {
        if (!this.canEdit()) return;
        const at = VideoForgeProject.frameAt(this.project, this.position);
        if (!at) return showToast('There is nothing to split.');
        const id = `i${this.project.nextId}`;
        if (this.apply(VideoForgeProject.split(this.project, at.item.id, at.frame))) this.select(id);
    },

    remove() {
        if (!this.canEdit()) return;
        if (!this.selected) return showToast(this.empty ? 'There is nothing to delete.' : 'Click a clip first, then delete it.');
        const { start, length } = VideoForgeProject.placeOfItem(this.project, this.selected);
        const at = this.position;
        this.apply(VideoForgeProject.remove(this.project, this.selected), at < start ? at : Math.max(start, at - length));
    },

    /** Put a clip at another place. The playhead stays on the picture that it shows. */
    move(id, index) {
        if (!this.canEdit()) return;
        const { project, problem } = VideoForgeProject.move(this.project, id, index);
        const shown = VideoForgeProject.frameAt(this.project, this.position);
        this.apply({ project, problem }, VideoForgeProject.placeOfItem(project, shown.item.id).placeOf(shown.frame));
    },

    /** One place to the left (-1) or right (1), for the keyboard. */
    moveSelected(step) {
        if (!this.canEdit()) return;
        if (!this.selected) return showToast('Click a clip first, then move it.');
        const index = this.clips.findIndex(({ id }) => id === this.selected);
        const place = index + step;
        if (place < 0 || place >= this.clips.length) return showToast(this.clips.length === 1 ? 'There is only one clip.' : `This is already the ${step < 0 ? 'first' : 'last'} clip.`);
        this.move(this.selected, place);
        timeline.moved(this.selected);
    },

    undo() { if (this.canStep() && this.canUndo) this.stepTo(VideoForgeProject.undo(this.history)); },
    redo() { if (this.canStep() && this.canRedo) this.stepTo(VideoForgeProject.redo(this.history)); },
    /** Also possible when the last clip of a missing video was just taken out. */
    canStep() { return (this.state === 'missing' && !this.trimming && !this.moving) || this.canEdit(); },
    stepTo(history) {
        this.change(history);
        if (this.ready) this.takeOver();
    },

    // ─── Trim: a whole drag is one step ─────────────────────────────
    startTrim(id, edge) {
        if (!this.canEdit()) return false;
        this.pause();
        this.trimming = { id, edge };
        return true;
    },

    /** Move the end to a frame of the source, and show the picture at the edge. */
    moveTrim(frame) {
        const { id, edge } = this.trimming;
        const { project } = VideoForgeProject.trim(this.project, id, edge, frame);
        this.history = VideoForgeProject.drag(this.history, project);
        const { item } = VideoForgeProject.find(project, id);
        this.cut.look(this.sourceOf(item.mediaId), edge === 'in' ? item.inFrame : item.outFrame - 1);
        this.onChange();
    },

    endTrim(keep = true) {
        if (!this.trimming) return;
        const { id, edge } = this.trimming;
        const { position } = this;
        this.trimming = null;
        this.history = keep ? VideoForgeProject.commit(this.history) : VideoForgeProject.cancelDrag(this.history);
        this.setParts();
        this.finished = false;
        const { start, length } = VideoForgeProject.placeOfItem(this.project, id);
        this.cut.show(!keep ? position : edge === 'in' ? start : start + Math.max(1, length) - 1);
        this.onChange();
    },
};
