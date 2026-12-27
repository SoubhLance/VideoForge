/* player.js - Playback of the original file, and the before/after picture. */

const video = $('video');
const BLOCKED_HELP = 'https://github.com/SoubhLance/VideoForge#if-windows-blocks-videoforge';
const END_SECONDS = 0.5; // a stop this close to the end counts as finished

// ─── Files the player cannot open ───────────────────────────────────
/**
 * Plays a file that the server converts while it is watched. A stream starts at the
 * playhead. Reading stops when enough is loaded, which also makes FFmpeg wait.
 */
class StreamSource {
    static AHEAD = 30;  // seconds loaded before the playhead gets there
    static BEHIND = 60; // seconds kept after it

    constructor(id, { duration, video: hasVideo, audio }) {
        this.id = id;
        this.duration = Number(duration);
        this.codecs = [hasVideo && 'avc1.42E028', audio && 'mp4a.40.2'].filter(Boolean).join(',');
        this.loading = new AbortController();
        this.media = new MediaSource();
        this.url = URL.createObjectURL(this.media);
        this.onSeeking = () => { if (!this.isLoaded(video.currentTime)) this.load(video.currentTime); };
        this.onWaiting = () => this.skipGap();
        this.media.addEventListener('sourceopen', () => {
            URL.revokeObjectURL(this.url);
            this.media.duration = this.duration;
            this.buffer = this.media.addSourceBuffer(`video/mp4; codecs="${this.codecs}"`);
            video.addEventListener('seeking', this.onSeeking);
            video.addEventListener('waiting', this.onWaiting);
            this.load(0);
        }, { once: true });
        video.src = this.url;
    }

    close() {
        video.removeEventListener('seeking', this.onSeeking);
        video.removeEventListener('waiting', this.onWaiting);
        this.loading.abort();
    }

    ranges() {
        const { buffered } = this.buffer;
        return Array.from({ length: buffered.length }, (_, i) => [buffered.start(i), buffered.end(i)]);
    }

    isLoaded(time) {
        return this.ranges().some(([start, end]) => time >= start && time < end);
    }

    /** The buffer does one thing at a time. */
    async idle() {
        while (this.buffer.updating) await new Promise(resolve => this.buffer.addEventListener('updateend', resolve, { once: true }));
    }

    /** Load from a time until the end of the file. A new call ends the old one. */
    async load(from) {
        this.loading.abort();
        const { signal } = this.loading = new AbortController();
        let start = from;
        let jump = 1; // seconds, over a part that cannot be read
        try {
            await this.idle();
            if (signal.aborted) return;
            if (this.media.readyState === 'open') this.buffer.abort(); // forget half a fragment
            this.buffer.remove(0, Infinity);
            await this.idle();
            while (start < this.duration - 0.2) {
                const end = await this.loadPart(start, signal);
                if (signal.aborted) return;
                if (end > start + 0.1) {
                    start = end; // the server sends parts of 2 minutes
                    jump = 1;
                } else {
                    start += jump;
                    jump *= 2;
                }
            }
            if (!this.ranges().length) throw new Error('nothing could be read');
            if (this.media.readyState === 'open') this.media.endOfStream();
        } catch (err) {
            if (!signal.aborted) player.fail(err.blocked && err.message);
        }
    }

    /** Add one stream to the buffer. Returns the time where it ended. */
    async loadPart(from, signal) {
        const res = await request(`/api/preview/${this.id}?from=${from.toFixed(3)}`, null, signal);
        const reader = res.body.getReader();
        this.buffer.timestampOffset = from;
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            await this.append(value, signal);
            this.skipGap();
            while (!signal.aborted && this.loadedAhead() > StreamSource.AHEAD) await new Promise(resolve => setTimeout(resolve, 250));
            if (signal.aborted) return from;
        }
        this.skipGap();
        return this.ranges().at(-1)?.[1] ?? from;
    }

    async append(data, signal) {
        for (;;) {
            await this.idle();
            if (signal.aborted) return;
            const oldest = this.ranges()[0]?.[0] ?? video.currentTime;
            if (video.currentTime - oldest > StreamSource.BEHIND * 1.5) {
                this.buffer.remove(0, video.currentTime - StreamSource.BEHIND);
                continue;
            }
            try {
                this.buffer.appendBuffer(data);
                return await this.idle();
            } catch (err) {
                if (err.name !== 'QuotaExceededError') throw err;
                await new Promise(resolve => setTimeout(resolve, 500)); // full, so wait for the playhead
            }
        }
    }

    loadedAhead() {
        return (this.ranges().at(-1)?.[1] ?? 0) - video.currentTime;
    }

    /** Never stand still in front of a hole: go on where the picture is back. */
    skipGap() {
        const now = video.currentTime;
        const ranges = this.ranges();
        if (ranges.some(([start, end]) => now >= start && now < end - 0.05)) return;
        const next = ranges.find(([start]) => start > now);
        if (next) video.currentTime = next[0] + 0.001;
    }
}

