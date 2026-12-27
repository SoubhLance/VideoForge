/**
 * editor.js - The open files and their edit: getting them ready, every change, undo and playback.
 * The timeline and Media only show what is here. The rules of the edits are in project.js.
 *
 * A file is { key, id: of the server, mediaId: in the project, name, size, ext, info: from the server,
 * state, progress, error, found: { frames, fps, damaged, ... }, wave }. Its state is waiting, running,
 * ready, cancelled, error, sound for a file without a picture, or missing. info.isImage: a photo or another picture.
 */
const editor = {
    files: [],        // in the order they were imported
    main: null,       // the file that is shown alone, until its frames are counted
    history: null,
    opening: false,   // a project was opened, and its videos are not counted yet
    selected: null,   // id of a clip
    pickedMain: false, // a clip of the main video was selected, so Properties stay open
    joinId: null,     // of the second clip of the chosen join. A selected clip hides it.
    stopAt: null,     // where Play this join ends
    trimming: null,   // { id, edge } while an end of a clip is moved
    moving: false,    // while a clip is dragged to another place
    changing: null,   // { byKeys, typing } while a layer clip is dragged, one of its settings follows the pointer, or a text is typed
    cropping: null,   // the cropper, while it is open. Nothing else can be edited then.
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
    /** Also the files that only layers use. The ones of the main video come first. */
    get allUsed() { return this.history ? VideoForgeProject.allUsed(this.history.present).map(({ id }) => this.fileOf(id)) : []; },
    /** The file that decides what the timeline can do. */
    get deciding() {
        if (this.main) return this.main;
        const { allUsed } = this;
        return ['missing', 'error', 'cancelled', 'running', 'waiting'].map(state => allUsed.find(file => file.state === state)).find(Boolean) || null;
    },
    get state() { return this.deciding?.state || (this.history ? 'ready' : 'none'); },
    get progress() { return this.deciding?.progress ?? null; },
    get error() { return this.deciding?.error ?? null; },
    /** The file that is alone, or the one of the first clip. An image only if there is no video. */
    get current() { return this.main || this.used.find(file => file && !this.isImage(file)) || this.used[0] || null; },
    isImage: ({ info, kind }) => (info ? Boolean(info.isImage) : kind === 'image'), // also of a file that is missing
    get ready() { return this.state === 'ready' && Boolean(this.project); },
    get clips() { return this.project ? VideoForgeProject.mainLayer(this.project).items : []; },
    get frames() { return this.project ? VideoForgeProject.totalFrames(this.project) : 0; },
    /** Everything was deleted. Undo still works. */
    get empty() { return Boolean(this.project) && this.clips.length === 0; },
    get edited() { return Boolean(this.project) && !this.empty && !VideoForgeProject.isUnedited(this.project); },
    /** There is something besides the main video, so the timeline shows its layers. */
    get layered() { return Boolean(this.project) && !VideoForgeProject.isPlain(this.project); },
    /** There is something that the Properties panel can change. */
    get hasProperties() { return this.layered || this.pickedMain || Boolean(this.project?.joins || this.chosenJoin || this.project?.layers.some(({ items }) => items.some(({ effects }) => effects))); },
    /** Properties of the selected clip have more than its name: it has effects, or there are layers. */
    get hasClipSettings() { return this.layered || Boolean(this.chosen?.item.effects); },
    /** { layer, index, item, media } of the selected clip, or null. */
    get chosen() { return this.project ? VideoForgeProject.find(this.project, this.selected) : null; },
    /** The join that the user works on, see borderOf() in project.js, or null. */
    get chosenJoin() { return this.project && !this.selected && this.joinId ? VideoForgeProject.borderOf(this.project, this.joinId) : null; },
    /** Is a file in the timeline, in any layer? */
    uses(file) { return this.main === file || (!this.main && this.allUsed.includes(file)); },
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
        this.toldPastEnd = 0;
        file.shown = true;
        this.selected = null;
        this.pickedMain = false;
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
        for (const file of [...this.allUsed, ...files.filter(other => !this.allUsed.includes(other))]) this.prepare(file);
    },

    /** Everything in the timeline is counted, or something is missing: show the clips. */
    endOpening() {
        if (this.opening && ['ready', 'missing'].includes(this.state)) this.opening = false;
    },

    close() {
        for (const file of this.files) if (['waiting', 'running'].includes(file.state)) this.cancel(file).catch(() => {});
        this.leavePlayer();
        Object.assign(this, { files: [], main: null, history: null, opening: false, selected: null, pickedMain: false, trimming: null, moving: false, changing: null, finished: false, changes: [] });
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
            if (file.state === 'sound') {
                this.adopt();
                const wasOpening = this.opening;
                this.endOpening();
                if (this.ready && this.allUsed.includes(file)) this.openAgain(); // it was missing until now
                else if (wasOpening && !this.opening) this.onChange();
            }
            this.addWaiting(file);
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

    mediaFrom(file) {
        const { name, state, info, found } = file;
        if (state === 'sound') return { kind: 'sound', name, path: '', duration: Math.round((Number(info.duration) || 0) * 1e6), hasSound: true };
        const { frames, numbering, fps, width, height, hasSound, displayWidth, displayHeight, sampleRate, channels, layout, hdr } = found;
        return { kind: this.isImage(file) ? 'image' : 'video', name, path: '', frames, numbering, fps, width, height, hasSound, displayWidth, displayHeight, sampleRate, channels, layout, hdr };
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
            if (again || this.allUsed.includes(file)) this.openPlayer(this.position);
        } else if (player.playing()) video.addEventListener('pause', () => this.takeOver(), { once: true });
        else this.takeOver();
        if (this.changes.length) this.onNumbered(this.changes.splice(0));
        for (const other of this.files) this.addWaiting(other);
    },

    /** Another file is there now. */
    openAgain() {
        if (player.edited) this.openPlayer(this.position);
        else this.takeOver();
        this.onChange();
    },

    /** The user chose this file for a new layer, and now it is ready. */
    addWaiting(file) {
        if (!file.forLayer || !this.ready || !['ready', 'sound'].includes(file.state)) return;
        file.forLayer = false;
        this.addLayer(file);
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
        if (change && this.allUsed.includes(file)) this.changes.push(change);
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
        const problem = VideoForgeProject.whyKeepMedia(this.history.present, file.mediaId);
        if (problem) return showToast(problem);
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
            onFrame: () => {
                this.finished = false;
                if (this.stopAt !== null && this.playing && this.position >= this.stopAt) queueMicrotask(() => this.pause());
                this.onMove();
            },
            onPlaying: (playing) => {
                player.showPlaying(playing);
                if (!playing) this.stopAt = null;
                if (this.cut.layers?.level) this.onChange(); // a note is only shown while it plays
            },
            onEnd: () => { this.finished = true; this.onMove(); },
            onProblem: source => this.playerFailed(source),
            onSlow: () => this.onChange(),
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
        return JSON.stringify(VideoForgeProject.shapes(project).map(shape => VideoForgeProject.place(frame, shape, project.output.picture)));
    },

    /** Where the picture of a clip is in the result, or null if it is all of it. */
    placeOf(mediaId, item) {
        const { project } = this;
        const { ratio, picture } = project.output;
        const isWhole = !this.joined && !this.isImage(this.fileOf(mediaId)) && !VideoForgeProject.isCropped(project) && picture === 'fit' && ratio === 'original' && (this.target?.resolution ?? 'source') === 'source';
        return isWhole ? null : VideoForgeProject.place(this.frame(), VideoForgeProject.seen(project.media.find(media => media.id === mediaId), item), picture);
    },

    /** Ratio, picture or resolution changed. The playback goes on, only the place of the picture is another one. */
    refit() {
        if (!this.ready || !player.edited || this.empty) return;
        const before = JSON.stringify(this.cut.parts.map(({ source }) => source.fit));
        for (const { source } of this.cut.parts) source.fit = this.placeOf(source.key, source.item);
        if (before !== JSON.stringify(this.cut.parts.map(({ source }) => source.fit)) && !this.playing && !this.trimming) this.cut.show(this.position);
    },

    /** What the export settings make of the project. */
    setTarget(target) {
        this.target = target;
        this.refit();
    },

    /** What the player needs to know about a file, and what a clip shows of it. */
    sourceOf(mediaId, clip = {}, fit = this.placeOf(mediaId, clip)) {
        const { id, found } = this.fileOf(mediaId);
        const { fx = null, ...item } = clip.effects ? VideoForgeProject.lookOf(this.project, clip) : VideoForgeProject.viewOf(clip);
        const [num, den = 1] = found.fps.split('/').map(Number);
        return {
            key: mediaId, num, den, frames: found.frames, url: `/api/edit/${id}/video?${found.direct ? 'original' : 'copy'}`,
            fit, item, view: this.viewOf(mediaId, item), fx, isStill: this.isImage(this.fileOf(mediaId)), steady: this.steadyOf(mediaId, fx),
        };
    },

    /** The study that Steady needs, or null. */
    steadyOf(mediaId, fx) {
        const wanted = fx?.steady;
        return (wanted && VideoForgeProject.studiesOf(this.project, mediaId).find(study => study.kind === 'steady' && study.in === wanted.in && study.out === wanted.out)) || null;
    },

    /** Only effects of the main video changed, maybe while it plays: the next picture has them. Returns false if the parts are others now. */
    showEffects() {
        const parts = VideoForgeProject.placedParts(this.project);
        const plain = (list) => JSON.stringify(list.map(({ mediaId, in: from, out, start, length, crop, turn, join }) => [mediaId, from, out, start, length, crop, turn, join]));
        if (plain(parts) !== plain(this.cut.parts)) return false;
        parts.forEach(({ mediaId, fx = null }, i) => Object.assign(this.cut.parts[i].source, { fx, steady: this.steadyOf(mediaId, fx) }));
        return true;
    },

    // ─── Effects ────────────────────────────────────────────────────
    /** The clip that the Effects panel works on: { layer, item, media }. The selected one, else the one at the playhead. Null if that is no video. */
    get effectClip() {
        if (!this.ready || this.empty) return null;
        const { chosen } = this;
        if (chosen) return chosen.layer.type === 'video' ? chosen : null;
        const at = VideoForgeProject.frameAt(this.project, this.position);
        return at && VideoForgeProject.find(this.project, at.item.id);
    },

    /** Show an effect without keeping it, or null to stop. It is no edit, and it starts no study. Returns false if it cannot be shown. */
    tryEffect(kind) {
        if (!this.cut || !player.edited || !this.ready || this.changing || this.trimming || this.cropping || (this.playing && EffectPainter.slow)) kind = null;
        const clip = kind && this.effectClip;
        const { project } = clip ? VideoForgeProject.addEffect(this.project, clip.item.id, kind) : {};
        const fx = project && VideoForgeProject.lookOf(project, VideoForgeProject.find(project, clip.item.id).item).fx;
        const isSeen = Boolean(fx) && project !== this.project && !VideoForgeProject.missingStudies(project).some(study => study.kind === kind);
        const textOf = one => JSON.stringify(one && { ...one, steady: null });
        const before = textOf(this.cut?.trial ?? null);
        const steady = isSeen ? this.steadyOf(clip.item.mediaId, fx) : null;
        let trial = null;
        if (isSeen && clip.layer.main) {
            const { start, length } = VideoForgeProject.placeOfItem(this.project, clip.item.id);
            trial = { start, end: start + length, fx, steady };
        } else if (isSeen) trial = { id: clip.item.id, fx, steady };
        if (this.cut && before !== textOf(trial)) {
            this.cut.trial = this.cut.layers.trial = trial;
            if (!this.playing && this.ready && this.frames && player.edited) this.cut.show(this.position);
        }
        return isSeen;
    },

    /** Add or remove an effect of a clip. The clip is selected, so its settings are seen. */
    keepEffect(kind, isOn = true, id = this.effectClip?.item.id) {
        if (!this.canEdit()) return;
        if (!id) return showToast(this.empty ? 'Add a video to the timeline first.' : 'Effects work on video clips. Click one in the timeline first.');
        this.tryEffect(null);
        const { KINDS } = VideoForgeEffects;
        const { item } = VideoForgeProject.find(this.project, id);
        const old = isOn && KINDS[kind].look && (item.effects || []).find(effect => KINDS[effect.kind].look);
        if (!this.apply((isOn ? VideoForgeProject.addEffect : VideoForgeProject.removeEffect)(this.project, id, kind))) return;
        if (isOn) this.select(id);
        if (old) showToast(`${KINDS[kind].name} took the place of ${KINDS[old.kind].name}`);
        if (isOn) panels.bring('properties');
    },

    setEffect(kind, changes, again = false) {
        if (!this.canEdit() || !this.chosen) return;
        const { item } = this.chosen;
        const { project, problem } = VideoForgeProject.setEffect(this.project, item.id, kind, changes, again);
        if (!again || problem || project !== this.project) return this.apply({ project, problem });
        // The same part once more: forget what was found
        const { in: from, out } = item.effects.find(effect => effect.kind === kind);
        const forget = one => ({ ...one, studies: (one.studies || []).filter(study => !(study.mediaId === item.mediaId && study.kind === kind && study.in === from && study.out === out)) });
        this.change(VideoForgeProject.everywhere(this.history, forget));
    },

    effectsForAll() {
        if (!this.canEdit() || !this.chosen) return;
        const { count, left, ...edit } = VideoForgeProject.copyEffects(this.project, this.chosen.item.id);
        const more = left ? ` ${left === 1 ? 'One clip is' : `${left} clips are`} locked or HDR and stayed as before.` : '';
        if (this.apply(edit)) showToast(`${count === 1 ? 'One more clip has' : `${count} more clips have`} these effects now.${more}`);
        else if (!edit.problem) showToast(`All clips have these effects already.${more}`);
    },

    /** A study is done. It belongs to the file, so it is no step, and undo does not lose it. */
    learn(mediaId, study) {
        const add = project => VideoForgeProject.addStudy(project, mediaId, study);
        const history = VideoForgeProject.everywhere(this.history, add);
        if (this.changing || this.trimming || this.moving) { // the end of the drag shows it
            this.history = history;
            if (this.changing) this.changing.start = add(this.changing.start);
            this.onChange();
        } else this.change(history);
    },

    /** What is seen of a file, as the player needs it: see cut-player.js. */
    viewOf(mediaId, item) {
        if (!VideoForgeProject.isCut(item)) return null;
        const { width, height } = this.project.media.find(({ id }) => id === mediaId);
        const crop = item.crop || { x: 0, y: 0, width, height };
        return { part: { x: crop.x / width, y: crop.y / height, width: crop.width / width, height: crop.height / height }, turn: item.turn || 0 };
    },

    setParts() {
        this.cut.setParts(VideoForgeProject.placedParts(this.project).map(part => ({ ...part, source: this.sourceOf(part.mediaId, part) })));
        this.setLayers();
    },

    /** The other layers, for the player. Without any, it plays the main video like before. */
    setLayers() {
        const { project } = this;
        const [num, den = 1] = project.output.fps.split('/').map(Number);
        const main = VideoForgeProject.mainLayer(project);
        const isThere = mediaId => this.fileOf(mediaId)?.state === 'ready';
        const depthOf = (layer) => { const order = project.layers.indexOf(layer); return { order, behind: order > project.layers.indexOf(main) }; };
        const clips = VideoForgeProject.shownLayers(project).filter(({ item }) => isThere(item.mediaId)).map(({ layer, item, media, start, length, frameOf, placeOf }) => {
            const source = this.sourceOf(item.mediaId, item, null);
            return { id: item.id, url: source.url, source, start, length, frameOf, placeOf, media, item, ...depthOf(layer) };
        });
        const texts = [...VideoForgeProject.shownDrawn(project), ...VideoForgeProject.shownBlurs(project)].map(({ layer, item, start, length }) => ({ start, length, item, ...depthOf(layer) }));
        this.loadFonts(texts.map(({ item }) => item));
        const sounds = VideoForgeProject.heardSounds(project);
        const isMixed = this.hearsLayers && sounds.every(({ mediaId }) => this.fileOf(mediaId)?.copied === 'ready');
        const hearing = isMixed ? 'mixed' : main.muted ? 'none' : 'own';
        const switches = this.playing && this.cut.hearing !== hearing; // another sound needs a new start
        if (switches) this.cut.stop();
        this.cut.setLayers({
            clips, texts, fps: { num, den }, hidden: main.hidden, hearing,
            sounds: isMixed ? sounds.map((sound) => {
                const [up, down = 1] = project.media.find(({ id }) => id === sound.mediaId).fps.split('/').map(Number);
                return { ...sound, num: up, den: down, url: `/api/edit/${this.fileOf(sound.mediaId).id}/sound` };
            }) : [],
        });
        if (switches) this.cut.play();
        this.copySounds();
    },

    /** Texts are seen when their fonts are there. A font that is missing is said once, and the export says it too. */
    loadFonts(items) {
        VideoForgeText.keep(items);
        for (const item of items) {
            if (VideoForgeText.isLoaded(item)) continue;
            VideoForgeText.load(item).then(() => {
                if (!this.ready || !player.edited) return;
                if (!this.playing && !this.trimming && this.frames) this.cut.show(this.position);
                properties.render();
            }, (err) => {
                if (!this.toldFonts.has(err.message)) showError(err.message);
                this.toldFonts.add(err.message);
            });
        }
    },
    toldFonts: new Set(),

    /** Is anything heard besides the main video, or do its clips fade across? Then the player adds up copies of all sounds. */
    get hearsLayers() { return Boolean(this.project) && (VideoForgeProject.hasJoins(this.project) || VideoForgeProject.heardSounds(this.project).some(({ main }) => !main)); },
    /** The player still waits for a copy. Until then only the main video is heard. */
    get copyingSounds() { return this.hearsLayers && VideoForgeProject.heardSounds(this.project).some(({ mediaId }) => ['waiting', 'running'].includes(this.fileOf(mediaId)?.copied)); },

    /** Ask the server for the sound of every file that is heard. The export of a sound file needs it too, also if it is muted. */
    copySounds() {
        const heard = this.hearsLayers ? VideoForgeProject.heardSounds(this.project).map(({ mediaId }) => mediaId) : [];
        const ids = new Set([...heard, ...VideoForgeProject.allUsed(this.project).filter(({ kind }) => kind === 'sound').map(({ id }) => id)]);
        for (const file of this.files) if (ids.has(file.mediaId) && file.id && !file.copied) this.copySound(file);
    },

    async copySound(file) {
        const { id } = file;
        const given = () => !this.files.includes(file) || file.id !== id;
        file.copied = 'waiting';
        try {
            let answer = await getJson(`/api/edit/${id}/sound`, {});
            while (!given() && ['waiting', 'running'].includes(answer.state)) {
                await new Promise(resolve => setTimeout(resolve, 200));
                answer = await getJson(`/api/edit/${id}/sound`, {});
            }
            if (given()) return null;
            if (answer.state !== 'ready') throw new Error(answer.error || 'No sound could be read.');
            file.copied = 'ready';
            if (file.state === 'sound' && file.mediaId) this.renumber(file, answer); // its length was only an estimate
            this.soundReady();
            if (this.changes.length) this.onNumbered(this.changes.splice(0));
            return answer;
        } catch (err) {
            if (!given()) {
                file.copied = 'error';
                showToast(`The sound of ${file.name} cannot be played here: ${err.message}`);
                this.onChange();
            }
            return null;
        }
    },

    /** A copy is there. When it was the last one, the player can use them. */
    soundReady() {
        if (this.ready && player.edited && this.hearsLayers && !this.copyingSounds && !this.trimming && !this.moving) {
            const { playing } = this;
            if (playing) this.cut.stop();
            this.setLayers();
            if (playing) this.cut.play();
        }
        this.onChange();
    },

    openPlayer(position) {
        this.setParts();
        return Promise.resolve(this.cut.show(position)).then(() => this.onMove());
    },

    leavePlayer() {
        this.cropping?.close();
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
        if (this.cropping) return void this.canEdit(); // says why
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

    /** The picture at the playhead: { file, item: its crop and turn, seconds: the middle of the frame }. With effects also { effects, studies, frame }. */
    shown() {
        const { source, frame } = this.cut.sourceAt();
        const { effects } = VideoForgeProject.frameAt(this.project, this.position)?.item || {};
        return {
            file: this.fileOf(source.key), item: source.item, seconds: (frame + 0.5) * source.den / source.num,
            ...(effects && { effects, studies: VideoForgeProject.studiesOf(this.project, source.key).map(({ mediaId, ...study }) => study), frame }),
        };
    },
    sourceTime() { return this.empty ? 0 : this.shown().seconds; },

    // ─── Edits ──────────────────────────────────────────────────────
    /** Take over a new project. position: where the playhead goes, or nothing to leave it. */
    change(history, position = this.position) {
        const partsOf = project => JSON.stringify([VideoForgeProject.keptParts(project), { ...project.output, ratio: null, picture: null }]);
        const parts = partsOf(this.project);
        const layers = this.layersText();
        const before = this.project;
        if (this.cut) this.cut.trial = this.cut.layers.trial = null;
        this.history = history;
        if (!VideoForgeProject.find(this.project, this.selected)) this.selected = null;
        if (this.ready && player.edited) {
            const { playing } = this;
            const moved = position !== this.position;
            if (partsOf(this.project) !== parts && !this.showEffects()) {
                if (playing) this.cut.stop();
                this.setParts();
                this.finished = false;
            } else if (this.layersText() !== layers) { // what is seen and heard changes at once
                if (playing && this.layersText(true) !== this.layersText(true, before)) this.cut.stop();
                this.setLayers();
            }
            if (this.frames && (moved || !this.playing)) this.cut.show(position);
            if (this.cut.layers) this.cut.layers.level = 0; // maybe it is easier now
            if (playing && !this.playing && this.frames) this.cut.play();
            this.refit();
        }
        this.onChange();
    },

    /** The layers as text to compare. onlyPlaces: not how they look, which the player can change while it plays. */
    layersText(onlyPlaces = false, project = this.project) {
        const places = ({ id, mediaId, inFrame, outFrame, start, crop, turn }) => ({ id, mediaId, inFrame, outFrame, start, crop, turn });
        return JSON.stringify([(project.studies || []).length, ...project.layers.map(({ id, main, hidden, muted, items }) => [id, hidden, muted, main ? [] : onlyPlaces ? items.map(places) : items])]);
    },

    /** Do an edit of project.js as one step. Says why if it is not possible. */
    apply(edit, position, joinId = null) {
        const { project: before } = this;
        const { project, problem, check } = edit;
        if (problem) showToast(problem);
        if (project === this.project) return false;
        this.change(VideoForgeProject.commit(this.history, project), position);
        this.tell(before, check, joinId, edit.note);
        return true;
    },

    /** Say all that an edit did besides what was asked. joinId: of the join that the user changed. */
    tell(before, check = false, joinId = null, note = '') {
        const texts = [note, ...(check ? ['A blur box lies on several clips that moved differently. Please check that it still hides everything it should.'] : []), ...this.joinTexts(before, joinId), this.pastEnd()].filter(Boolean);
        if (texts.length) showToast(texts.join(' '), false, check || texts.length > 1 ? 9000 : 6000);
    },

    joinTexts(before, joinId) {
        const texts = [];
        const changes = VideoForgeProject.joinChanges(before, this.project, joinId);
        const [{ what, names, used, kind } = {}] = changes;
        const name = { dissolve: 'dissolve', black: 'fade to black', slide: 'slide' }[kind];
        if (changes.length > 1) texts.push(`${changes.length} joins got shorter or are plain cuts now, because their clips have less room or do not meet any more.`);
        else if (what === 'shorter') texts.push(`The ${name} between ${names.join(' and ')} takes ${this.seconds(used.length).toFixed(1)} s now, because a clip has less room.`);
        else if (what === 'full') texts.push(`There is no room for the ${name} between ${names.join(' and ')} any more. It is a plain cut now.`);
        else if (what === 'apart') texts.push(`${names.join(' and ')} do not meet any more, so their ${name} is gone.`);
        // Blur boxes keep their time. Only the user knows what they have to hide.
        const lengthOf = project => VideoForgeProject.layout(project).joins.reduce((sum, { overlap }) => sum + overlap, 0);
        const first = Math.min(...[before, this.project].flatMap(project => VideoForgeProject.layout(project).joins.map(({ start }) => start)));
        if (lengthOf(before) !== lengthOf(this.project) && VideoForgeProject.shownBlurs(this.project).some(({ start, length }) => start + length > first)) {
            texts.push('Clips moved in time, but blur boxes stay where they are. Please check that they still hide everything they should.');
        }
        return texts;
    },

    /** Editing needs the numbered frames. Says so if they are not there yet. */
    canEdit() {
        if (this.changing?.byKeys || this.changing?.typing) this.endChange();
        if (this.trimming || this.moving || this.changing) return false; // a drag comes first
        if (this.cropping) {
            showToast('Press Done first, or Escape to leave the crop.');
            return false;
        }
        if (this.ready) {
            this.takeOver();
            return true;
        }
        if (['waiting', 'running'].includes(this.state)) showToast('The video is still being checked. You can cut it in a moment.');
        else if (this.state === 'missing') showToast('A file is missing. Locate it first.');
        else if (this.state === 'sound') showToast('This works with a video in the timeline. Import one first.');
        else if (['error', 'cancelled'].includes(this.state)) showToast('This video was not checked, so it cannot be cut.');
        return false;
    },

    select(id) {
        if (this.cropping) return;
        const isNew = this.selected !== id || this.joinId;
        if (isNew) {
            this.endTyping();
            this.selected = id;
            this.joinId = null;
        }
        const isMain = Boolean(this.chosen?.layer.main);
        if (isMain) this.pickedMain = true;
        if (isNew) this.onChange();
        if (isMain && (this.hasClipSettings || !panels.isSimple)) panels.bring('properties');
    },

    // ─── Between clips ──────────────────────────────────────────────
    /** The middle of a join, or where the two clips meet. id: of the second clip. */
    middleOf(id, project = this.project) { return VideoForgeProject.placeOfItem(project, id).from; },

    /** Choose the place where two clips meet. id: of the second one. */
    selectJoin(id) {
        if (!this.canEdit() || !VideoForgeProject.borderOf(this.project, id)) return;
        this.pause();
        this.selected = null;
        this.joinId = id;
        this.seek(this.middleOf(id));
        if (effectsPanel.group !== 'joins') effectsPanel.show('joins');
        this.onChange();
        panels.bring('properties');
    },

    /** changes: { kind: null for a plain cut, length: in thousandths of a second } */
    setJoin(id, changes) {
        if (!this.canEdit()) return;
        this.pause();
        const edit = VideoForgeProject.setJoin(this.project, id, changes);
        const isKept = this.apply(edit, edit.project === this.project ? undefined : this.middleOf(id, edit.project), id);
        if (isKept || !edit.problem) this.selectJoin(id);
    },

    /** The slider: the length follows it, and all of it is one step. Returns false if it cannot be changed. */
    tryJoinLength(length, byKeys) {
        const { to } = this.chosenJoin || {};
        if (!to) return false;
        if (this.playing) this.pause();
        if (this.changing?.joinId !== to.id && !this.startChange(to.id, byKeys)) return false;
        this.changing.joinId = to.id;
        this.tryChange(project => VideoForgeProject.setJoin(project, to.id, { length }), { joinId: to.id });
        return true;
    },

    joinForAll() {
        if (!this.canEdit() || !this.chosenJoin) return;
        const { to, join } = this.chosenJoin;
        const { count, left, ...edit } = VideoForgeProject.copyJoin(this.project, to.id);
        const more = left ? ` ${left === 1 ? 'One join has' : `${left} joins have`} no room for it and stayed as before.` : '';
        if (edit.project !== this.project) this.apply(edit, this.middleOf(to.id, edit.project), to.id);
        showToast(`${count || !left ? join ? 'Used on every join' : 'Every join is a plain cut now' : 'Nothing changed'}${more && `.${more}`}`, false, more ? 6000 : 3000);
    },

    /** Play the chosen join, from a second in front of it to a second after it. */
    playJoin() {
        const border = this.chosenJoin;
        if (!border || !this.canEdit()) return;
        this.pause();
        const middle = this.middleOf(border.to.id);
        const { start, length } = border.used || { start: middle, length: 0 };
        const around = Math.round(this.fps());
        this.cut.position = Math.max(0, start - around);
        this.finished = false;
        this.cut.play();
        this.stopAt = Math.min(this.frames - 1, start + length + around);
    },

    /** Put a file from Media in the timeline. index: its place, the end if there is none. */
    add(file, index) {
        if (file.state === 'sound') return this.addLayer(file);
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
        const { chosen } = this;
        const inLayer = chosen && !chosen.layer.main;
        const at = inLayer ? this.frameOfLayer(chosen.item) : VideoForgeProject.frameAt(this.project, this.position);
        if (!at) return showToast(inLayer ? 'Move the playhead onto the selected clip first, then split it.' : 'There is nothing to split.');
        const id = `i${this.project.nextId}`;
        if (this.apply(VideoForgeProject.split(this.project, at.item.id, at.frame))) this.select(id);
    },

    remove() {
        if (!this.canEdit()) return;
        if (this.chosenJoin?.join) return this.setJoin(this.joinId, { kind: null });
        if (!this.selected) return showToast(this.empty ? 'There is nothing to delete.' : 'Click a clip first, then delete it.');
        const at = this.position;
        if (!this.chosen.layer.main) return this.apply(VideoForgeProject.remove(this.project, this.selected), at);
        const { from, to } = VideoForgeProject.placeOfItem(this.project, this.selected);
        this.apply(VideoForgeProject.remove(this.project, this.selected), at < from ? at : Math.max(from, at - (to - from)));
    },

    /** Put a clip at another place. The playhead stays on the picture that it shows. */
    move(id, index) {
        if (!this.canEdit()) return;
        const { project, problem } = VideoForgeProject.move(this.project, id, index);
        const shown = VideoForgeProject.frameAt(this.project, this.position);
        this.apply({ project, problem }, VideoForgeProject.placeOfItem(project, shown.item.id).placeOf(shown.frame));
    },

    // ─── Layers ─────────────────────────────────────────────────────
    /** What a clip of another layer shows at the playhead: { item, frame }, or null. */
    frameOfLayer(item) {
        const placed = VideoForgeProject.placedLayers(this.project).find(one => one.item === item);
        const inside = placed && this.position >= placed.start && this.position < placed.start + placed.length;
        return inside ? { item, frame: placed.frameOf(this.position) } : null;
    },

    /** Put a file in a new layer, or in the layer layerId. place: a frame of the timeline, else the playhead. */
    async addLayer(file, place = null, layerId = null) {
        if (file.state === 'missing') return showToast(`${file.name} is missing. Locate it first.`);
        if (['error', 'cancelled'].includes(file.state)) return showToast(`${file.name} was not checked, so it cannot be a layer.`);
        if (!['ready', 'sound'].includes(file.state)) return showToast(`${file.name} is still being checked. You can add it in a moment.`);
        if (!this.canEdit()) return;
        if (file.state === 'sound' && file.copied !== 'ready') { // its exact length is needed
            if (['waiting', 'running'].includes(file.copied)) return showToast(`${file.name} is still being read.`);
            const { session } = this;
            showToast(`Reading ${file.name}`);
            if (!await this.copySound(file) || session !== this.session || !this.canEdit()) return;
        }
        const atEnd = this.finished || this.position >= this.frames - 1;
        const id = `i${this.project.nextId}`;
        if (!this.apply(VideoForgeProject.addLayer(this.project, file.mediaId, place ?? (atEnd ? 0 : this.position), layerId))) return;
        this.select(id);
        timeline.grown();
        timeline.reveal(id);
        panels.bring('properties');
    },

    /** Take a clip to another layer, see toLayer() in project.js. */
    toLayer(id, to) {
        if (!this.canEdit()) return;
        const edit = VideoForgeProject.toLayer(this.project, id, to);
        const isMain = VideoForgeProject.mainLayer(edit.project).items.some(item => item.id === id);
        if (!this.apply(edit, isMain && edit.project !== this.project ? this.middleOf(id, edit.project) : undefined)) return;
        this.select(id);
        timeline.reveal(id);
        const { layer } = this.chosen;
        timeline.said(`${layer.main ? 'Main video' : layer.name}, layer ${this.project.layers.indexOf(layer) + 1} of ${this.project.layers.length}`);
    },

    /** The selected clip one layer up (-1) or down (1). In front of all others, it gets a new one. */
    selectedToLayer(step) {
        if (!this.canEdit()) return;
        if (!this.chosen) return showToast('Click a clip first, then move it to another layer.');
        const { id } = this.chosen.item;
        const { problem, ...to } = VideoForgeProject.nextLayer(this.project, id, step);
        if (problem) return showToast(problem);
        this.toLayer(id, to);
    },

    /** Hide, mute or lock. That is one step too. */
    setLayer(layerId, changes) { if (this.canEdit()) this.apply(VideoForgeProject.setLayer(this.project, layerId, changes)); },

    /** Bring a layer to another place, 0 is in front of everything. */
    moveLayer(layerId, index) { return this.canEdit() && this.apply(VideoForgeProject.moveLayer(this.project, layerId, index)); },

    /** The layer of the selected clip one step to the front (-1) or to the back (1). */
    moveSelectedLayer(step) {
        const { chosen } = this;
        if (!this.layered || !this.canEdit()) return;
        if (!chosen) return showToast('Click a clip first, then move its layer.');
        const place = this.project.layers.indexOf(chosen.layer) + step;
        if (place < 0 || place >= this.project.layers.length) return showToast(`This layer is already at the ${step < 0 ? 'front' : 'back'}.`);
        if (this.moveLayer(chosen.layer.id, place)) timeline.said(`${chosen.layer.name}, layer ${place + 1} of ${this.project.layers.length}`);
    },

    /** Said once when an edit makes something lie after the end of the main video. */
    pastEnd() {
        const { frames } = this;
        const count = frames ? VideoForgeProject.pastEnd(this.project).length : 0;
        const isNew = count > (this.toldPastEnd ?? 0);
        this.toldPastEnd = count;
        return isNew ? `${count === 1 ? 'A layer goes' : `${count} layer clips go`} on after the end of the main video. That part is not exported.` : '';
    },

    // ─── Texts ──────────────────────────────────────────────────────
    /**
     * Begin with something new at the playhead: tryChange() adds it, and endChange() ends the step. It is selected at once.
     * Returns its place in frames, or null if nothing can be added. isQuiet: the panels wait until the end, because a new row in
     * the timeline would move the picture under the pointer.
     */
    startNew(more = {}) {
        if (!this.canEdit()) return null;
        if (this.empty) {
            showToast('Add a video to the timeline first.');
            return null;
        }
        this.pause();
        const isAtEnd = this.finished || this.position >= this.frames - 1; // it would be seen in one frame only
        const place = isAtEnd ? Math.max(0, this.frames - Math.round(5 * this.fps())) : this.position;
        const { project } = this;
        this.changing = { id: `i${project.nextId}`, start: project, before: this.selected, ...more };
        this.selected = this.changing.id;
        return place;
    },

    /** A new text, which the user can type over at once. Adding and typing are one step. */
    addText() {
        const beside = this.selected;
        const place = this.startNew({ typing: true });
        if (place === null) return;
        this.tryChange(project => VideoForgeProject.addText(project, 'Your text', place, beside));
        timeline.grown();
        timeline.reveal(this.selected);
        panels.bring('properties');
        textPanel.type();
    },

    /** The words of the selected text, after every key. */
    type(text) {
        if (!this.changing?.typing) {
            if (!this.startChange()) return this.onChange();
            this.changing.typing = true;
        }
        const { id } = this.changing;
        this.tryChange(project => VideoForgeProject.setStyle(project, id, { text }), { isStep: true });
    },

    endTyping() { if (this.changing?.typing) this.endChange(); },

    // A clip or a setting that follows the pointer or a key: all of it is one step
    /** Why the selected clip cannot be changed is said here. byKeys: another edit may end it. */
    startChange(id = this.selected, byKeys = false) {
        if (this.changing?.byKeys && byKeys && this.changing.id === id) return true;
        if (!this.canEdit()) return false;
        const found = VideoForgeProject.find(this.project, id);
        if (!found) return false;
        if (found.layer.locked) {
            showToast(`The layer ${found.layer.name} is locked.`);
            return false;
        }
        this.changing = { id, byKeys, start: this.project };
        return true;
    },

    /** edit: gets the project from the start of the drag. isPlace: the clip moves in time, so its picture comes at the end. */
    tryChange(edit, { isPlace = false, isStep = false, joinId = null } = {}) {
        const { project, problem, check } = edit(isStep ? this.project : this.changing.start);
        if (problem) showToast(problem);
        this.changing.check = Boolean(check) || (isStep && this.changing.check);
        if (project === this.project) return;
        this.history = VideoForgeProject.drag(this.history, project);
        if (!isPlace && player.edited) {
            if (this.showEffects() || !joinId) this.setLayers();
            else this.setParts();
            if (!this.playing && this.frames) this.cut.show(joinId ? this.middleOf(joinId) : this.position);
        }
        if (this.changing.isQuiet) properties.renderBox();
        else this.onChange();
    },

    endChange(keep = true) {
        if (!this.changing) return;
        const { start, typing, id, check, joinId, before: selected } = this.changing;
        const typed = typing && keep && VideoForgeProject.find(this.project, id);
        if (typed && !typed.item.text.trim()) { // nobody wants a text without words, and it is not worth a step of its own
            if (VideoForgeProject.find(start, id)) this.tryChange(project => VideoForgeProject.remove(project, id), { isStep: true });
            else keep = false;
        }
        this.changing = null;
        const before = this.history.dragStart ? start : this.project;
        const history = keep ? VideoForgeProject.commit(this.history) : VideoForgeProject.cancelDrag(this.history);
        this.history = { ...history, present: before }; // so change() sees all of the difference
        if (selected && !VideoForgeProject.find(history.present, id)) this.selected = selected; // nothing new was kept
        this.change(history, joinId ? this.middleOf(joinId, history.present) : undefined);
        if (keep) this.tell(start, check, joinId);
    },

    /** Move the selected clip of a layer by frames of the timeline. Holding the key is one step. */
    nudge(frames) {
        const { id } = this.chosen.item;
        if (!this.startChange(id, true)) return;
        const { start } = VideoForgeProject.placedLayers(this.project).find(({ item }) => item.id === id);
        this.tryChange(project => VideoForgeProject.moveTo(project, id, start + frames), { isPlace: true, isStep: true });
        timeline.reveal(id);
    },

    /** One place to the left (-1) or right (1), for the keyboard. In another layer: one frame, isFar: ten. */
    moveSelected(step, isFar = false) {
        if (this.chosen && !this.chosen.layer.main) return this.nudge(step * (isFar ? 10 : 1));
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
    canStep() { return (this.state === 'missing' && !this.trimming && !this.moving && !this.changing) || this.canEdit(); },
    stepTo(history) {
        this.change(history);
        this.toldPastEnd = this.ready ? VideoForgeProject.pastEnd(this.project).length : 0;
        if (this.ready) this.takeOver();
    },

    // ─── Trim: a whole drag is one step ─────────────────────────────
    startTrim(id, edge) {
        if (!this.canEdit()) return false;
        const { layer } = VideoForgeProject.find(this.project, id);
        if (layer.locked) {
            showToast(`The layer ${layer.name} is locked.`);
            return false;
        }
        this.pause();
        this.trimming = { id, edge };
        return true;
    },

    /** Move the end to a frame of the source, and show the picture at the edge. */
    moveTrim(frame) {
        const { id, edge } = this.trimming;
        const { project } = VideoForgeProject.trim(this.project, id, edge, frame);
        this.history = VideoForgeProject.drag(this.history, project);
        const { item, layer, media } = VideoForgeProject.find(project, id);
        if (layer.main || VideoForgeProject.layerTypeOf(media) === 'video') this.cut.look(this.sourceOf(item.mediaId, item), edge === 'in' ? item.inFrame : item.outFrame - 1);
        this.onChange();
    },

    endTrim(keep = true) {
        const before = this.history?.dragStart || this.project;
        if (!this.trimming) return;
        const { id, edge } = this.trimming;
        const { position } = this;
        this.trimming = null;
        this.history = keep ? VideoForgeProject.commit(this.history) : VideoForgeProject.cancelDrag(this.history);
        this.setParts();
        this.finished = false;
        const { layer, item } = VideoForgeProject.find(this.project, id);
        if (!layer.main) {
            this.cut.show(position);
            this.onChange();
            if (keep) this.tell(before);
            return;
        }
        const { from, to } = VideoForgeProject.placeOfItem(this.project, item.id);
        this.cut.show(!keep ? position : edge === 'in' ? from : Math.max(from, to - 1));
        this.onChange();
        if (keep) this.tell(before);
    },
};
