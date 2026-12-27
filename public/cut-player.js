/**
 * cut-player.js - Plays only the kept parts of a video, and shows single frames.
 *
 * Two players take turns: one plays, and the other already waits at the first frame of the next
 * part. The user sees a canvas. A picture is drawn on it only when its time says that it belongs
 * to the part, so a late timer can never show a removed frame. The sound of a part ends on the
 * clock of the sound device, a moment before the cut.
 *
 * Parts can come from different files. A source is { key, url, num, den, frames, fit, isStill: a picture, see still.js }: its rate, its
 * number of frames, and its place in the picture of a join, or null if it is the only file. view: what is seen of it,
 * { part: { x, y, width, height } as shares of the picture, turn }, or null for all of it. fx: what its effects do, or
 * null, and steady: the study that one of them needs. See effect-painter.js.
 *
 * Where two clips overlap in a dissolve or a slide, both players run, and the picture is made of both. The clip that ends
 * leads, and the other one takes over from it. What is seen there is decided by blendAt() in project.js, like in the export.
 *
 * Other layers are drawn together with each picture, see layer-player.js. If they have a sound of their
 * own, or if something happens between two clips, sound-player.js plays everything that is heard. Then the players here are silent and follow its clock.
 */
class CutPlayer {
    static SOUND_END = 0.012; // seconds without sound before a cut
    static LEAD = 0.06;       // seconds before an overlap in which the next clip already starts to run
    static SLEEP_MS = 5000;   // an open sound device keeps the PC awake, so let go of it after this

    /** events: onFrame(position), onPlaying(true or false), onEnd(), onProblem(source) */
    constructor(canvas, events) {
        Object.assign(this, { canvas, events, parts: [], joins: [], total: 0, position: 0, playing: false });
        this.stats = { joined: 0, alone: 0, apart: 0 }; // pictures in overlaps, those without the second clip, and how far it was off at most. For tests
        this.turn = 0;       // a new number makes everything that still runs give up
        this.wanted = null;  // { source, frame } to show next
        this.looking = null; // promise while frames are being looked up
        this.picture = canvas.getContext('2d', { alpha: false });
        this.hidden = false; // the main video is not seen, only the layers
        this.trial = null;   // an effect that is only tried: { start, end: places of the main video, or id: a clip on top, fx, steady }
        this.split = null;   // before and after: how far the line is from the left of the picture, 0 to 1
        this.hearing = 'own'; // the sound of the video itself, 'none', or 'mixed' by the mixer
        this.fps = { num: 25, den: 1 }; // of the timeline
        this.layers = new LayerPlayer(canvas, { onProblem: source => this.fail(source), onLevel: () => events.onSlow?.() });
        this.mixer = new SoundPlayer();
        this.sound = new AudioContext();
        this.output = this.sound.createGain();
        this.output.connect(this.sound.destination);
        this.slots = [0, 1].map(() => {
            const video = el('video', { preload: 'auto', playsInline: true, tabIndex: -1 });
            $('players').append(video);
            const gain = this.sound.createGain();
            gain.gain.value = 0;
            this.sound.createMediaElementSource(video).connect(gain).connect(this.output);
            const slot = { video, element: video, still: new StillVideo(true), gain, part: null, source: null, from: -1, ready: null, live: null };
            for (const one of [video, slot.still]) one.addEventListener('error', () => { if (one === slot.video && one.getAttribute('src')) this.fail(slot.source); });
            return slot;
        });
    }

    close() {
        this.stop();
        this.layers.setClips([], 25);
        this.mixer.close();
        this.position = 0;
        for (const slot of this.slots) {
            Object.assign(slot, { from: -1, source: null });
            for (const video of [slot.element, slot.still]) {
                video.removeAttribute('src');
                video.load(); // ends its requests
            }
        }
    }

    /** Let a player open a file. It keeps the one it has. */
    load(slot, source) {
        if (slot.source?.url !== source.url) {
            slot.from = -1;
            slot.video = source.isStill ? slot.still : slot.element;
            slot.video.src = source.url;
        }
        slot.source = source;
    }

    fail(source) {
        this.stop();
        this.events.onProblem(source);
    }

    /** What to play: the parts of placedParts() in project.js, each with its source. */
    setParts(parts) {
        this.parts = parts;
        this.joins = parts.flatMap((part, index) => (part.join ? [{ ...part.join, index, start: part.start - (part.join.overlap ? 0 : part.join.side) }] : []));
        const last = parts.at(-1);
        this.total = last ? last.start + last.length : 0;
        this.position = Math.max(0, Math.min(this.position, this.total - 1));
    }

