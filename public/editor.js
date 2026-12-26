/**
 * editor.js - The edit of the open file: getting it ready, every change, undo and playback.
 * The timeline only shows what is here. The rules of the edits are in project.js.
 */
const editor = {
    id: null,
    name: '',
    // none, waiting, running, ready, cancelled, error, sound for a file without a picture, or missing
    state: 'none',
    progress: null,
    error: null,
    video: null,      // what the server found: { frames, fps, numbering, direct, damaged, hasSound, ... }
    history: null,
    initial: null,    // the project before the first edit
    saved: null,      // a project that was opened, until its video is counted
    selected: null,   // id of a clip
    trimming: null,   // { id, edge } while an end of a clip is moved
    moving: false,    // while a clip is dragged to another place
    cut: null,        // CutPlayer, made for the first file that needs it
    finished: false,  // played to the end, so the next play starts from the beginning
    failures: 0,      // of the player, for this file
    round: 0,         // a new number for each try to get a file ready
    stopping: null,   // promise while a cancelled try ends
    onNumbered: () => {}, // the frames are not the ones that were saved, see renumber()
    onChange: () => {}, // the clips, the selection or the state changed
    onMove: () => {},   // only the playhead moved

    // ─── What is there ──────────────────────────────────────────────
    get ready() { return this.state === 'ready'; },
    get project() { return this.history?.present ?? null; },
    get clips() { return this.project ? VideoForgeProject.mainLayer(this.project).items : []; },
    get frames() { return this.project ? VideoForgeProject.totalFrames(this.project) : 0; },
    /** Everything was deleted. Undo still works. */
    get empty() { return Boolean(this.project) && this.clips.length === 0; },
    get edited() { return Boolean(this.project) && !this.empty && !VideoForgeProject.isUnedited(this.project); },
    /** Clips after the end of the video, see renumber(). */
    get outside() { return this.project ? VideoForgeProject.outsideOf(this.project) : []; },
    get canUndo() { return Boolean(this.history?.past.length); },
    get canRedo() { return Boolean(this.history?.future.length); },
    get position() { return this.cut?.position ?? 0; },

    seconds(frames) { return VideoForgeProject.toMicroseconds(frames, this.video.fps) / 1e6; },
    toFrame(seconds) { return VideoForgeProject.toFrame(seconds * 1e6, this.video.fps); },

    /** How much of the file an export keeps, from 0 to 1. */
    get kept() { return this.project ? this.frames / this.video.frames : 1; },

    // ─── Get a file ready ───────────────────────────────────────────
    /** saved: a project with this video */
    open(id, name, info, saved = null) {
        this.close();
        Object.assign(this, { id, name, saved, stopping: null });
        if (info.video) this.prepare();
        else this.setState('sound');
    },

    /** Show a project whose video is not there. Nothing can be changed until it is found. */
    openMissing(name, project) {
        this.close();
        const { frames, fps, numbering, width, height, hasSound } = project.media[0];
        Object.assign(this, { name, video: { frames, fps, numbering, width, height, hasSound, damaged: [] }, history: VideoForgeProject.createHistory(project) });
        this.setState('missing');
    },

    close() {
        if (['waiting', 'running'].includes(this.state)) this.cancel().catch(() => {});
        this.leavePlayer();
        Object.assign(this, { id: null, name: '', video: null, history: null, initial: null, saved: null, selected: null, trimming: null, moving: false, finished: false, failures: 0 });
        this.setState('none');
    },

    setState(state, { progress = null, error = null } = {}) {
        Object.assign(this, { state, progress, error });
        this.onChange();
    },

    /** Count the frames, and make a small copy if the player needs one. Playing and exporting go on. */
    async prepare(forceCopy = false) {
        const { id } = this;
        const round = ++this.round;
        const given = () => this.id !== id || this.round !== round; // another file, or cancelled
        this.setState('waiting');
        try {
            await this.stopping?.catch(() => {}); // the last try has to be over first
            if (given()) return;
            let answer = await getJson(`/api/edit/${id}`, { forceCopy });
            while (!given() && ['waiting', 'running'].includes(answer.state)) {
                this.setState(answer.state, answer);
                await new Promise(resolve => setTimeout(resolve, 300));
                answer = await getJson(`/api/edit/${id}`);
            }
            if (given()) return;
            if (answer.state === 'ready') this.begin(answer);
            else this.setState(answer.state === 'cancelled' ? 'cancelled' : 'error', answer);
        } catch (err) {
            if (!given()) this.setState('error', { error: err.message });
        }
    },

    /** Shows it at once. The program behind it needs a moment to stop. */
    async cancel() {
        this.round++;
        const { id } = this;
        this.setState('cancelled');
        this.stopping = getJson(`/api/edit/${id}/cancel`, {});
        await this.stopping;
    },

    begin(found) {
        const same = this.video && ['frames', 'fps', 'numbering'].every(key => this.video[key] === found[key]);
        this.video = found;
        let change = null;
        if (!same) {
            const { frames, numbering, fps, width, height, hasSound } = found;
            const before = this.saved || (this.project !== this.initial && this.project); // never lose an edit
            this.initial = VideoForgeProject.create({ name: this.name, path: '', frames, numbering, fps, width, height, hasSound });
            const fitted = before ? VideoForgeProject.renumber(before, found) : { project: this.initial, change: null };
            this.history = VideoForgeProject.createHistory(fitted.project);
            this.saved = null;
            change = fitted.change;
        }
        this.setState('ready');
        if (player.edited) this.openPlayer(this.position);
        else if (player.playing()) video.addEventListener('pause', () => this.takeOver(), { once: true });
        else this.takeOver();
        this.onNumbered(change);
    },

    // ─── Playback ───────────────────────────────────────────────────
    /** Go on in the player that knows the frame numbers, at the same place. */
    takeOver() {
        if (!this.ready || player.edited) return;
        const position = Math.floor(player.time() * this.fps() + 0.01);
        const wasPlaying = player.playing();
        video.pause();
        this.cut ??= new CutPlayer($('cutView'), {
            onFrame: () => { this.finished = false; this.onMove(); },
            onPlaying: playing => player.showPlaying(playing),
            onEnd: () => { this.finished = true; this.onMove(); },
            onProblem: () => this.playerFailed(),
        });
        player.edited = this;
        this.openPlayer(position).then(() => {
            if (player.edited !== this) return;
            $('cutView').hidden = false;
            player.unload();
            if (wasPlaying) this.cut.play();
        });
    },

    fps() {
        const [num, den = 1] = this.video.fps.split('/').map(Number);
        return num / den;
    },

    openPlayer(position) {
        this.cut.open(`/api/edit/${this.id}/video?${this.video.direct ? 'original' : 'copy'}`, this.video.fps);
        this.cut.setParts(VideoForgeProject.keptParts(this.project), this.video.frames);
        return Promise.resolve(this.cut.show(position)).then(() => this.onMove());
    },

    leavePlayer() {
        if (!player.edited) return;
        player.edited = null;
        this.cut.close();
        $('cutView').hidden = true;
    },

    /** The original could not be shown right, or the copy is gone. */
    playerFailed() {
        if (!this.id || !this.ready) return;
        if (++this.failures > 2) this.setState('error', { error: 'The player could not show this video.' });
        else this.prepare(true);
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

    /** Where the shown picture is in the file, in seconds. The middle of the frame. */
    sourceTime() { return (this.cut.sourceFrame() + 0.5) / this.fps(); },

    // ─── Edits ──────────────────────────────────────────────────────
    /** Take over a new project. position: where the playhead goes, or nothing to leave it. */
    change(history, position = this.position) {
        const parts = JSON.stringify(VideoForgeProject.keptParts(this.project));
        this.history = history;
        if (!VideoForgeProject.find(this.project, this.selected)) this.selected = null;
        const kept = VideoForgeProject.keptParts(this.project);
        const { playing } = this;
        const moved = position !== this.position;
        if (JSON.stringify(kept) !== parts) {
            if (playing) this.cut.stop();
            this.cut.setParts(kept, this.video.frames);
            this.finished = false;
        }
        if (this.frames && (moved || !this.playing)) this.cut.show(position);
        if (playing && !this.playing && this.frames) this.cut.play();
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
        else if (this.state === 'missing') showToast('The video is missing. Locate it first.');
        else if (this.state === 'sound') showToast('Sound files cannot be cut yet.');
        return false;
    },

    select(id) {
        if (this.selected === id) return;
        this.selected = id;
        this.onChange();
    },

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
        const { item } = VideoForgeProject.find(this.project, this.selected);
        const start = this.startOf(item);
        const at = this.position;
        const length = item.outFrame - item.inFrame;
        this.apply(VideoForgeProject.remove(this.project, item.id), at < start ? at : Math.max(start, at - length));
    },

    /** Put a clip at another place. The playhead stays on the picture that it shows. */
    move(id, index) {
        if (!this.canEdit()) return;
        const { project, problem } = VideoForgeProject.move(this.project, id, index);
        const shown = VideoForgeProject.frameAt(this.project, this.position);
        const { item } = VideoForgeProject.find(project, shown.item.id);
        const before = VideoForgeProject.mainLayer(project).items;
        const start = before.slice(0, before.indexOf(item)).reduce((sum, { inFrame, outFrame }) => sum + outFrame - inFrame, 0);
        this.apply({ project, problem }, start + shown.frame - item.inFrame);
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

    undo() { if (this.canEdit() && this.canUndo) this.change(VideoForgeProject.undo(this.history)); },
    redo() { if (this.canEdit() && this.canRedo) this.change(VideoForgeProject.redo(this.history)); },

    /** First frame of a clip on the timeline. */
    startOf(item) {
        const { clips } = this;
        return clips.slice(0, clips.indexOf(item)).reduce((sum, { inFrame, outFrame }) => sum + outFrame - inFrame, 0);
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
        this.cut.look(edge === 'in' ? item.inFrame : item.outFrame - 1);
        this.onChange();
    },

    endTrim(keep = true) {
        if (!this.trimming) return;
        const { id, edge } = this.trimming;
        const { position } = this;
        this.trimming = null;
        this.history = keep ? VideoForgeProject.commit(this.history) : VideoForgeProject.cancelDrag(this.history);
        const { item } = VideoForgeProject.find(this.project, id);
        this.cut.setParts(VideoForgeProject.keptParts(this.project), this.video.frames);
        this.finished = false;
        const start = this.startOf(item);
        this.cut.show(!keep ? position : edge === 'in' ? start : start + item.outFrame - item.inFrame - 1);
        this.onChange();
    },
};
