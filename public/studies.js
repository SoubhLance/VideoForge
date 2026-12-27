/**
 * studies.js - Fix faded colours and Steady look at a whole clip once. This does it for every clip that needs it, one
 * after the other, while the user goes on. Nothing is kept here: what is missing is read from the project, so a study
 * starts again by itself after undo, a crash or opening a project, and stops when nobody needs it any more.
 */
const studies = {
    running: null,       // { key, progress, stop: AbortController }
    failed: new Map(),   // key → why
    session: null,

    keyOf: ({ mediaId, kind, in: from, out }) => [mediaId, kind, from, out].join(),

    /** How it goes for an effect of a clip: { state: 'running', 'waiting' or 'error', progress, text }, or null if nothing is missing. */
    stateOf(mediaId, effect) {
        if (!VideoForgeEffects.waiting([{ ...effect, on: true }], VideoForgeProject.studiesOf(editor.project, mediaId)).length) return null;
        const key = this.keyOf({ mediaId, ...effect });
        if (this.running?.key === key) return { state: 'running', progress: this.running.progress };
        return this.failed.has(key) ? { state: 'error', text: this.failed.get(key) } : { state: 'waiting' };
    },

    /** Something changed: start what is missing, stop what is not. */
    update() {
        if (this.session !== editor.session) {
            this.session = editor.session;
            this.failed.clear();
            this.running?.stop.abort();
            this.running = null;
        }
        const wanted = editor.project && editor.ready ? VideoForgeProject.missingStudies(editor.project) : [];
        const keys = new Set(wanted.map(this.keyOf));
        for (const key of this.failed.keys()) if (!keys.has(key)) this.failed.delete(key);
        if (this.running && !keys.has(this.running.key)) {
            this.running.stop.abort();
            this.running = null;
        }
        if (this.running) return;
        const chosen = editor.chosen?.item;
        const isFirst = one => chosen?.mediaId === one.mediaId && chosen.effects?.some(({ kind, in: from }) => kind === one.kind && from === one.in);
        const next = wanted.filter(one => !this.failed.has(this.keyOf(one))).sort((a, b) => isFirst(b) - isFirst(a))[0];
        if (next) this.start(next);
    },

    async start({ mediaId, kind, in: from, out }) {
        const running = this.running = { key: this.keyOf({ mediaId, kind, in: from, out }), progress: 0, stop: new AbortController() };
        const { signal } = running.stop;
        try {
            const { id } = editor.files.find(file => file.mediaId === mediaId);
            const res = await request(`/api/edit/${id}/study`, { kind, in: from, out }, signal);
            const study = await this.follow(res, running);
            if (this.running !== running) return;
            this.running = null;
            editor.learn(mediaId, study);
        } catch (err) {
            if (this.running !== running) return; // stopped
            this.running = null;
            this.failed.set(running.key, err.message);
            editor.onChange();
        }
    },

    /** Read progress lines until the result. */
    async follow(res, running) {
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let text = '';
        for (;;) {
            const { done, value } = await reader.read();
            if (done) throw new Error('It ended too early.');
            const lines = (text + value).split('\n');
            text = lines.pop();
            for (const line of lines.filter(Boolean).map(JSON.parse)) {
                if (line.error) throw new Error(line.error);
                if (line.study) return line.study;
                running.progress = line.progress;
                if (this.running === running) clipEffects.renderStudy();
            }
        }
    },

    again(mediaId, effect) {
        this.failed.delete(this.keyOf({ mediaId, ...effect }));
        this.update();
        editor.onChange();
    },
};
