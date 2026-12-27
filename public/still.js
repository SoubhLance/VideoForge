/**
 * still.js - A photo or another picture that the players can use like a video.
 *
 * It has only what cut-player.js and layer-player.js need of a <video>: a clock that runs, stops and can be set, and a callback for
 * every picture on the screen. They all show the same picture, so nothing is decoded again.
 */
class StillVideo extends EventTarget {
    static KEPT = 8;            // decoded pictures that stay, for clips of the same file and for going back
    static pictures = new Map(); // address → promise of the picture

    /** isOnBlack: what is not solid in the picture becomes black, as in the main video. */
    constructor(isOnBlack = false) {
        super();
        Object.assign(this, { isOnBlack, address: null, bitmap: null, seeking: false, paused: true, time: 0, since: 0, rate: 1, waiting: [] });
    }

    static async open(address, isOnBlack) {
        const res = await fetch(address);
        if (!res.ok) throw new Error('The picture could not be read.');
        const bitmap = await createImageBitmap(await res.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
        if (!isOnBlack) return this.likeFrame(bitmap);
        const pen = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { alpha: false });
        pen.drawImage(bitmap, 0, 0);
        bitmap.close();
        return this.likeFrame(pen.canvas.transferToImageBitmap());
    }

    /** The players use it like a VideoFrame. A real one would lose what is half solid. It is shown again and again, so close() does nothing. */
    static likeFrame(bitmap) {
        const { width: displayWidth, height: displayHeight } = bitmap;
        return Object.assign(bitmap, { displayWidth, displayHeight, close() {} });
    }

    static get(address, isOnBlack) {
        const key = `${isOnBlack} ${address}`;
        const found = this.pictures.get(key) || this.open(address, isOnBlack);
        this.pictures.delete(key);
        this.pictures.set(key, found); // the last one used is the last one to go
        found.catch(() => this.pictures.delete(key));
        if (this.pictures.size > this.KEPT) this.pictures.delete(this.pictures.keys().next().value);
        return found;
    }

    get readyState() { return this.bitmap ? 4 : 0; }
    get src() { return this.address || ''; }
    set src(address) {
        Object.assign(this, { address, bitmap: null });
        StillVideo.get(address, this.isOnBlack).then((bitmap) => {
            if (this.address !== address) return;
            this.bitmap = bitmap;
            this.dispatchEvent(new Event('loadedmetadata'));
        }, () => { if (this.address === address) this.dispatchEvent(new Event('error')); });
    }
    getAttribute(name) { return name === 'src' ? this.address : null; }
    removeAttribute() { Object.assign(this, { address: null, bitmap: null }); }
    load() {}
    remove() { this.pause(); }

    get currentTime() { return this.time + (this.paused ? 0 : (performance.now() - this.since) / 1000 * this.rate); }
    set currentTime(time) {
        Object.assign(this, { time, since: performance.now(), seeking: true });
        queueMicrotask(() => {
            this.seeking = false;
            this.dispatchEvent(new Event('seeked'));
        });
    }
    get playbackRate() { return this.rate; }
    set playbackRate(rate) { Object.assign(this, { time: this.currentTime, since: performance.now(), rate }); }

    play() {
        if (this.paused) Object.assign(this, { since: performance.now(), paused: false });
        this.follow();
        return Promise.resolve();
    }
    pause() { Object.assign(this, { time: this.currentTime, paused: true }); }

    requestVideoFrameCallback(callback) {
        this.waiting.push(callback);
        this.follow();
    }

    follow() {
        if (this.paused || this.asked || !this.waiting.length) return;
        this.asked = requestAnimationFrame((now) => {
            this.asked = null;
            if (this.paused) return;
            const times = { mediaTime: this.currentTime, expectedDisplayTime: now };
            for (const callback of this.waiting.splice(0)) callback(now, times);
            this.follow();
        });
    }

    /** The picture and its number now, see grab() in cut-player.js. */
    grab({ num, den }) {
        return { picture: this.bitmap, frame: Math.floor(this.currentTime * num / den + 1e-4) };
    }
}
