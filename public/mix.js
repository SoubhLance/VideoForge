/**
 * mix.js - Adds several sounds together, for the player and the export.
 *
 * One sound at normal volume comes out exactly as it went in. Only where the sum would be louder than
 * the loudest possible sample is it turned down: smoothly, a few milliseconds before the loud place,
 * and slowly back up after it. So nothing clips, however many sounds there are.
 */
const VideoForgeMix = (() => {
    const FULL = 32767; // the loudest sample of 16 bits
    const AHEAD = 0.005; // seconds to turn it down in
    const BACK = 0.15;   // about the time until it is as loud as before

    /**
     * sound: { volume, fadeIn, fadeOut, joinIn, joinOut: in seconds }, length: of the whole clip in samples.
     * The volume at a sample of the clip, 0 to 1. joinIn and joinOut are the joins with the clips beside it. There, the power of both
     * sounds together stays the same, so it is as loud as before and after. A fade to black dips between them.
     */
    const soft = (seconds, rate, n) => (seconds ? Math.sin(Math.PI / 2 * Math.max(0, Math.min(1, (n + 0.5) / (seconds * rate)))) : 1);
    function gainAt({ volume = 1, fadeIn = 0, fadeOut = 0, joinIn = 0, joinOut = 0 }, length, rate, n) {
        const up = fadeIn ? Math.min(1, n / (fadeIn * rate)) : 1;
        const down = fadeOut ? Math.min(1, (length - 1 - n) / (fadeOut * rate)) : 1;
        return volume * Math.max(0, up) * Math.max(0, down) * soft(joinIn, rate, n) * soft(joinOut, rate, length - 1 - n);
    }

    /** Add samples to a sum. at: where in the sum. first: the number of the first sample in its clip. All counts are for one channel. */
    function add(sum, samples, { channels, rate, at = 0, first = 0, length = Infinity, ...sound }) {
        const count = Math.min(samples.length / channels, sum.length / channels - at);
        const isSteady = !sound.fadeIn && !sound.fadeOut && !sound.joinIn && !sound.joinOut;
        const steady = sound.volume ?? 1;
        for (let i = 0, from = 0, to = at * channels; i < count; i++) {
            const gain = isSteady ? steady : gainAt(sound, length, rate, first + i);
            for (let c = 0; c < channels; c++) sum[to++] += samples[from++] * gain;
        }
    }

    /**
     * Keeps a sum below the limit. push(sum) gives back as many samples as it got, but they are `delay`
     * samples late, so it can look ahead. The first `delay` ones are silence, and end() gives the last ones.
     */
    function createLimiter({ channels, rate }) {
        const delay = Math.round(AHEAD * rate);
        const back = 1 - Math.exp(-1 / (BACK * rate));
        let waiting = new Float32Array(delay * channels);
        let level = 1;                             // goes down at once and up slowly
        const lowest = [];                         // [{ at, level }], rising: the first one is the lowest of the last samples
        const steps = new Float64Array(delay + 1).fill(1); // their average is the volume
        let sum = delay + 1;
        let quiet = delay * 2 + 2; // samples since something was turned down
        let n = 0;

        function push(input) {
            const all = new Float32Array(waiting.length + input.length);
            all.set(waiting);
            all.set(input, waiting.length);
            const out = all.subarray(0, input.length);
            for (let i = 0, from = waiting.length, to = 0; i < input.length / channels; i++, n++) {
                let peak = 0;
                for (let c = 0; c < channels; c++) peak = Math.max(peak, Math.abs(all[from++]));
                const wanted = peak > FULL + 1 ? FULL / peak : 1; // -32768 is a normal sample
                level = Math.min(wanted, level > 0.9999 ? 1 : level + (1 - level) * back);
                if (level < 1) quiet = 0;
                else if (quiet > 2 * delay + 1) { // nothing to do, which is nearly always
                    to += channels;
                    continue;
                } else quiet++;
                while (lowest.length && lowest.at(-1).level >= level) lowest.pop();
                lowest.push({ at: n, level });
                while (lowest[0].at < n - delay) lowest.shift();
                const slot = n % (delay + 1);
                sum += lowest[0].level - steps[slot];
                steps[slot] = lowest[0].level;
                const gain = Math.min(1, sum / (delay + 1));
                for (let c = 0; c < channels; c++) out[to++] *= gain;
                if (quiet > 2 * delay + 1) { // start again without any rounding error
                    steps.fill(1);
                    sum = delay + 1;
                    lowest.length = 0;
                }
            }
            waiting = all.slice(input.length);
            return out;
        }
        return { delay, push, end: () => push(new Float32Array(delay * channels)) };
    }

    /** Samples as 16 bits. */
    function toSamples(sum) {
        const out = new Int16Array(sum.length);
        for (let i = 0; i < sum.length; i++) out[i] = Math.max(-FULL - 1, Math.min(FULL, Math.round(sum[i])));
        return out;
    }

    return { add, gainAt, createLimiter, toSamples };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeMix;
