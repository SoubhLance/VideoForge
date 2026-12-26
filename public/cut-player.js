/**
 * cut-player.js - Plays only the kept parts of a video, and shows single frames.
 *
 * Two players take turns: one plays, and the other already waits at the first frame of the next
 * part. The user sees a canvas. A picture is drawn on it only when its time says that it belongs
 * to the part, so a late timer can never show a removed frame. The sound of a part ends on the
 * clock of the sound device, a moment before the cut.
 */
class CutPlayer {
    static SOUND_END = 0.012; // seconds without sound before a cut
    static SLEEP_MS = 5000;   // an open sound device keeps the PC awake, so let go of it after this

    /** events: onFrame(position), onPlaying(true or false), onEnd(), onProblem() */
    constructor(canvas, events) {
        Object.assign(this, { canvas, events, parts: [], total: 0, position: 0, playing: false });
        this.turn = 0;       // a new number makes everything that still runs give up
        this.wanted = null;  // the frame of the source to show next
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
            video.addEventListener('error', () => { if (video.getAttribute('src')) this.fail(); });
            return { video, gain, part: null, from: -1, ready: null };
        });
    }

    open(url, fps) {
        this.stop();
        const [num, den = 1] = fps.split('/').map(Number);
        Object.assign(this, { num, den, position: 0 });
        for (const slot of this.slots) {
            slot.from = -1;
            slot.video.src = url;
        }
    }

    close() {
        this.stop();
        for (const { video } of this.slots) {
            video.removeAttribute('src');
            video.load(); // ends its requests
        }
    }

    fail() {
        this.stop();
        this.events.onProblem();
    }

    /** What to play: [{ in, out }] in frames of the source. frames: how many it has. What lies after them cannot be played. */
    setParts(parts, frames = Infinity) {
        let start = 0;
        this.frames = frames;
        this.parts = parts.map((part) => {
            const placed = { ...part, start };
            start += part.out - part.in;
            return placed;
        });
        this.total = start;
        this.position = Math.max(0, Math.min(this.position, this.total - 1));
    }

    seconds(frame) { return frame * this.den / this.num; }

    partAt(position) { return this.parts.findIndex(part => position < part.start + part.out - part.in); }

    /** The frame of the source at a place of the timeline. */
    sourceFrame(position = this.position) {
        const part = this.parts[this.partAt(position)];
        return part ? Math.min(this.frames - 1, part.in + position - part.start) : null;
    }

    /** The first part from here on that has any picture. */
    nextPart(index) { return this.parts.findIndex((part, i) => i >= index && part.in < this.frames); }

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
    grab(video) {
        const picture = new VideoFrame(video);
        return { picture, frame: Math.round(picture.timestamp * this.num / this.den / 1e6) };
    }

    draw(picture) {
        const { displayWidth: width, displayHeight: height } = picture;
        if (this.canvas.width !== width || this.canvas.height !== height) Object.assign(this.canvas, { width, height });
        this.picture.drawImage(picture, 0, 0, width, height);
    }

    /** Make a player wait at a frame of the source. Resolves to true when it has the right picture. */
    cue(slot, part, frame) {
        const { turn } = this;
        const { video } = slot;
        slot.part = part;
        this.quiet(slot);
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
                video.currentTime = this.seconds(frame + inside);
                do await event('seeked'); while (video.seeking);
                if (turn !== this.turn) return false;
                const { picture, frame: got } = this.grab(video);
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

    /** Show a frame of the source. While one is being looked up, only the newest wish is kept. */
    look(frame) {
        if (this.playing) this.stop();
        this.wanted = frame;
        const { turn } = this;
        this.looking ??= (async () => {
            const slot = this.slots[0];
            while (this.wanted !== null) {
                const next = this.wanted;
                const right = await this.cue(slot, null, next);
                if (turn !== this.turn) return;
                if (right) {
                    const { picture } = this.grab(slot.video);
                    this.draw(picture);
                    picture.close();
                }
                if (this.wanted !== next) continue;
                this.wanted = null;
                if (!right) this.fail();
            }
            this.looking = null;
        })();
        return this.looking;
    }

    /** Go to a place of the timeline. */
    show(position) {
        this.position = Math.max(0, Math.min(Math.round(position), this.total - 1));
        return this.total ? this.look(this.sourceFrame()) : null;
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
        const right = await this.cue(slot, this.parts[index], index === here ? this.sourceFrame() : this.parts[index].in);
        if (turn !== this.turn) return;
        if (right) this.run(slot, index);
        else this.fail();
    }

    /** Play one part with a player that waits at its start, then go on with the next one. */
    run(slot, index) {
        const { turn } = this;
        const { part, video, gain, from } = slot;
        const following = this.nextPart(index + 1);
        const next = this.parts[following];
        const other = this.slots.find(one => one !== slot);
        const end = this.seconds(Math.min(part.out, this.frames));
        let timer = null;
        let last = from; // the newest frame on the canvas
        let left = false;

        const show = (frame, picture) => {
            this.draw(picture);
            last = frame;
            this.position = part.start + frame - part.in;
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
            else this.fail();
        };
        const leaveOnTime = () => {
            const rest = (end - video.currentTime) * 1000;
            if (rest > 60) timer = setTimeout(leaveOnTime, rest); // the player had to wait for data
            else leave();
        };
        const onPicture = (now, { expectedDisplayTime, mediaTime }) => {
            if (left || turn !== this.turn) return;
            const { picture, frame } = this.grab(video);
            const inside = frame >= part.in && frame < part.out;
            if (inside && frame > last) show(frame, picture);
            picture.close();
            if (frame >= part.out) return leave();
            planSilence();
            clearTimeout(timer);
            timer = setTimeout(leaveOnTime, Math.max(0, expectedDisplayTime - performance.now() + (end - mediaTime) * 1000 - 1));
            video.requestVideoFrameCallback(onPicture);
        };

        const { picture } = this.grab(video); // checked by cue()
        show(from, picture);
        picture.close();
        slot.from = -1;
        planSilence();
        timer = setTimeout(leaveOnTime, (end - video.currentTime) * 1000);
        video.requestVideoFrameCallback(onPicture);
        video.play().catch(() => {}); // stopped again at once
        if (next) this.cue(other, next, next.in);
    }
}
