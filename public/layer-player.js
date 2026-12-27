/**
 * layer-player.js - The pictures of the layers during playback and at the playhead.
 *
 * Every clip that is seen now, or soon, has a hidden player of its own. It waits at its first frame, and
 * runs a few frames ahead of the main video. Its newest pictures are kept with their frame numbers, and
 * cut-player.js asks for the ones that belong to a place of the timeline. If one of them is more than one
 * frame away from that place, there is no answer, and the last whole picture stays on the screen. So the
 * layers can never be seen out of step, however slow the computer is.
 *
 * A clip is { id, url, source: like in cut-player.js, start, length, frameOf, placeOf, media, item, order, behind }.
 * A text, a shape and a blur box are { start, length, item, order, behind }. They need no player, because text.js and shape.js draw them.
 */
class LayerPlayer {
    static KEPT = 8;      // pictures of a clip
    static AHEAD = 6;     // frames until a player waits for the main video
    static SOON = 2;      // seconds before a clip starts when it gets its player
    static LEAD = 0.12;   // seconds that a player starts before its clip
    static WAITING = 16;  // players that stay open, as long as fewer clips are seen at once
    static MOST = 40;     // clips at once. A browser cannot have many more players.

    /** onProblem(source): a file cannot be shown. onLevel(level): see judge(). */
    constructor(canvas, { onProblem, onLevel = () => {} }) {
        Object.assign(this, { canvas, onProblem, onLevel, clips: [], texts: [], watch: null, slots: [], place: 0, fps: 25, playing: false });
        // watch: { id, take(canvas) }: gets the picture just before the clip id is drawn on it, for the colour picker
        this.level = 0;                              // 0: full quality. 1: smaller pictures. 2: also every second one in front
        this.results = [];                           // of the last pictures: was everything in step?
        this.stats = { drawn: 0, held: 0, worst: 0 }; // worst: frames between a layer and the main video, of all that was shown
    }

    /** clips: front first. fps: frames of the timeline in a second. */
    setClips(clips, fps) {
        this.clips = clips;
        this.fps = fps;
        for (const slot of this.slots) {
            const clip = slot.clip && clips.find(({ id }) => id === slot.clip.id);
            const isSame = clip && ['url', 'start', 'length'].every(key => clip[key] === slot.clip[key]) && clip.frameOf(clip.start) === slot.clip.frameOf(slot.clip.start);
            if (isSame) slot.clip = clip; // only its look can be another one
            else if (slot.clip) this.free(slot);
        }
        if (!clips.length) this.close();
    }

    setTexts(texts) { this.texts = texts; }

    /** Before and after, and an effect that is tried: see cut-player.js. */
    split = null;
    trial = null;

    active(place) { return this.clips.filter(({ start, length }) => place >= start && place < start + length).slice(0, LayerPlayer.MOST); }
    /** More clips at once than the player can show. */
    get tooMany() { return this.clips.filter(({ start, length }) => this.place >= start && this.place < start + length).length > LayerPlayer.MOST; }
    frameAt(clip, place) { return Math.min(clip.source.frames - 1, clip.frameOf(place)); }

    // ─── Players ────────────────────────────────────────────────────
    slotOf(clip) { return this.slots.find(slot => slot.clip === clip) || null; }

    /** A player for a clip. One that has the file already is the best. */
    take(clip) {
        const isStill = Boolean(clip.source.isStill); // it needs no real player
        const unused = this.slots.filter(slot => !slot.clip && slot.isStill === isStill);
        let slot = unused.find(({ url }) => url === clip.url) || (this.slots.length >= LayerPlayer.WAITING ? unused[0] : null);
        if (!slot) {
            const video = isStill ? new StillVideo() : el('video', { preload: 'auto', playsInline: true, muted: true, tabIndex: -1 });
            if (!isStill) $('players').append(video);
            slot = { video, isStill, url: null, clip: null, turn: 0, state: 'free', from: -1, pictures: [], spare: [], at: 0 };
            video.addEventListener('error', () => { if (video.getAttribute('src') && slot.clip) this.onProblem(slot.clip.source); });
            this.slots.push(slot);
        }
        if (slot.url !== clip.url) {
            slot.url = clip.url;
            slot.from = -1;
            slot.video.src = clip.url;
        }
        slot.clip = clip;
        return slot;
    }

