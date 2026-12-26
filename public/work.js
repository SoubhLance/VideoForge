/**
 * work.js - The project in the page: is it saved, the questions before it is lost, missing videos.
 *
 * Only the desktop app has project files. project-session.js reads and writes them, and it is the
 * only one that knows paths. In a browser, this only asks before an edit is thrown away.
 */
const work = (() => {
    const desktop = window.videoforge;
    const { isUnedited } = VideoForgeProject;
    let name = null;      // of the project file, or null
    let saved = null;     // what is in the file, as text
    let recovered = false; // or a video was located: not in any file yet
    let missing = null;   // { id, name } of the video that is not there
    let opening = false;  // nothing is compared until all of it is there
    let showing = Promise.resolve(); // while a project is opened. Until then nobody knows if it is saved.
    let saving = null;
    let sent = null;      // what the autosave knows

    /** Also there while the video of an opened project is still being checked. */
    const project = () => editor.saved || editor.project;
    const settings = () => Object.fromEntries(Object.keys(DEFAULTS).map(key => [key, options[key]]));
    const asText = () => JSON.stringify([project(), settings(), $('outputName').value]);
    const title = () => name || file?.name.replace(/\.[^.]+$/, '') || missing?.name || '';
    const hasWork = () => Boolean(project());

    /** A file that was only opened to convert it has nothing to save. */
    function isUnsaved() {
        if (!hasWork()) return false;
        if (recovered) return true;
        if (saved !== null) return asText() !== saved;
        return Boolean(editor.initial) && JSON.stringify(project().layers) !== JSON.stringify(editor.initial.layers);
    }

    const data = () => ({ project: project(), settings: settings(), outputName: $('outputName').value, files: file ? { [project().media[0].id]: file.id } : {} });

    /** Show the title, and tell the autosave. */
    function changed() {
        if (opening || editor.trimming || editor.moving) return; // a drag is one step
        const unsaved = isUnsaved();
        document.title = title() ? `${title()}${unsaved ? '*' : ''} - VideoForge` : 'VideoForge';
        if (!desktop) return;
        const text = unsaved ? asText() + (file?.id || '') : null;
        if (text === sent) return;
        sent = text;
        desktop.projectChanged(unsaved ? { name: title(), data: data() } : null).catch(err => console.error(err));
    }

    /** Finish a drag, and write the autosave now. */
    async function settle() {
        if (editor.trimming) editor.endTrim();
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
        showToast('Saved');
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
        const [media] = opened.project.media;
        const [video] = opened.videos;
        showPage('editor');
        clearWorkspace();
        opening = true;
        try {
            name = opened.name;
            options = { ...DEFAULTS, ...opened.settings };
            $('emptyView').hidden = true;
            showPreviewMessage(`Opening ${name || media.name}`);
            let reason = video.reason;
            if (video.file) {
                try {
                    await showVideo(video.file, opened.project, turn);
                } catch (err) {
                    reason = err.message;
                }
            }
            if (turn !== importing) return;
            if (reason) showMissing(media, opened.project, video.folder, reason);
            $('outputName').value = opened.outputName;
            settingsChanged();
            saved = opened.recovered ? null : asText();
            recovered = Boolean(opened.recovered);
        } finally {
            if (turn === importing) opening = false;
        }
        projectChanged();
        if (opened.older) showNote('An older copy was recovered', 'The newest copy of your work was damaged, so this is the one before it. Your last changes may be missing.');
        else if (video.changed && video.file) showToast('The video file changed since the project was saved. Please check your cuts.');
    }

    const showNote = (heading, text) => openDialog(heading, el('p', { textContent: text }));

    async function showVideo(imported, edit, turn) {
        const info = await getJson(`/api/probe/${imported.id}`);
        if (!info.video) throw new Error('This file has no picture.');
        if (turn !== importing) return;
        showImported(imported, info, edit);
    }

    // ─── Missing videos ─────────────────────────────────────────────
    function showMissing(media, edit, folder, reason) {
        missing = { id: media.id, name: media.name, folder };
        showPreviewMessage('');
        editor.openMissing(media.name, edit);
        $('emptyView').hidden = true;
        $('missingTitle').textContent = `${media.name} is missing`;
        $('missingText').textContent = `${reason} It was in ${folder}. Your cuts are safe.`;
        $('missingView').hidden = false;
    }

    async function locate() {
        const { id } = missing;
        const found = await desktop.locateVideo(id);
        if (!found || missing?.id !== id) return;
        if (found.error) return showError(found.error);
        try {
            const info = await getJson(`/api/probe/${found.id}`);
            if (!info.video) throw new Error('This file has no picture.');
            const before = editor.seconds(editor.video.frames);
            if (Math.abs(info.duration - before) > 0.5 && !await ask('Use this video?',
                `${found.originalName} is ${formatClock(info.duration)} long, but the video of the project was ${formatClock(before)}. Your cuts may not fit.`, 'Use it')) return;
            const edit = project();
            const outputName = $('outputName').value;
            missing = null;
            $('missingView').hidden = true;
            recovered = true; // its new place is not in the file yet
            opening = true;
            showImported(found, info, edit);
            $('outputName').value = outputName;
            opening = false;
            projectChanged();
        } catch (err) {
            showError(err.message);
        }
    }

    /** Why nothing can be exported, or an empty text. */
    function problem() {
        if (editor.state === 'missing') return 'The video is missing. Locate it first.';
        if (editor.saved && !isUnedited(editor.saved)) return 'Your cuts are not ready yet, because the video has to be checked first.';
        if (editor.outside.length) return 'A clip lies after the end of its video. Trim or delete it first.';
        return '';
    }

    /** The frames are not the ones that were saved. Every clip is still there. */
    editor.onNumbered = (change) => {
        if (!change) return;
        const { before, after, outside } = change;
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

    $('locateBtn').addEventListener('click', locate);
    $('outputName').addEventListener('input', changed);
    desktop?.onQuitQuestion(askToQuit);
    desktop?.onAutosaveProblem(showError);

    return { changed, save, canSave, leave, reset, isProject, open, choose: openChosen, problem, start, isUnsaved };
})();
