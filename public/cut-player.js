/**
 * cut-player.js - Plays only the kept parts of a video, and shows single frames.
 *
 * Two players take turns: one plays, and the other already waits at the first frame of the next
 * part. The user sees a canvas. A picture is drawn on it only when its time says that it belongs
 * to the part, so a late timer can never show a removed frame. The sound of a part ends on the
 * clock of the sound device, a moment before the cut.
 *
 * Parts can come from different files. A source is { key, url, num, den, frames, fit }: its rate, its
 * number of frames, and its place in the picture of a join, or null if it is the only file. view: what is seen of it,
 * { part: { x, y, width, height } as shares of the picture, turn }, or null for all of it. fx: what its effects do, or
 * null, and steady: the study that one of them needs. See effect-painter.js.
 *
 * Other layers are drawn together with each picture, see layer-player.js. If they have a sound of their
 * own, sound-player.js plays everything that is heard. Then the players here are silent and follow its clock.
 */
class CutPlayer {
    static SOUND_END = 0.012; // seconds without sound before a cut
    static SLEEP_MS = 5000;   // an open sound device keeps the PC awake, so let go of it after this

    /** events: onFrame(position), onPlaying(true or false), onEnd(), onProblem(source) */
    constructor(canvas, events) {
        Object.assign(this, { canvas, events, parts: [], total: 0, position: 0, playing: false });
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
            const slot = { video, gain, part: null, source: null, from: -1, ready: null };
            video.addEventListener('error', () => { if (video.getAttribute('src')) this.fail(slot.source); });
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
            slot.video.removeAttribute('src');
            slot.video.load(); // ends its requests
        }
    }

    /** Let a player open a file. It keeps the one it has. */
    load(slot, source) {
        if (slot.source?.url !== source.url) {
            slot.from = -1;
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

    partAt(position) { return this.parts.findIndex(part => position < part.start + part.length); }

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

    quiet({ video, gain }) {
        video.pause();
        if (video.playbackRate !== 1) video.playbackRate = 1;
        gain.gain.cancelScheduledValues(0);
        gain.gain.value = 0;
    }

    // ─── Pictures ───────────────────────────────────────────────────
    /** The picture that a player has now, and its number. */
    static grab(video, { num, den }) {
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

    /** place: of the timeline, to draw the layers too. frame: its number in the file. Returns false if a layer is not ready, then nothing changes. */
    draw(picture, { fit, view, fx = null, steady = null }, place = null, frame = 0) {
        const layers = place === null ? [] : this.layers.pictures(place);
        if (!layers) return false;
        const { displayWidth, displayHeight } = picture;
        const { size, x, y, width, height } = fit || { size: { width: displayWidth, height: displayHeight }, x: 0, y: 0, width: displayWidth, height: displayHeight };
        if (this.canvas.width !== size.width || this.canvas.height !== size.height) Object.assign(this.canvas, size);
        const hidden = this.hidden && place !== null;
        if (fit || hidden) this.picture.clearRect(0, 0, size.width, size.height); // black, because the canvas has no alpha
        this.layers.draw(this.picture, layers, true);
        if (!hidden) {
            const { trial } = this;
            const effect = trial && place !== null && place >= trial.start && place < trial.end ? { ...trial, frame } : { fx, steady, frame };
            CutPlayer.paint(this.picture, picture, view, x, y, width, height, effect);
            if (this.split !== null && effect.fx) {
                this.picture.save();
                this.picture.beginPath();
                this.picture.rect(0, 0, size.width * this.split, size.height);
                this.picture.clip();
                CutPlayer.paint(this.picture, picture, view, x, y, width, height);
                this.picture.restore();
            }
        }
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
        const { video } = slot;
        slot.part = part;
        this.quiet(slot);
        this.load(slot, source);
        if (slot.from === frame && !video.seeking) return slot.ready = Promise.resolve(true);
        slot.from = -1;
        return slot.ready = (async () => {
            const right = await CutPlayer.find(video, source, frame, () => turn === this.turn);
            if (right) slot.from = frame;
            return right;
        })();
    }

    /** Show a frame of a source. While one is being looked up, only the newest wish is kept. place: see draw(). */
    look(source, frame, place = null) {
        if (this.playing) this.stop();
        this.wanted = { source, frame, place };
        const { turn } = this;
        this.looking ??= (async () => {
            const slot = this.slots[0];
            while (this.wanted !== null) {
                const next = this.wanted;
                const layers = next.place === null ? null : this.layers.show(next.place);
                const right = await this.cue(slot, null, next.source, next.frame);
                await layers;
                if (turn !== this.turn) return;
                if (right) {
                    const { picture } = CutPlayer.grab(slot.video, slot.source);
                    this.draw(picture, next.source, next.place, next.frame);
                    picture.close();
                }
                if (this.wanted !== next) continue;
                this.wanted = null;
                if (!right) this.fail(next.source);
            }
            this.looking = null;
        })();
        return this.looking;
    }

    /** Go to a place of the timeline. */
    show(position) {
        this.position = Math.max(0, Math.min(Math.round(position), this.total - 1));
        if (!this.total) return null;
        const { source, frame } = this.sourceAt();
        return this.look(source, frame, this.position);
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
        const here = this.partAt(this.position);
        const index = this.nextPart(here);
        if (index < 0) {
            this.stop();
            this.events.onEnd();
            return;
        }
        const slot = this.slots[0];
        const part = this.parts[index];
        const place = index === here ? this.position : part.start;
        const cued = this.cue(slot, part, part.source, index === here ? this.sourceAt().frame : part.frameOf(part.start));
        await Promise.all([cued, this.layers.show(place), this.hearing === 'mixed' && this.mixer.prepare(this.secondsAt(place))]);
        if (turn !== this.turn) return;
        if (!await cued) return this.fail(part.source);
        await this.layers.start(place);
        if (turn !== this.turn) return;
        if (this.hearing === 'mixed') this.mixer.start(this.secondsAt(place));
        this.run(slot, index);
    }

    /** Play one part with a player that waits at its start, then go on with the next one. */
    run(slot, index) {
        const { turn } = this;
        const { part, source, video, gain, from } = slot;
        const following = this.nextPart(index + 1);
        const next = this.parts[following];
        const other = this.slots.find(one => one !== slot);
        const end = Math.min(part.out, source.frames) * source.den / source.num;
        let timer = null;
        let last = from; // the newest frame on the canvas
        let left = false;

        const show = (frame, picture) => {
            last = frame;
            this.position = Math.min(part.placeOf(frame), part.start + part.length - 1);
            this.layers.follow(this.position);
            this.draw(picture, source, this.position, frame);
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
        /** Stay in step with the mixed sound. If the video had to wait for data, the sound goes back to it. */
        const followSound = (mediaTime, expectedDisplayTime) => {
            if (!this.mixer.playing) return;
            const shown = this.secondsAt(part.start) - part.early + mediaTime - part.in * source.den / source.num;
            const late = this.mixer.time + Math.max(0, expectedDisplayTime - performance.now()) / 1000 - shown;
            this.late = late;
            if (Math.abs(late) > 0.5) return this.mixer.start(shown);
            const rate = Math.abs(late) < 0.012 ? 1 : Math.max(0.9, Math.min(1.25, 1 + late * 2));
            if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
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
            followSound(mediaTime, expectedDisplayTime);
            // With a lower rate in the result, some pictures are left out there. So they are here.
            const inside = frame >= part.in && frame < part.out && part.placeOf(frame) < part.placeOf(frame + 1);
            if (inside && frame > last) show(frame, picture);
            picture.close();
            if (frame >= part.out) return leave();
            planSilence();
            clearTimeout(timer);
            timer = setTimeout(leaveOnTime, Math.max(0, expectedDisplayTime - performance.now() + (end - mediaTime) * 1000 - 1));
            video.requestVideoFrameCallback(onPicture);
        };

        const { picture } = CutPlayer.grab(video, source); // checked by cue()
        show(from, picture);
        picture.close();
        slot.from = -1;
        planSilence();
        timer = setTimeout(leaveOnTime, (end - video.currentTime) * 1000);
        video.requestVideoFrameCallback(onPicture);
        video.play().catch(() => {}); // stopped again at once
        if (next) this.cue(other, next, next.source, next.frameOf(next.start));
    }
}
