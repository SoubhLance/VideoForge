/**
 * work.js - The project in the page: is it saved, the questions before it is lost, missing videos.
 *
 * Only the desktop app has project files. project-session.js reads and writes them, and it is the
 * only one that knows paths. In a browser, this only asks before an edit is thrown away.
 */
const work = (() => {
    const desktop = window.videoforge;
    const { isUntouched, exportProblem, usedMedia } = VideoForgeProject;
    let name = null;      // of the project file, or null
    let saved = null;     // what is in the file, as text
    let recovered = false; // or a video was located: not in any file yet
    let missing = null;   // the file in the timeline that is not there
    let opening = false;  // nothing is compared until all of it is there
    let showing = Promise.resolve(); // while a project is opened. Until then nobody knows if it is saved.
    let saving = null;
    let sent = null;      // what the autosave knows

    /** Also there while the video of an opened project is still being checked. */
    const project = () => editor.saved || editor.project;
    const settings = () => Object.fromEntries(Object.keys(DEFAULTS).map(key => [key, options[key]]));
    /** What the user made. Files that nothing uses, and facts about files, are no work. */
    const asText = () => {
        const { layers, output: { pickedSize, pickedFps, ratio, picture } } = project();
        return JSON.stringify([layers, pickedSize, pickedFps, ratio, picture, settings(), $('outputName').value]);
    };
    const title = () => name || file?.name.replace(/\.[^.]+$/, '') || missing?.name || '';
    const hasWork = () => Boolean(project());

    /** A file that was only opened to convert it has nothing to save. */
    function isUnsaved() {
        if (!hasWork()) return false;
        if (recovered) return true;
        if (saved !== null) return asText() !== saved;
        return !isUntouched(project());
    }

    const data = () => ({
        project: VideoForgeProject.tidy(project()), settings: settings(), outputName: $('outputName').value,
        files: Object.fromEntries(editor.files.filter(({ id, mediaId }) => id && mediaId).map(({ id, mediaId }) => [mediaId, id])),
    });

    /** Show the title, and tell the autosave. */
    function changed() {
        if (opening || editor.trimming || editor.moving || editor.changing) return; // a drag is one step
        const unsaved = isUnsaved();
        document.title = title() ? `${title()}${unsaved ? '*' : ''} - VideoForge` : 'VideoForge';
        if (!desktop) return;
        const text = unsaved ? asText() + JSON.stringify([editor.files.map(({ id, mediaId }) => [id, mediaId]), project().studies?.length]) : null;
        if (text === sent) return;
        sent = text;
        desktop.projectChanged(unsaved ? { name: title(), data: data() } : null).catch(err => console.error(err));
    }

    /** Finish a drag, and write the autosave now. */
    async function settle() {
        if (editor.trimming) editor.endTrim();
        editor.endChange();
        editor.cropping?.done();
        changed();
        await desktop?.autosaveNow();
    }

    // ─── Save ───────────────────────────────────────────────────────
    function canSave() { return hasWork(); }

    /** Resolves to true if it is saved. */
    function save(how = {}) {
        saving ??= saveNow(how).finally(() => { saving = null; });
        return saving;
    }

    async function saveNow({ as = false }) {
        if (!hasWork()) {
            showToast(['waiting', 'running'].includes(editor.state) ? 'The video is still being checked. You can save it in a moment.' : 'Only a project with a video can be saved.');
            return false;
        }
        await settle();
        const text = asText();
        const request = { data: data(), as };
        let result = await desktop.saveProject(request);
        if (result.replace || result.changed) {
            const yes = result.replace ? await ask('Replace the file?', `${result.replace} is already there. Replace it with this project?`, 'Replace')
                : await ask('The file was changed', `Another program changed ${result.changed} since you opened it. Replace it with your version? With Save as you can keep both.`, 'Replace');
            if (!yes) return false;
            result = await desktop.saveProject({ ...request, confirmed: true });
        }
        if (result.cancelled) return false;
        if (result.error) {
            openDialog('The project was not saved', el('p', { textContent: `${result.error} Your work is still open.` }));
            return false;
        }
        name = result.name;
        saved = text;
        recovered = false;
        sent = null;
        changed();
        showToast(editor.listed.some(({ mediaId }) => !mediaId) ? 'Saved, without the files in Media that are still being checked' : 'Saved');
        return true;
    }

    // ─── Before work is lost ────────────────────────────────────────
    let leaving = null;

    /** Ask about unsaved work. Resolves to true if it may be closed now. */
    function leave() {
        leaving ??= (async () => {
            await showing;
            await settle();
            if (isUnsaved()) {
                if (!desktop) return ask('Discard your cuts?', 'The cuts of this video are not saved anywhere.', 'Discard');
                const answer = await choose('Save your work?', `${title()} has changes that are not saved.`, [
                    { label: 'Cancel', value: null }, { label: "Don't save", value: 'discard' }, { label: 'Save', value: 'save', main: true }]);
                if (!answer || (answer === 'save' && !await save())) return false;
            }
            await desktop?.closeProject();
            return true;
        })().finally(() => { leaving = null; });
        return leaving;
    }

    /** Asked when the app is closed. null: nothing is lost. Else a promise of true to quit. */
    function askToQuit(count) {
        if (editor.trimming) editor.endTrim();
        editor.endChange();
        editor.cropping?.done();
        const unsaved = isUnsaved();
        if (!unsaved && !count) return null;
        const exports = count === 1 ? 'An export is still running. If you quit now, it is cancelled and its unfinished file is deleted.'
            : `${count} exports are still running or waiting. If you quit now, they are cancelled and their unfinished files are deleted.`;
        if (!unsaved) return choose('Quit VideoForge?', exports, [{ label: 'Quit and cancel', value: true }, { label: 'Keep working', value: false, main: true }]).then(Boolean);
        return (async () => {
            await settle();
            const text = `${title()} has changes that are not saved.`;
            const answer = count
                ? await choose('Quit VideoForge?', el('div', {}, el('p', { textContent: text }), el('p', { textContent: exports })), [
                    { label: 'Keep working', value: null }, { label: 'Quit without saving', value: 'discard' }, { label: 'Save and quit', value: 'save', main: true }])
                : await choose('Save your work?', text, [
                    { label: 'Cancel', value: null }, { label: "Don't save", value: 'discard' }, { label: 'Save', value: 'save', main: true }]);
            if (!answer || (answer === 'save' && !await save())) return false;
            await desktop.closeProject();
            return true;
        })();
    }

    /** The workspace was cleared. */
    function reset() {
        name = saved = missing = sent = null;
        recovered = opening = false;
        $('missingView').hidden = true;
    }

    // ─── Open ───────────────────────────────────────────────────────
    const isProject = (fileName) => Boolean(desktop) && /\.vforge$/i.test(fileName);

    /** read: resolves to { ticket } of a file that was checked, { error } or null. */
    async function open(read) {
        const found = await read();
        if (!found) return;
        if (found.error) return void openDialog('The project cannot be opened', el('p', { textContent: `${found.name}: ${found.error}` }));
        if (!await leave()) return;
        await showWhenLoaded(desktop.loadProject(found.ticket));
    }

    const openChosen = () => open(() => desktop.chooseProject());

    function showWhenLoaded(loading) {
        showing = loading.then(show).catch(err => showError(err.message));
        return showing;
    }

    /** Show a project that was opened or recovered. */
    async function show(opened) {
        if (opened.error) return void openDialog('The project cannot be opened', el('p', { textContent: opened.error }));
        const turn = ++importing;
        showPage('editor');
        clearWorkspace();
        opening = true;
        try {
            name = opened.name;
            options = { ...DEFAULTS, ...opened.settings };
            $('emptyView').hidden = true;
            const [first] = usedMedia(opened.project);
            showPreviewMessage(`Opening ${name || first?.name || 'the project'}`);
            const files = await Promise.all(opened.project.media.map(media => fileFor(media, opened.videos.find(({ id }) => id === media.id))));
            if (turn !== importing) return;
            showPreviewMessage('');
            editor.openProject(opened.project, files);
            openMedia();
            if (editor.current?.info) player.open(editor.current.id, editor.current.info);
            projectChanged();
            showMissing();
            $('outputName').value = opened.outputName;
            settingsChanged();
            saved = opened.recovered ? null : asText();
            recovered = Boolean(opened.recovered);
        } finally {
            if (turn === importing) opening = false;
        }
        projectChanged();
        if (opened.older) showNote('An older copy was recovered', 'The newest copy of your work was damaged, so this is the one before it. Your last changes may be missing.');
        else {
            const changedFiles = opened.videos.filter(({ file, changed }) => file && changed);
            if (changedFiles.length) showToast(`${changedFiles.length === 1 ? 'A video file' : `${changedFiles.length} video files`} changed since the project was saved. Please check your cuts.`);
        }
    }

    const showNote = (heading, text) => openDialog(heading, el('p', { textContent: text }));

    /** Another kind of file cannot take the place of one. */
    function checkKind({ kind }, info) {
        if (kind === 'image' && !info.isImage) throw new Error('This file is not an image.');
        if (kind === 'video' && (!info.video || info.isImage)) throw new Error(info.isImage ? 'This is an image, not a video.' : 'This file has no picture.');
    }

    /** A file of the project, or what is known about it if it is not there. */
    async function fileFor(media, { file, reason, folder }) {
        const known = { mediaId: media.id, kind: media.kind, name: media.name, size: media.size, length: media.kind === 'image' ? 0 : media.duration / 1e6, folder };
        if (!file) return editor.makeFile(null, null, { ...known, state: 'missing', reason });
        try {
            const info = await getJson(`/api/probe/${file.id}`);
            checkKind(media, info);
            return editor.makeFile(file, info, { mediaId: media.id, folder, state: media.kind === 'sound' ? 'sound' : 'waiting' });
        } catch (err) {
            return editor.makeFile(null, null, { ...known, state: 'missing', reason: err.message });
        }
    }

    // ─── Missing videos ─────────────────────────────────────────────
    /** Ask for the first video in the timeline that is not there. The other ones are marked in Media. */
    function showMissing() {
        missing = editor.allUsed.find(({ state }) => state === 'missing') || null;
        $('missingView').hidden = !missing;
        if (!missing) return;
        $('emptyView').hidden = true;
        $('missingTitle').textContent = `${missing.name} is missing`;
        const more = editor.allUsed.filter(({ state }) => state === 'missing').length - 1;
        $('missingText').textContent = `${missing.reason} It was in ${missing.folder}. Your cuts are safe.${more ? ` ${more} more ${more === 1 ? 'file is' : 'files are'} missing.` : ''}`;
    }

    async function locate(file = missing) {
        const found = await desktop.locateVideo(file.mediaId);
        if (!found || !editor.files.includes(file) || file.state !== 'missing') return;
        if (found.error) return showError(found.error);
        try {
            const info = await getJson(`/api/probe/${found.id}`);
            const media = project().media.find(({ id }) => id === file.mediaId);
            checkKind(media, info);
            const before = media.duration / 1e6;
            if (media.kind !== 'image' && Math.abs(info.duration - before) > 0.5 && !await ask('Use this video?',
                `${found.originalName} is ${formatClock(info.duration)} long, but the video of the project was ${formatClock(before)}. Your cuts may not fit.`, 'Use it')) return;
            recovered = true; // its new place is not in the file yet
            if (media.kind === 'sound') file.state = 'sound';
            else file.state = 'waiting';
            file.copied = null;
            editor.located(file, found, info);
            if (editor.current === file && !player.edited) player.open(file.id, info);
            projectChanged();
            showMissing();
        } catch (err) {
            showError(err.message);
        }
    }

    /** Why nothing can be exported, or an empty text. */
    function problem() {
        if (editor.state === 'missing') return `${editor.deciding.name} is missing. Locate it first.`;
        if (editor.saved && !isUntouched(editor.saved)) return 'Your cuts are not ready yet, because the video has to be checked first.';
        if (editor.empty && editor.layered) return 'There is no main video any more. Add one from Media, then export.';
        if (!editor.project || editor.empty) return '';
        if (editor.joined && !editor.ready) return editor.error ? `${editor.deciding.name} cannot be cut: ${editor.error}` : `${editor.deciding.name} has to be checked first.`;
        if (editor.layered && !editor.ready) return editor.error ? `${editor.deciding.name} cannot be cut: ${editor.error}` : `${editor.deciding.name} has to be checked first.`;
        const sound = editor.layered && editor.allUsed.find(({ state, copied }) => state === 'sound' && copied !== 'ready');
        if (sound) return sound.copied === 'error' ? `The sound of ${sound.name} cannot be read. Remove it, or replace the file.` : `${sound.name} is still being read.`;
        return exportProblem(editor.project, editor.target) || '';
    }

    /** The frames are not the ones that were saved. Every clip is still there. */
    editor.onNumbered = (all) => {
        const changes = all.filter(({ before }) => before.frames !== VideoForgeProject.IMAGE.frames); // a photo of another size has no frames to check
        if (!changes.length) return;
        if (changes.length > 1) {
            const names = changes.map(({ name: video }) => video).join(', ');
            const after = changes.some(({ outside }) => outside) ? ' Clips that lie after the end of their video are marked. Trim or delete them before you export.' : '';
            return showNote('Please check your cuts', `These videos were numbered again: ${names}. Every clip was kept, but the cuts can be a little off.${after}`);
        }
        const [{ before, after, outside }] = changes;
        const end = outside ? ` ${outside === 1 ? 'One clip lies' : `${outside} clips lie`} after the new end and ${outside === 1 ? 'is' : 'are'} marked. Trim or delete ${outside === 1 ? 'it' : 'them'} before you export.` : '';
        const rate = (fps) => fps.split('/').reduce((a, b) => a / b);
        const count = ({ frames, fps }) => `${frames} frames${before.fps === after.fps ? '' : ` at ${Math.round(rate(fps) * 100) / 100} fps`}`;
        if (before.frames === after.frames && before.fps === after.fps) {
            showNote('The frames were numbered again', 'This project was made with another version of the frame numbering. The video was numbered again, its length is the same, and every clip was kept.');
        } else {
            showNote('Please check your cuts', `The video was numbered again and has another length now: ${count(after)} instead of ${count(before)}. Every clip was kept, but the cuts can be a little off.${end}`);
        }
    };

    // ─── After a crash ──────────────────────────────────────────────
    async function start() {
        if (!desktop) return;
        const { copies, damaged, parts } = await desktop.whatIsLeft();
        if (damaged) showError('A copy of unsaved work is damaged and cannot be recovered.');
        if (copies.length) await askRecover(copies);
        if (parts.length) await askParts(parts);
    }

    /** Recover or discard. Closing the question keeps everything for the next start. */
    async function askRecover(copies) {
        while (copies.length) {
            let chosen = copies[0];
            const list = el('div', { className: 'rows' }, ...copies.map((copy) => {
                const when = new Date(copy.savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
                const button = el('button', { type: 'button', className: 'choice' }, el('span', {}, el('b', { textContent: copy.name }),
                    el('small', { textContent: `${when}${copy.older ? ', an older copy because the newest is damaged' : ''}` })));
                button.setAttribute('aria-pressed', copy === chosen);
                button.addEventListener('click', () => {
                    chosen = copy;
                    for (const other of list.children) other.setAttribute('aria-pressed', other === button);
                });
                return button;
            }));
            const answer = await choose('Recover your work?', el('div', {}, el('p', { textContent: 'VideoForge was not closed properly. This work was not saved:' }), list),
                [{ label: 'Discard', value: 'discard' }, { label: 'Recover', value: 'recover', main: true }]);
            if (!answer) return;
            if (answer === 'recover') return await leave() && showWhenLoaded(desktop.recover(chosen.session));
            const sure = await choose('Discard this work?', `The unsaved changes in ${chosen.name} cannot be brought back after this.`,
                [{ label: 'Discard', value: true }, { label: 'Go back', value: false, main: true }]);
            if (!sure) continue;
            await desktop.discardRecovery(chosen.session);
            copies = copies.filter(copy => copy !== chosen);
        }
    }

    async function askParts(parts) {
        const list = el('div', { className: 'rows' }, ...parts.map(part => el('div', {}, el('b', { textContent: part.name }),
            el('div', { className: 'small', textContent: `${formatBytes(part.size)} in ${part.folder}` }))));
        const answer = await choose('Remove unfinished exports?', el('div', {}, el('p', { textContent: 'VideoForge was closed during an export. These files are not complete:' }), list),
            [{ label: 'Remove', value: 'remove' }, { label: 'Keep', value: 'keep', main: true }]);
        const ids = parts.map(({ id }) => id);
        if (answer === 'keep') await desktop.keepParts(ids);
        if (answer !== 'remove') return;
        const { removed, failed } = await desktop.removeParts(ids);
        if (failed.length) showError(`Could not remove ${failed.join(', ')}`);
        else showToast(removed === 1 ? 'The file was removed' : `${removed} files were removed`);
    }

    $('locateBtn').addEventListener('click', () => locate());
    $('outputName').addEventListener('input', changed);
    desktop?.onQuitQuestion(askToQuit);
    desktop?.onAutosaveProblem(showError);

    return { hasFile: () => Boolean(name), locate, showMissing, changed, save, canSave, leave, reset, isProject, open, choose: openChosen, problem, start, isUnsaved };
})();
