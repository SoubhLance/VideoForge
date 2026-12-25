/* player.js - Playback, timeline and the before/after picture. */

const video = $('video');
const TIMELINE_FRAMES = 12;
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
            if (!signal.aborted) player.fail(err.blocked);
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
    dragging: false,
    finished: false, // played to the end, so the next play starts from the beginning

    open(id, info) {
        this.close();
        wakeSound();
        Object.assign(this, { id, info, duration: Number(info.duration) || 0 });
        video.hidden = !info.video;
        if (info.preview === 'direct') video.src = `/api/stream/${id}`;
        else this.stream = new StreamSource(id, info);
        showPreviewMessage(info.video ? '' : 'This file has sound only.');
        $('playBtn').disabled = $('seekRange').disabled = false;
        $('playhead').hidden = false;
        showTime(0);
        showTicks([]);
    },

    close() {
        this.stream?.close();
        Object.assign(this, { id: null, info: null, stream: null, duration: 0, dragging: false, finished: false });
        video.pause();
        video.removeAttribute('src');
        video.load(); // ends the requests of the old file
        video.hidden = true;
        $('frames').replaceChildren();
        $('playBtn').disabled = $('seekRange').disabled = true;
        $('playhead').hidden = true;
        showPreviewMessage('');
        showTime(0);
        showTicks([]);
    },

    /** The player could not show the file. Try the converted stream once. */
    fail(blocked = false) {
        if (!this.id) return;
        if (!this.stream && this.duration) {
            this.stream = new StreamSource(this.id, this.info);
            return;
        }
        this.stream?.close();
        video.hidden = true;
        $('playBtn').disabled = $('seekRange').disabled = true;
        if (blocked) {
            showPreviewMessage('Windows may have blocked part of VideoForge. ',
                el('a', { href: BLOCKED_HELP, target: '_blank', rel: 'noopener noreferrer', textContent: 'What to do' }));
        } else showPreviewMessage('There is no preview for this file. You can still export it.');
    },

    toggle() {
        if ($('playBtn').disabled) return;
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

function showTime(time) {
    const { duration } = player;
    $('timeNow').textContent = formatClock(time);
    $('timeTotal').textContent = `of ${formatClock(duration)}`;
    $('playhead').style.left = `${duration ? 100 * time / duration : 0}%`;
    $('seekRange').value = duration ? time / duration : 0;
    $('seekRange').setAttribute('aria-valuetext', `${formatClock(time)} of ${formatClock(duration)}`);
}

video.addEventListener('error', () => { if (video.getAttribute('src')) player.fail(); });
video.addEventListener('loadedmetadata', () => {
    // A file can have a wrong length in its header. The player knows better.
    if (!player.stream && Number.isFinite(video.duration)) player.duration = video.duration;
    showTime(video.currentTime);
    showTicks(player.damage || []);
});
video.addEventListener('timeupdate', () => { if (!player.dragging) showTime(player.finished ? player.duration : video.currentTime); });
video.addEventListener('pause', () => player.stopped());
video.addEventListener('seeking', () => { player.finished = false; });
video.addEventListener('waiting', () => {
    const at = video.currentTime;
    // Nothing more comes this close to the end. pause() also changes the button.
    if (player.nearEnd()) setTimeout(() => { if (!video.paused && !video.seeking && video.currentTime === at) video.pause(); }, 500);
});
for (const name of ['play', 'pause', 'ended', 'emptied']) {
    video.addEventListener(name, () => {
        const playing = !video.paused && !video.ended;
        $('playIcon').setAttribute('d', playing ? 'M6 4h4v16H6zM14 4h4v16h-4z' : 'M6 3.5v17L20.5 12z');
        $('playBtn').setAttribute('aria-label', playing ? 'Pause' : 'Play');
    });
}
video.addEventListener('play', () => compare.clear());
video.addEventListener('seeking', () => compare.clear());
$('playBtn').addEventListener('click', () => player.toggle());
$('seekRange').addEventListener('input', (e) => {
    player.dragging = true;
    showTime(e.target.value * player.duration);
});
$('seekRange').addEventListener('change', (e) => {
    player.dragging = false;
    player.seek(e.target.value * player.duration);
});
$('seekRange').addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -5, ArrowDown: -5, ArrowRight: 5, ArrowUp: 5 }[e.key];
    if (!step) return;
    e.preventDefault();
    player.seek(video.currentTime + step);
});

// ─── Timeline ───────────────────────────────────────────────────────
/** One small picture after the other, and only after the video itself is on screen. */
video.addEventListener('loadeddata', async () => {
    const { id } = player;
    if (!id || !player.info.video || $('frames').childElementCount) return;
    const pictures = Array.from({ length: TIMELINE_FRAMES }, () => el('img', { alt: '' }));
    $('frames').replaceChildren(...pictures);
    for (const [i, picture] of pictures.entries()) {
        if (player.id !== id) return;
        await new Promise((resolve) => {
            picture.onload = resolve;
            picture.onerror = () => { picture.removeAttribute('src'); resolve(); };
            picture.src = `/api/frame/${id}/${i}`;
        });
    }
});

/** Times under the timeline, and the damaged parts an export has reported. */
function showTicks(damage) {
    player.damage = damage;
    const { duration } = player;
    const percent = (time) => 100 * time / duration;
    const tick = (at, className = '', text = formatClock(at)) => {
        const node = el('span', { textContent: text, className });
        node.style.left = `${percent(at)}%`;
        return node;
    };
    $('damage').replaceChildren(...(duration ? damage : []).map(({ from, to }) => {
        const node = el('div', { className: 'damage', title: `Damaged ${formatClock(from)} to ${formatClock(to)}` });
        node.style.left = `min(${percent(from)}%, 100% - 6px)`;
        node.style.width = `${percent(Math.min(to, duration) - from)}%`;
        return node;
    }));
    if (!duration) return $('ticks').replaceChildren();

    const ticks = [0, 0.25, 0.5, 0.75].map(part => tick(part * duration));
    ticks.push(tick(duration, 'tick-end'));
    ticks.at(-1).style.left = '';
    $('ticks').replaceChildren(...ticks);
    if (!damage.length) return;

    // One label for the longest part. It takes the place of the times it would cover.
    const { from, to } = damage.reduce((a, b) => (b.to - b.from > a.to - a.from ? b : a));
    const same = formatClock(from) === formatClock(to);
    const label = tick((from + to) / 2, 'tick-damage', `Damaged ${formatClock(from)}${same ? '' : ` to ${formatClock(to)}`}${damage.length > 1 ? `, and ${damage.length - 1} more` : ''}`);
    $('ticks').append(label);
    const line = $('ticks').getBoundingClientRect();
    const box = label.getBoundingClientRect();
    const moved = Math.max(0, line.left - box.left) - Math.max(0, box.right - line.right);
    label.style.marginLeft = `${moved}px`;
    for (const node of ticks) {
        const other = node.getBoundingClientRect();
        node.hidden = other.right > box.left + moved - 8 && other.left < box.right + moved + 8;
    }
}

window.addEventListener('resize', () => showTicks(player.damage || []));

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
        video.pause();
        const { id } = player;
        const running = this.running = new AbortController();
        this.showStatus('Starting');
        try {
            const res = await request('/api/compare', { id, at: video.currentTime, ...options }, running.signal);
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