    /** What to show besides the parts. clips and texts: see layer-player.js. hearing: see above. sounds: see sound-player.js. */
    setLayers({ clips, texts = [], fps, hidden, hearing, sounds }) {
        Object.assign(this, { hidden, hearing, fps });
        this.layers.setClips(clips, fps.num / fps.den);
        this.layers.setTexts(texts);
        this.mixer.setSounds(hearing === 'mixed' ? sounds : [], fps, this.total);
    }

    /** The time of the timeline at a place, in seconds. */
    secondsAt(position) { return position * this.fps.den / this.fps.num; }

    /** The part that is seen most at a place. In an overlap that is the second one from its middle on. */
    partAt(position) { return this.parts.findIndex((part, i) => position < part.start + part.length - Math.floor((this.parts[i + 1]?.join?.overlap || 0) / 2)); }

    /** What happens between two clips at a place: { kind, length, start, index: of the second part }, or null. */
    joinAt(position) { return this.joins.find(({ start, length }) => position >= start && position < start + length) || null; }

    /** All that is seen of the main video at a place: [{ part, source, frame }], two in an overlap. */
    seenAt(position) {
        const join = this.joinAt(position);
        const indexes = join?.overlap ? [join.index - 1, join.index] : [this.partAt(position)];
        return indexes.map(i => this.parts[i]).filter(Boolean).map(part => ({ part, source: part.source, frame: Math.min(part.source.frames - 1, part.frameOf(position)) }));
    }

    /** The picture at a place of the timeline: { source, frame }. What lies after the end of a file cannot be shown. */
    sourceAt(position = this.position) {
        const part = this.parts[this.partAt(position)];
        return part ? { source: part.source, frame: Math.min(part.source.frames - 1, part.frameOf(position)) } : null;
    }

    /** The first part from here on that has any picture. */
    nextPart(index) { return this.parts.findIndex((part, i) => i >= index && part.length > 0 && part.in < part.source.frames); }

    /** Stop everything that runs. The picture stays. */
    stop() {
        this.turn++;
        this.wanted = this.looking = null;
        for (const slot of this.slots) this.quiet(slot);
        this.layers.stop();
        this.mixer.stop();
        clearTimeout(this.sleepTimer);
        this.sleepTimer = setTimeout(() => this.sound.suspend(), CutPlayer.SLEEP_MS);
        if (!this.playing) return;
        this.playing = false;
        this.events.onPlaying(false);
    }

    quiet(slot) {
        const { video, gain } = slot;
        slot.live?.picture.close();
        slot.live = null;
        video.pause();
        if (video.playbackRate !== 1) video.playbackRate = 1;
        gain.gain.cancelScheduledValues(0);
        gain.gain.value = 0;
    }

    // ─── Pictures ───────────────────────────────────────────────────
    /** The picture that a player has now, and its number. */
    static grab(video, { num, den }) {
        if (video instanceof StillVideo) return video.grab({ num, den });
        const picture = new VideoFrame(video);
        return { picture, frame: Math.round(picture.timestamp * num / den / 1e6) };
    }

    /** Draw what is seen of a picture into a box. effect: see effect-painter.js, or null. */
    static paint(pen, picture, view, x, y, width, height, effect = null) {
        if (effect?.fx) return CutPlayer.paint(pen, EffectPainter.paint(picture, view, effect), view && { part: { x: 0, y: 0, width: 1, height: 1 }, turn: view.turn }, x, y, width, height);
        if (!view) return pen.drawImage(picture, x, y, width, height);
        const { part, turn } = view;
        const [wide, high] = [picture.displayWidth ?? picture.width, picture.displayHeight ?? picture.height];
        const [w, h] = turn % 180 ? [height, width] : [width, height];
        pen.save();
        pen.translate(x + width / 2, y + height / 2);
        pen.rotate(turn * Math.PI / 180);
        pen.drawImage(picture, part.x * wide, part.y * high, part.width * wide, part.height * high, -w / 2, -h / 2, w, h);
        pen.restore();
    }

    /** Where a picture is in the result. */
    static fitOf({ picture: { displayWidth: width, displayHeight: height }, source: { fit } }) { return fit || { size: { width, height }, x: 0, y: 0, width, height }; }

