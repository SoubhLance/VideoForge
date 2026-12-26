/**
 * sound-player.js - Plays several sounds at once, added up by mix.js with the same rules as the export.
 *
 * It reads plain samples from the server (see sound-copy.js), a few seconds ahead, and gives them to the
 * sound device in small blocks that follow each other without a gap. While it plays, its clock is the
 * time of the whole playback: cut-player.js keeps the pictures in step with it.
 */
class SoundPlayer {
    static RATE = 48000;     // of the copies
    static CHANNELS = 2;
    static BLOCK = 4800;     // samples that are added up at once
    static PART = 96000;     // samples of one request
    static AHEAD = 1.2;      // seconds that are planned
    static KEPT = 80;        // parts in memory, 384 KB each

    constructor() {
        this.context = null;
        this.sounds = [];
        this.total = 0;        // samples of the timeline
        this.parts = new Map(); // url and number → { samples, loading }
        this.planned = [];     // [{ node, at, from: its first sample }]
        this.playing = false;
        this.turn = 0;
        this.missed = 0;       // blocks that came too late, for tests
    }

    /**
     * sounds: heardSounds() of project.js, each with the url and the rate { num, den } of its file.
     * fps: { num, den } of the timeline, total: its frames. The places are the ones of layer-sound.js.
     */
    setSounds(sounds, fps, total) {
        const rate = SoundPlayer.RATE;
        const at = (frames, { num, den }) => Math.round(frames * den * rate / num);
        this.total = at(total, fps);
        this.sounds = sounds.map((sound) => {
            const wanted = Math.round((sound.in * sound.den / sound.num + sound.early) * rate);
            const first = Math.max(wanted, at(sound.in, sound));
            const place = at(sound.start, fps);
            const length = Math.min(wanted + at(sound.start + sound.length, fps) - place, at(sound.out, sound)) - first;
            return { url: sound.url, volume: sound.volume, fadeIn: sound.fadeIn, fadeOut: sound.fadeOut, first, at: place + first - wanted, length };
        }).filter(({ length }) => length > 0);
        if (this.playing) this.again();
    }

    // ─── Samples ────────────────────────────────────────────────────
    /** One part of a file. Its samples are there at once, or null while it is loaded. */
    part(url, number) {
        const key = `${url}#${number}`;
        let part = this.parts.get(key);
        if (part) this.parts.delete(key); // the newest is the last one
        else {
            part = { samples: null, loading: null };
            const size = SoundPlayer.PART * SoundPlayer.CHANNELS * 2;
            part.loading = fetch(url, { headers: { Range: `bytes=${number * size}-${(number + 1) * size - 1}` } }).then(async (res) => {
                if (res.status === 416) part.samples = new Int16Array(0); // after the end of the sound
                else if (res.ok) part.samples = new Int16Array(await res.arrayBuffer());
                else throw new Error('No sound');
            }).catch(() => { this.parts.delete(key); });
        }
        this.parts.set(key, part);
        for (const old of this.parts.keys()) {
            if (this.parts.size <= SoundPlayer.KEPT) break;
            this.parts.delete(old);
        }
        return part;
    }

    /** What is heard between two samples of the timeline: [{ sound, from, to }] */
    heard(from, to) {
        return this.sounds.filter(({ at, length }) => at < to && at + length > from).map(sound => ({ sound, from: Math.max(from, sound.at), to: Math.min(to, sound.at + sound.length) }));
    }

    /** The parts of the files for that time. */
    needed(from, to) {
        return this.heard(from, to).flatMap(({ sound, from: start, to: end }) => {
            const first = Math.floor((start - sound.at + sound.first) / SoundPlayer.PART);
            const last = Math.floor((end - 1 - sound.at + sound.first) / SoundPlayer.PART);
            return Array.from({ length: last - first + 1 }, (_, i) => this.part(sound.url, first + i));
        });
    }

    add(sum, from) {
        const { PART, CHANNELS: channels, RATE: rate } = SoundPlayer;
        for (const { sound, from: start, to: end } of this.heard(from, from + sum.length / channels)) {
            for (let n = start; n < end;) {
                const at = n - sound.at + sound.first;
                const inside = at % PART;
                const count = Math.min(end - n, PART - inside);
                const { samples } = this.part(sound.url, Math.floor(at / PART));
                if (samples) {
                    VideoForgeMix.add(sum, samples.subarray(inside * channels, (inside + count) * channels), {
                        channels, rate, at: n - from, first: n - sound.at, length: sound.length, volume: sound.volume, fadeIn: sound.fadeIn, fadeOut: sound.fadeOut,
                    });
                }
                n += count;
            }
        }
    }