// ─── Player ─────────────────────────────────────────────────────────
const player = {
    id: null,
    info: null,
    stream: null,
    duration: 0,
    finished: false, // played to the end, so the next play starts from the beginning
    edited: null,    // the editor, once it plays the file instead
    onTime: () => {}, // the timeline follows

    open(id, info) {
        this.close();
        wakeSound();
        Object.assign(this, { id, info, duration: Number(info.duration) || 0 });
        video.hidden = !info.video;
        if (info.isImage) video.hidden = true; // the editor shows it at once
        else if (info.preview === 'direct') video.src = `/api/stream/${id}`;
        else this.stream = new StreamSource(id, info);
        showPreviewMessage(info.video ? '' : 'This file has sound only.');
        $('playBtn').disabled = false;
        showTime(0);
    },

    close() {
        this.stream?.close();
        Object.assign(this, { id: null, info: null, stream: null, duration: 0, finished: false });
        video.pause();
        video.removeAttribute('src');
        video.load(); // ends the requests of the old file
        video.hidden = true;
        $('playBtn').disabled = true;
        showPreviewMessage('');
        showTime(0);
    },

    /** The editor shows the file now, so the original is not read any more. */
    unload() {
        this.stream?.close();
        this.stream = null;
        video.pause();
        video.removeAttribute('src');
        video.load();
        video.hidden = true;
        $('playBtn').disabled = false;
        showPreviewMessage('');
    },

    /** The player could not show the file. Try the converted stream once. */
    fail(blocked = '') {
        if (!this.id) return;
        if (!this.stream && this.duration) {
            this.stream = new StreamSource(this.id, this.info);
            return;
        }
        this.stream?.close();
        video.hidden = true;
        $('playBtn').disabled = true;
        if (blocked) showBlocked(blocked);
        else showPreviewMessage('There is no preview for this file. You can still export it.');
    },

    toggle() {
        if ($('playBtn').disabled) return;
        if (this.edited) return this.edited.toggle();
        if (video.paused && this.finished) video.currentTime = 0;
        if (video.paused) video.play().catch(() => {}); // interrupted by a seek or a new file
        else video.pause();
    },

    /** The browser sometimes stops a moment before the end, and then never says "ended". */
    nearEnd() {
        return video.currentTime > 0 && video.currentTime >= this.duration - END_SECONDS;
    },

    /** Playback stopped, whatever the reason. */
    stopped() {
        if (!this.nearEnd()) return;
        this.finished = true;
        showTime(this.duration);
    },

    playing: () => !video.paused && !video.ended,

    pause() {
        video.pause();
        this.edited?.pause();
    },

    /** Where the shown picture is in the file, in seconds. */
    time() { return this.edited ? this.edited.sourceTime() : video.currentTime; },

    showPlaying(playing) {
        $('playIcon').setAttribute('d', playing ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M6 3.5v17L20.5 12z');
        $('playBtn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
        if (playing) compare.clear();
    },

    seek(time) {
        video.currentTime = Math.max(0, Math.min(time, this.duration - 0.05));
    },
};

/** Opening the sound device can take 2 seconds. Do it during the first import, not on the first play. */
let sound = null;
function wakeSound() {
    if (sound) return;
    sound = new AudioContext();
    sound.resume().catch(() => {});
    video.addEventListener('timeupdate', function ready() {
        if (video.paused || !video.currentTime) return;
        video.removeEventListener('timeupdate', ready);
        sound.close();
    });
}

function showPreviewMessage(text, link = '') {
    $('previewMessage').replaceChildren(text, link);
    $('previewMessage').hidden = !text;
}

/** A program of the app does not start. problem: see startProblem() in processes.js. */
const showBlocked = (problem) => showPreviewMessage(`${problem} `, el('a', { href: BLOCKED_HELP, target: '_blank', rel: 'noopener noreferrer', textContent: 'What to do' }));

function showTime(time) {
    const { duration } = player;
    $('timeNow').textContent = formatClock(time);
    $('timeTotal').textContent = `of ${formatClock(duration)}`;
    player.onTime(time);
}

video.addEventListener('error', () => { if (video.getAttribute('src')) player.fail(); });
video.addEventListener('loadedmetadata', () => {
    // A file can have a wrong length in its header. The player knows better.
    if (!player.stream && Number.isFinite(video.duration)) player.duration = video.duration;
    showTime(video.currentTime);
});
video.addEventListener('timeupdate', () => { if (!player.edited) showTime(player.finished ? player.duration : video.currentTime); });
video.addEventListener('pause', () => player.stopped());
video.addEventListener('seeking', () => { player.finished = false; });
video.addEventListener('waiting', () => {
    const at = video.currentTime;
    // Nothing more comes this close to the end. pause() also changes the button.
    if (player.nearEnd()) setTimeout(() => { if (!video.paused && !video.seeking && video.currentTime === at) video.pause(); }, 500);
});
for (const name of ['play', 'pause', 'ended', 'emptied']) {
    video.addEventListener(name, () => { if (!player.edited) player.showPlaying(player.playing()); });
}
video.addEventListener('seeking', () => compare.clear());
$('playBtn').addEventListener('click', () => player.toggle());

// ─── Before and after ───────────────────────────────────────────────
const compare = {
    running: null, // AbortController
    allowed: false,

    /** Show the button only when upscaling is on. A changed setting removes the old result. */
    update(allowed) {
        this.allowed = allowed;
        this.clear();
    },

    clear() {
        this.running?.abort();
        this.running = null;
        $('compareView').hidden = true;
        for (const id of ['beforeImg', 'afterImg']) $(id).removeAttribute('src');
        this.showStatus('');
    },

    showStatus(text) {
        $('compareStatus').textContent = text;
        $('compareStatus').hidden = !text;
        $('compareBtn').textContent = text ? 'Cancel' : 'Preview upscale';
        $('compareBar').hidden = !this.allowed || !$('compareView').hidden;
    },

    async start(options, name) {
        player.pause();
        const { file: { id }, seconds: at } = player.edited ? player.edited.shown() : { file: { id: player.id }, seconds: player.time() };
        const running = this.running = new AbortController();
        this.showStatus('Starting');
        try {
            const res = await request('/api/compare', { id, at, ...options }, running.signal);
            const result = await this.follow(res);
            const load = (img, side) => {
                img.src = `/api/compare/${id}/${side}?key=${encodeURIComponent(result.key)}`;
                return img.decode();
            };
            await Promise.all([load($('beforeImg'), 'before'), load($('afterImg'), 'after')]);
            if (running.signal.aborted) return;
            const size = ({ width, height }) => `${width} × ${height}`;
            $('beforeSize').textContent = size(result.from);
            $('afterName').textContent = name;
            $('afterSize').textContent = size(result.to);
            this.running = null;
            $('compareView').hidden = false;
            this.showStatus('');
            $('splitRange').focus({ focusVisible: false });
        } catch (err) {
            if (running.signal.aborted) return;
            this.clear();
            showError(`The preview did not work: ${err.message}`);
        }
    },

    /** Read progress lines until the result. */
    async follow(res) {
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let text = '';
        for (;;) {
            const { done, value } = await reader.read();
            if (done) throw new Error('it ended too early');
            const lines = (text + value).split('\n');
            text = lines.pop();
            for (const line of lines.map(JSON.parse)) {
                if (line.error) throw new Error(line.error);
                if (line.key) return line;
                this.showStatus(line.state === 'waiting' ? 'Waiting for the GPU' : `Upscaling ${line.progress}%`);
            }
        }
    },
};

$('splitRange').addEventListener('input', (e) => $('compareView').style.setProperty('--split', `${e.target.value}%`));