    /** Draw one clip with its effects. by: moved to the right. from, to: only between these places from left to right. */
    paintClip(pen, one, place, by = 0, from = 0, to = this.canvas.width) {
        const { picture, source: { view, fx = null, steady = null }, frame, part } = one;
        const { x, y, width, height } = CutPlayer.fitOf(one);
        const { trial } = this;
        // In an overlap, only one of the clips has the effect that is tried
        const isTried = trial && place !== null && place >= trial.start && place < trial.end && (!part || (trial.start >= part.start && trial.end <= part.start + part.length));
        const effect = isTried ? { ...trial, frame } : { fx, steady, frame };
        const line = this.split !== null && effect.fx ? Math.max(from, Math.min(to, this.canvas.width * this.split)) : from;
        for (const [left, right, look] of [[from, line, null], [line, to, effect]]) {
            if (right <= left) continue;
            pen.save();
            if (left > 0 || right < this.canvas.width) {
                pen.beginPath();
                pen.rect(left, 0, right - left, this.canvas.height);
                pen.clip();
            }
            CutPlayer.paint(pen, picture, view, x + by, y, width, height, look);
            pen.restore();
        }
    }

    /** Two clips at once, or one that gets dark. */
    paintJoin(pen, [first, second], join, place, layers) {
        const { width, height } = this.canvas;
        const { share, shift, light } = VideoForgeProject.blendAt(join, place - join.start, width);
        if (light !== undefined) {
            const { x, y, width: wide, height: high } = CutPlayer.fitOf(first);
            this.paintClip(pen, first, place);
            pen.fillStyle = `rgb(0 0 0 / ${1 - light})`;
            pen.fillRect(x, y, wide, high);
        } else if (shift !== undefined) {
            this.paintClip(pen, first, place, -shift, 0, width - shift);
            this.paintClip(pen, second, place, width - shift, width - shift, width);
        } else {
            this.paintClip(pen, first, place);
            this.scratch ??= new OffscreenCanvas(1, 1).getContext('2d', { alpha: false });
            const { canvas } = this.scratch;
            if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
            else this.scratch.clearRect(0, 0, width, height);
            this.layers.draw(this.scratch, layers, true);
            this.paintClip(this.scratch, second, place);
            pen.globalAlpha = share;
            pen.drawImage(canvas, 0, 0);
            pen.globalAlpha = 1;
        }
    }

    /**
     * list: what is seen, [{ picture, source, frame: its number in the file, part }], see seenAt(). place: of the timeline, to draw the
     * layers and joins too. Returns false if a layer is not ready, then nothing changes.
     */
    draw(list, place = null) {
        const layers = place === null ? [] : this.layers.pictures(place);
        if (!layers) return false;
        const { size } = CutPlayer.fitOf(list[0]);
        if (this.canvas.width !== size.width || this.canvas.height !== size.height) Object.assign(this.canvas, size);
        const hidden = this.hidden && place !== null;
        const join = place === null ? null : this.joinAt(place);
        if (list[0].source.fit || hidden) this.picture.clearRect(0, 0, size.width, size.height); // black, because the canvas has no alpha
        this.layers.draw(this.picture, layers, true);
        if (!hidden && join && list.length === (join.overlap ? 2 : 1)) this.paintJoin(this.picture, list, join, place, layers);
        else if (!hidden) this.paintClip(this.picture, list[0], place);
        this.layers.draw(this.picture, layers, false);
        return true;
    }

    /** Bring a player to a frame. Resolves to true when it has the right picture. isWanted(): false to give up. */
    static async find(video, source, frame, isWanted) {
        const event = name => new Promise(resolve => video.addEventListener(name, resolve, { once: true }));
        while (video.readyState < 1) {
            await event('loadedmetadata');
            if (!isWanted()) return false;
        }
        let shown = -1;
        for (const inside of [0.1, 0.5]) { // near the start of the frame, so its sound is complete
            video.currentTime = (frame + inside) * source.den / source.num;
            do await event('seeked'); while (video.seeking);
            if (!isWanted()) return false;
            const { picture, frame: got } = CutPlayer.grab(video, source);
            picture.close();
            shown = got;
            if (shown === frame) break;
        }
        // With a variable rate, one picture can stay for several numbers
        return shown <= frame && shown >= 0;
    }

    /** Make a player wait at a frame of the source. Resolves to true when it has the right picture. */
    cue(slot, part, source, frame) {
        const { turn } = this;
        slot.part = part;
        this.quiet(slot);
        this.load(slot, source);
        const { video } = slot;
        if (slot.from === frame && !video.seeking) return slot.ready = Promise.resolve(true);
        slot.from = -1;
        return slot.ready = (async () => {
            const right = await CutPlayer.find(video, source, frame, () => turn === this.turn);
            if (right) slot.from = frame;
            return right;
        })();
    }