    /** Stop a player and forget its pictures. */
    quiet(slot) {
        slot.turn++;
        slot.video.pause();
        if (slot.video.playbackRate !== 1) slot.video.playbackRate = 1;
        if (slot.state === 'running') slot.from = -1;
        slot.state = 'free';
        for (const { canvas, plain } of slot.pictures.splice(0)) slot.spare.push(canvas, ...(plain ? [plain] : []));
    }

    free(slot) {
        this.quiet(slot);
        slot.clip = null;
    }

    remove(slot) {
        this.free(slot);
        slot.video.removeAttribute('src');
        slot.video.load(); // ends its requests
        slot.video.remove();
        this.slots = this.slots.filter(other => other !== slot);
    }

    stop() {
        this.playing = false;
        for (const slot of this.slots) this.quiet(slot);
    }

    close() {
        this.playing = false;
        for (const slot of [...this.slots]) this.remove(slot);
    }

    /** Wait at the picture for a place. Resolves to false if something else was asked for. */
    async cue(slot, place) {
        const { clip } = slot;
        const frame = this.frameAt(clip, place);
        this.quiet(slot);
        const { turn } = slot;
        slot.state = 'waiting';
        slot.at = place;
        if (slot.from !== frame || slot.video.seeking) {
            slot.from = -1;
            const right = await CutPlayer.find(slot.video, clip.source, frame, () => turn === slot.turn);
            if (turn !== slot.turn) return false;
            if (!right) {
                this.onProblem(clip.source);
                return false;
            }
            slot.from = frame;
        }
        const { picture } = CutPlayer.grab(slot.video, clip.source);
        this.keep(slot, picture, frame);
        picture.close();
        slot.state = 'ready';
        return true;
    }

    /** Copy a picture, in the size that it is shown in. The player needs its own ones again. */
    keep(slot, picture, frame) {
        const { width } = VideoForgeProject.placeLayer(this.canvas, slot.clip.media, slot.clip.item);
        const { view } = slot.clip.source;
        const part = view ? { width: view.part.width * picture.displayWidth, height: view.part.height * picture.displayHeight } : { width: picture.displayWidth, height: picture.displayHeight };
        const [ownWidth, ownHeight] = view?.turn % 180 ? [part.height, part.width] : [part.width, part.height];
        const scale = Math.min(1, width / ownWidth) * (this.playing && this.level ? 0.5 : 1);
        if (slot.pictures.length >= LayerPlayer.KEPT) {
            const { canvas, plain } = slot.pictures.shift();
            slot.spare.push(canvas, ...(plain ? [plain] : []));
        }
        const size = { width: Math.max(2, Math.round(ownWidth * scale)), height: Math.max(2, Math.round(ownHeight * scale)) };
        const paint = (effect) => {
            const canvas = slot.spare.pop() || document.createElement('canvas');
            if (canvas.width !== size.width || canvas.height !== size.height) Object.assign(canvas, size);
            const pen = canvas.getContext('2d');
            pen.imageSmoothingQuality = this.playing ? 'medium' : 'high';
            pen.clearRect(0, 0, size.width, size.height);
            CutPlayer.paint(pen, picture, view, 0, 0, size.width, size.height, effect);
            return canvas;
        };
        const { fx = null, steady = null } = this.trial?.id === slot.clip.id ? this.trial : slot.clip.source;
        slot.pictures.push({ frame, canvas: paint({ fx, steady, frame }), plain: fx && this.split !== null ? paint(null) : null });
    }