    // ─── Playing ────────────────────────────────────────────────────
    /** Load what is heard first. seconds: a place of the timeline. */
    async prepare(seconds) {
        this.context ??= new AudioContext({ sampleRate: SoundPlayer.RATE });
        clearTimeout(this.sleepTimer);
        const from = Math.round(seconds * SoundPlayer.RATE);
        await Promise.all([this.context.resume(), ...this.needed(from, from + SoundPlayer.RATE).map(({ loading }) => loading)]);
        const { currentTime } = this.context; // a device that just woke up says it runs, but needs a moment
        for (let i = 0; i < 100 && this.context.currentTime === currentTime; i++) await new Promise(resolve => setTimeout(resolve, 5));
    }

    start(seconds) {
        this.stop();
        clearTimeout(this.sleepTimer);
        this.playing = true;
        this.first = this.next = Math.round(seconds * SoundPlayer.RATE);
        this.began = this.context.currentTime + 0.03;
        this.renew();
        this.plan();
    }

    /** From here on, everything is added up again. */
    renew() {
        this.limiter = VideoForgeMix.createLimiter({ channels: SoundPlayer.CHANNELS, rate: SoundPlayer.RATE });
        this.skip = this.limiter.delay; // the silence at its start
        this.written = this.next;
    }

    /** The volume or a clip changed while it plays: replace what was planned but not heard yet. */
    again() {
        const soon = this.context.currentTime + 0.06;
        const kept = this.planned.filter(({ at }) => at < soon);
        const replaced = this.planned.slice(kept.length);
        for (const { node } of replaced) node.stop();
        this.planned = kept;
        this.next = replaced[0]?.from ?? this.written;
        this.renew();
        clearTimeout(this.timer);
        this.plan();
    }

    timeOf(sample) { return this.began + (sample - this.first) / SoundPlayer.RATE; }

    plan() {
        const { RATE, BLOCK, AHEAD, CHANNELS } = SoundPlayer;
        const now = this.context.currentTime;
        this.planned = this.planned.filter(({ at }) => at > now - 0.5);
        this.needed(this.next, this.next + 4 * RATE); // starts to load them
        while (this.next < this.total + BLOCK && this.timeOf(this.next) < now + AHEAD) {
            const isLate = this.timeOf(this.next) < now + 0.15;
            if (!isLate && this.needed(this.next, this.next + BLOCK).some(({ samples }) => !samples)) break; // a moment later
            const sum = new Float32Array(BLOCK * CHANNELS);
            this.add(sum, this.next);
            this.next += BLOCK;
            const samples = VideoForgeMix.toSamples(this.limiter.push(sum).subarray(this.skip * CHANNELS));
            this.skip = 0;
            this.play(samples);
        }
        this.timer = setTimeout(() => this.plan(), 100);
    }

    play(samples) {
        const { RATE, CHANNELS } = SoundPlayer;
        const length = samples.length / CHANNELS;
        const buffer = this.context.createBuffer(CHANNELS, length, RATE);
        for (let c = 0; c < CHANNELS; c++) {
            const channel = buffer.getChannelData(c);
            for (let i = 0; i < length; i++) channel[i] = samples[i * CHANNELS + c] / 32768;
        }
        const from = this.written;
        const at = this.timeOf(from);
        this.written += length;
        const late = this.context.currentTime - at;
        if (late > 0) this.missed++;
        if (late * RATE >= length) return;
        const node = new AudioBufferSourceNode(this.context, { buffer });
        node.connect(this.context.destination);
        node.start(Math.max(at, this.context.currentTime), Math.max(0, late));
        this.planned.push({ node, at, from });
    }

    /** What is heard now, in seconds of the timeline. */
    get time() {
        const { currentTime, outputLatency, baseLatency } = this.context;
        return this.first / SoundPlayer.RATE + currentTime - (outputLatency || baseLatency || 0) - this.began;
    }

    stop() {
        if (!this.playing) return;
        this.playing = false;
        clearTimeout(this.timer);
        for (const { node } of this.planned.splice(0)) node.stop();
        clearTimeout(this.sleepTimer);
        this.sleepTimer = setTimeout(() => this.context.suspend(), CutPlayer.SLEEP_MS);
    }

    close() {
        this.stop();
        this.sounds = [];
        this.parts.clear();
    }
}