    /** A player for each picture of seenAt(). One that has the file already is taken again, so nothing is opened twice. */
    slotsFor(list) {
        if (!this.joins.length) return [this.slots[0]];
        const free = [...this.slots];
        const take = (slot) => free.splice(free.indexOf(slot), 1)[0];
        const having = list.map(({ source, frame }) => { const slot = free.find(one => one.source?.url === source.url && one.from === frame); return slot && take(slot); });
        const same = having.map((slot, i) => { const found = slot || free.find(one => one.source?.url === list[i].source.url); return found && (slot || take(found)); });
        return same.map(slot => slot || free.shift());
    }

    /** Show a frame of a source. While one is being looked up, only the newest wish is kept. */
    look(source, frame) { return this.lookFor([{ source, frame }], null); }

    /** list: see seenAt(). place: see draw(). */
    lookFor(list, place) {
        if (this.playing) this.stop();
        this.wanted = { list, place };
        const { turn } = this;
        this.looking ??= (async () => {
            while (this.wanted !== null) {
                const next = this.wanted;
                const layers = next.place === null ? null : this.layers.show(next.place);
                const slots = this.slotsFor(next.list);
                const found = await Promise.all(next.list.map(({ source, frame }, i) => this.cue(slots[i], null, source, frame)));
                await layers;
                if (turn !== this.turn) return;
                const wrong = found.indexOf(false);
                if (wrong < 0) {
                    const seen = next.list.map((one, i) => ({ ...one, picture: CutPlayer.grab(slots[i].video, slots[i].source).picture }));
                    this.draw(seen, next.place);
                    for (const { picture } of seen) picture.close();
                }
                if (this.wanted !== next) continue;
                this.wanted = null;
                if (wrong >= 0) this.fail(next.list[wrong].source);
            }
            this.looking = null;
        })();
        return this.looking;
    }

    /** Go to a place of the timeline. */
    show(position) {
        this.position = Math.max(0, Math.min(Math.round(position), this.total - 1));
        if (!this.total) return null;
        return this.lookFor(this.seenAt(this.position), this.position);
    }

    // ─── Playing ────────────────────────────────────────────────────
    async play() {
        if (!this.total) return;
        this.stop();
        clearTimeout(this.sleepTimer);
        const { turn } = this;
        this.playing = true;
        this.events.onPlaying(true);
        await this.sound.resume();
        if (turn !== this.turn) return;
        const seen = this.seenAt(this.position);
        const here = this.parts.indexOf(seen[0]?.part);
        const index = this.nextPart(here);
        if (index < 0) {
            this.stop();
            this.events.onEnd();
            return;
        }
        const [slot = this.slots[0], second] = this.slotsFor(seen);
        const part = this.parts[index];
        const place = index === here ? this.position : part.start;
        const cued = this.cue(slot, part, part.source, index === here ? seen[0].frame : part.frameOf(part.start));
        const both = index === here && second && this.cue(second, seen[1].part, seen[1].source, seen[1].frame);
        await Promise.all([cued, both, this.layers.show(place), this.hearing === 'mixed' && this.mixer.prepare(this.secondsAt(place))]);
        if (turn !== this.turn) return;
        if (!await cued) return this.fail(part.source);
        await this.layers.start(place);
        if (turn !== this.turn) return;
        if (this.hearing === 'mixed') this.mixer.start(this.secondsAt(place));
        this.run(slot, index);
    }

    /** Stay in step with the mixed sound. If the video had to wait for data, the sound goes back to it, but only for the clip that leads. */
    followSound({ video, part, source }, { mediaTime, expectedDisplayTime }, leads = true) {
        if (!this.mixer.playing) return;
        const shown = this.secondsAt(part.start) - part.early + mediaTime - part.in * source.den / source.num;
        const late = this.mixer.time + Math.max(0, expectedDisplayTime - performance.now()) / 1000 - shown;
        if (leads) this.late = late;
        if (leads && Math.abs(late) > 0.5) return this.mixer.start(shown);
        const rate = Math.abs(late) < 0.012 ? 1 : Math.max(0.9, Math.min(1.25, 1 + late * 2));
        if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
    }

    /** Let the next clip run while the one in front of it still leads. slot.live has its newest picture. */
    async runBeside(slot) {
        const { turn } = this;
        if (slot.live || !await slot.ready || turn !== this.turn || slot.live) return;
        const { video, source, part, from } = slot;
        slot.live = { picture: CutPlayer.grab(video, source).picture, frame: from };
        slot.from = -1;
        const onPicture = (now, times) => {
            if (!slot.live || turn !== this.turn) return;
            const { picture, frame } = CutPlayer.grab(video, source);
            this.followSound(slot, times, false);
            if (frame > slot.live.frame && frame < part.out) {
                slot.live.picture.close();
                slot.live = { picture, frame };
            } else picture.close();
            video.requestVideoFrameCallback(onPicture);
        };
        video.requestVideoFrameCallback(onPicture);
        video.play().catch(() => {}); // stopped again at once
    }