    // ─── Pictures for a place ───────────────────────────────────────
    /** The kept picture that is nearest to a place, and how many places it is away: { canvas, away }. */
    nearest(slot, place) {
        const wanted = this.frameAt(slot.clip, place);
        const awayOf = frame => (frame === wanted ? 0 : frame < wanted ? place - slot.clip.placeOf(frame + 1) + 1 : slot.clip.placeOf(frame) - place);
        return slot.pictures.map(({ canvas, plain, frame }) => ({ canvas, plain, away: slot.isStill ? 0 : awayOf(frame) })).reduce((best, one) => (best && best.away <= one.away ? best : one), null);
    }

    /** What belongs to a place, front first: [{ clip, canvas }]. null: a layer is not there yet. */
    pictures(place) {
        const found = [];
        let worst = 0;
        for (const clip of this.active(place)) {
            const slot = this.slotOf(clip);
            const best = slot && this.nearest(slot, place);
            if (!best || best.away > 1) {
                this.judge(false);
                return null;
            }
            worst = Math.max(worst, best.away);
            found.push({ clip, canvas: best.canvas, plain: best.plain });
        }
        if (found.length) this.judge(true);
        this.stats.worst = Math.max(this.stats.worst, worst);
        const texts = this.texts.filter(({ start, length }) => place >= start && place < start + length).map(clip => ({ clip, isText: true }));
        return texts.length ? [...found, ...texts].sort((a, b) => a.clip.order - b.clip.order) : found;
    }

    /** Too many pictures that could not be shown: make it easier. The main video always stays as it is. */
    judge(isRight) {
        this.stats[isRight ? 'drawn' : 'held']++;
        if (!this.playing) return;
        this.results.push(isRight);
        if (this.results.length < this.fps * 2) return;
        const held = this.results.filter(right => !right).length / this.results.length;
        this.results = [];
        if (held < 0.1 || this.level === 2) return;
        this.level++;
        this.onLevel(this.level);
    }

    /** Draw the layers behind or in front of the main video. */
    draw(pen, found, behind) {
        for (const { clip, canvas, plain, isText } of found.filter(one => one.clip.behind === behind).reverse()) {
            if (isText) {
                if (this.watch?.id === clip.item.id) this.watch.take(this.canvas);
                if (VideoForgeProject.isBlur(clip.item)) {
                    VideoForgeShape.blur(pen, clip.item);
                    continue;
                }
                const text = VideoForgeText.picture(clip.item, this.canvas);
                if (text) pen.drawImage(text.canvas, text.left, text.top);
                continue;
            }
            const { width, height, x, y, angle, radius, opacity } = VideoForgeProject.placeLayer(this.canvas, clip.media, clip.item);
            // Before and after: the left side of the line shows the clip without its effects
            const line = plain && this.split !== null ? this.split * this.canvas.width : 0;
            for (const [one, from, to] of line ? [[plain, 0, line], [canvas, line, this.canvas.width]] : [[canvas]]) {
                pen.save();
                if (line) {
                    pen.beginPath();
                    pen.rect(from, 0, to - from, this.canvas.height);
                    pen.clip();
                }
                pen.globalAlpha = opacity;
                pen.imageSmoothingQuality = 'high';
                pen.translate(x + width / 2, y + height / 2);
                if (angle) pen.rotate(angle * Math.PI / 180);
                if (radius) {
                    pen.beginPath();
                    pen.roundRect(-width / 2, -height / 2, width, height, radius);
                    pen.clip();
                }
                pen.drawImage(one, -width / 2, -height / 2, width, height);
                pen.restore();
            }
        }
    }

    /** Get the exact pictures of a place ready. Resolves to false if something else was asked for. */
    async show(place) {
        this.place = place;
        const active = this.active(place);
        for (const slot of this.slots) if (slot.clip && !active.includes(slot.clip)) this.free(slot);
        const all = await Promise.all(active.map(clip => this.cue(this.slotOf(clip) || this.take(clip), place)));
        for (const slot of this.slots.filter(({ clip }) => !clip).slice(0, Math.max(0, this.slots.length - LayerPlayer.WAITING))) this.remove(slot);
        return all.every(Boolean);
    }

