/**
 * cut-player.js - Plays only the kept parts of a video, and shows single frames.
 *
 * Two players take turns: one plays, and the other already waits at the first frame of the next
 * part. The user sees a canvas. A picture is drawn on it only when its time says that it belongs
 * to the part, so a late timer can never show a removed frame. The sound of a part ends on the
 * clock of the sound device, a moment before the cut.
 *
 * Parts can come from different files. A source is { key, url, num, den, frames, fit }: its rate, its
 * number of frames, and its place in the picture of a join, or null if it is the only file.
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
        this.sound = new AudioContext();
        this.output = this.sound.createGain();
        this.output.connect(this.sound.destination);
        this.slots = [0, 1].map(() => {
            const video = el('video', { className: 'cut-video', preload: 'auto', playsInline: true, tabIndex: -1 });
            video.setAttribute('aria-hidden', 'true');
            canvas.before(video);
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
        clearTimeout(this.sleepTimer);
        this.sleepTimer = setTimeout(() => this.sound.suspend(), CutPlayer.SLEEP_MS);
        if (!this.playing) return;
        this.playing = false;
        this.events.onPlaying(false);
    }

    quiet({ video, gain }) {
        video.pause();
        gain.gain.cancelScheduledValues(0);
        gain.gain.value = 0;
    }

    // ─── Pictures ───────────────────────────────────────────────────
    /** The picture that a player has now, and its number. */
    grab({ video, source: { num, den } }) {
        const picture = new VideoFrame(video);
        return { picture, frame: Math.round(picture.timestamp * num / den / 1e6) };
    }

    draw(picture, { fit }) {
        const { displayWidth, displayHeight } = picture;
        const { size, x, y, width, height } = fit || { size: { width: displayWidth, height: displayHeight }, x: 0, y: 0, width: displayWidth, height: displayHeight };
        if (this.canvas.width !== size.width || this.canvas.height !== size.height) Object.assign(this.canvas, size);
        if (fit) this.picture.clearRect(0, 0, size.width, size.height); // black, because the canvas has no alpha
        this.picture.drawImage(picture, x, y, width, height);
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
            const event = name => new Promise(resolve => video.addEventListener(name, resolve, { once: true }));
            while (video.readyState < 1) {
                await event('loadedmetadata');
                if (turn !== this.turn) return false;
            }
            let shown = -1;
            for (const inside of [0.1, 0.5]) { // near the start of the frame, so its sound is complete
                video.currentTime = (frame + inside) * source.den / source.num;
                do await event('seeked'); while (video.seeking);
                if (turn !== this.turn) return false;
                const { picture, frame: got } = this.grab(slot);
                picture.close();
                shown = got;
                if (shown === frame) break;
            }
            // With a variable rate, one picture can stay for several numbers
            if (shown > frame || shown < 0) return false;
            slot.from = frame;
            return true;
        })();
    }

    /** Show a frame of a source. While one is being looked up, only the newest wish is kept. */
    look(source, frame) {
        if (this.playing) this.stop();
        this.wanted = { source, frame };
        const { turn } = this;
        this.looking ??= (async () => {
            const slot = this.slots[0];
            while (this.wanted !== null) {
                const next = this.wanted;
                const right = await this.cue(slot, null, next.source, next.frame);
                if (turn !== this.turn) return;
                if (right) {
                    const { picture } = this.grab(slot);
                    this.draw(picture, next.source);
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
        return this.look(source, frame);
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
        const right = await this.cue(slot, part, part.source, index === here ? this.sourceAt().frame : part.frameOf(part.start));
        if (turn !== this.turn) return;
        if (right) this.run(slot, index);
        else this.fail(part.source);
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
            this.draw(picture, source);
            last = frame;
            this.position = Math.min(part.placeOf(frame), part.start + part.length - 1);
            this.events.onFrame(this.position);
        };
        /** Planned ahead on the clock of the sound, so a busy page cannot make it late. */
        const planSilence = () => {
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
            const { picture, frame } = this.grab(slot);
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

        const { picture } = this.grab(slot); // checked by cue()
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