    /** Play one part with a player that waits at its start, or that runs already, then go on with the next one. */
    run(slot, index) {
        const { turn } = this;
        const { part, source, video, gain, from } = slot;
        const following = this.nextPart(index + 1);
        const next = this.parts[following];
        const other = this.slots.find(one => one !== slot);
        const overlaps = following === index + 1 && Boolean(next?.join?.overlap);
        const runsFrom = overlaps ? next.start - Math.ceil(CutPlayer.LEAD * this.fps.num / this.fps.den) : Infinity;
        const earliest = part.join?.overlap ? this.parts[index - 1].start + this.parts[index - 1].length : 0; // the other clip is gone, so its places are over
        const end = Math.min(part.out, source.frames) * source.den / source.num;
        let timer = null;
        let last = from; // the newest frame on the canvas
        let left = false;

        const show = (frame, picture) => {
            last = frame;
            this.position = Math.max(earliest, Math.min(part.placeOf(frame), part.start + part.length - 1));
            this.layers.follow(this.position);
            const list = [{ picture, source, frame, part }];
            if (this.position >= runsFrom) this.runBeside(other);
            if (overlaps && this.position >= next.start) {
                const { live } = other;
                if (live) list.push({ ...live, source: next.source, part: next });
                this.stats[live ? 'joined' : 'alone']++;
                if (live) this.stats.apart = Math.max(this.stats.apart, Math.abs(next.frameOf(this.position) - live.frame));
            }
            this.draw(list, this.position);
            this.events.onFrame(this.position);
        };
        /** Planned ahead on the clock of the sound, so a busy page cannot make it late. */
        const planSilence = () => {
            if (this.hearing !== 'own') return; // it is silent
            const now = this.sound.currentTime;
            const at = now + Math.max(0, end - video.currentTime - CutPlayer.SOUND_END);
            gain.gain.cancelScheduledValues(0);
            gain.gain.setValueAtTime(1, now);
            gain.gain.setValueAtTime(1, Math.max(now, at - 0.002));
            gain.gain.linearRampToValueAtTime(0, at);
        };
        const leave = async () => {
            if (left || turn !== this.turn) return;
            left = true;
            clearTimeout(timer);
            this.quiet(slot);
            if (!next) {
                this.stop();
                this.position = this.total - 1;
                this.events.onEnd();
                return;
            }
            const right = await other.ready;
            if (turn !== this.turn) return;
            if (right) this.run(other, following);
            else this.fail(next.source);
        };
        const leaveOnTime = () => {
            const rest = (end - video.currentTime) * 1000;
            if (rest > 60) timer = setTimeout(leaveOnTime, rest); // the player had to wait for data
            else leave();
        };
        const onPicture = (now, { expectedDisplayTime, mediaTime }) => {
            if (left || turn !== this.turn) return;
            const { picture, frame } = CutPlayer.grab(video, source);
            this.followSound(slot, { mediaTime, expectedDisplayTime });
            // With a lower rate in the result, some pictures are left out there. So they are here.
            const inside = frame >= part.in && frame < part.out && (source.isStill ? part.placeOf(frame) > part.placeOf(last) : part.placeOf(frame) < part.placeOf(frame + 1));
            if (inside && frame > last) show(frame, picture);
            picture.close();
            if (frame >= part.out) return leave();
            planSilence();
            clearTimeout(timer);
            timer = setTimeout(leaveOnTime, Math.max(0, expectedDisplayTime - performance.now() + (end - mediaTime) * 1000 - 1));
            video.requestVideoFrameCallback(onPicture);
        };

        if (next) this.cue(other, next, next.source, next.frameOf(Math.max(next.start, overlaps ? this.position : 0)));
        const { live } = slot;
        slot.live = null; // this one leads now
        const picture = live?.picture || CutPlayer.grab(video, source).picture; // checked by cue()
        show(live ? live.frame : from, picture);
        picture.close();
        slot.from = -1;
        planSilence();
        timer = setTimeout(leaveOnTime, (end - video.currentTime) * 1000);
        video.requestVideoFrameCallback(onPicture);
        if (!live) video.play().catch(() => {}); // stopped again at once
    }
}