    // ─── Playing ────────────────────────────────────────────────────
    /** Let everything run that show() got ready. Resolves when it is ahead, so the main video can start. */
    async start(place) {
        Object.assign(this, { playing: true, place, results: [] });
        const running = this.slots.filter(({ state }) => state === 'ready');
        for (const slot of running) this.run(slot);
        this.follow(place);
        const turns = running.map(({ turn }) => turn);
        const isAhead = (slot, i) => slot.turn !== turns[i] || this.ahead(slot) >= 2 || this.isOver(slot);
        for (const end = performance.now() + 1500; performance.now() < end && !running.every(isAhead);) await new Promise(resolve => setTimeout(resolve, 8));
    }

    newest(slot) { return slot.pictures.at(-1)?.frame ?? -1; }
    ahead(slot) { return slot.isStill && slot.pictures.length ? Infinity : this.newest(slot) - this.frameAt(slot.clip, Math.max(this.place, slot.clip.start)); }
    /** Its last picture is there. */
    isOver({ clip, pictures, isStill }) { return (isStill && pictures.length > 0) || (pictures.at(-1)?.frame ?? -1) >= this.frameAt(clip, clip.start + clip.length - 1); }

    run(slot) {
        slot.state = 'running';
        if (slot.isStill) return; // its only picture is there
        const { turn, video, clip } = slot;
        const isInFront = this.clips.indexOf(clip) < this.clips.length / 2;
        const next = () => video.requestVideoFrameCallback(() => {
            if (turn !== slot.turn) return;
            const { picture, frame } = CutPlayer.grab(video, clip.source);
            const isSkipped = this.level === 2 && isInFront && frame - this.newest(slot) < 2 && !slot.pictures.every(one => one.frame < this.frameAt(clip, this.place));
            if (frame > this.newest(slot) && !isSkipped) this.keep(slot, picture, frame);
            picture.close();
            this.steer(slot);
            next();
        });
        next();
        video.play().catch(() => {}); // stopped again at once
    }

    /** Keep a player a few frames in front of the main video. */
    steer(slot) {
        const { video, clip } = slot;
        if (this.isOver(slot)) return video.pause();
        const ahead = this.ahead(slot);
        if (ahead < -clip.source.num / clip.source.den / 2) return this.catchUp(slot);
        if (ahead >= LayerPlayer.AHEAD) return video.pause();
        if (video.paused && ahead <= LayerPlayer.AHEAD - 2) video.play().catch(() => {});
        const rate = ahead < 1 ? 1.5 : ahead < 3 ? 1.15 : 1;
        if (video.playbackRate !== rate) video.playbackRate = rate;
    }

    /** It is far behind: wait at a later place, and go on from there. */
    catchUp(slot) {
        const { start, length } = slot.clip;
        const place = Math.min(start + length - 1, this.place + Math.ceil(this.fps * 0.6));
        this.cue(slot, place);
    }

    /** The main video is at a place now. */
    follow(place) {
        if (!this.playing) return;
        this.place = place;
        for (const slot of this.slots) {
            const { clip, state } = slot;
            if (!clip) continue;
            if (place >= clip.start + clip.length) this.free(slot);
            else if (state === 'running') this.steer(slot);
            else if (state === 'ready' && slot.at - place <= this.fps * LayerPlayer.LEAD) {
                if (this.ahead(slot) < -1 && place > slot.at) this.catchUp(slot); // it took too long
                else this.run(slot);
            }
        }
        const coming = this.clips.filter(clip => clip.start + clip.length > place && clip.start <= place + this.fps * LayerPlayer.SOON && !this.slotOf(clip)).sort((a, b) => a.start - b.start);
        for (const clip of coming) {
            const isLate = clip.start <= place;
            const isFull = this.slots.filter(slot => slot.clip).length >= LayerPlayer.WAITING;
            if (isFull && clip.start > place + this.fps / 2) continue; // later, when others have ended
            if (this.slots.filter(slot => slot.clip).length >= LayerPlayer.MOST) break;
            const slot = this.take(clip);
            if (isLate) this.catchUp(slot);
            else this.cue(slot, clip.start);
        }
    }
}
