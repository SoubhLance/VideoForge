/* app.js - Import, export settings, queue, menus and dialogs. */

const FORMAT_NAMES = { mp4: 'MP4', mkv: 'MKV', mov: 'MOV', webm: 'WebM', avi: 'AVI', gif: 'GIF', mp3: 'MP3', flv: 'FLV', '3gp': '3GP', mpeg: 'MPEG', wav: 'WAV', aac: 'AAC', flac: 'FLAC' };
const MORE_FORMATS = ['flv', '3gp', 'mpeg', 'wav', 'aac', 'flac'];
const AUDIO_FORMATS = ['mp3', 'wav', 'aac', 'flac'];
const CPU_FORMATS = ['webm', 'mpeg']; // no GPU encoder for these
const MODEL_NAMES = { recommended: 'Recommended', animation: 'Animation', best: 'Best quality' };
const LOOK_NAMES = { natural: 'Natural', balanced: 'Balanced', sharp: 'Sharp' };
const LONG_EXPORT_SECONDS = 30 * 60;
const DEFAULTS = {
    format: 'mp4', scale: 'off', model: 'recommended', look: 'natural', deinterlace: false, noise: false,
    encoder: 'gpu', resolution: 'source', quality: 'medium', sharpen: false, frameRate: 'source',
};

let file = null;             // the file of the first clip, see editor.js. Null if there is none, or it is missing
let options = { ...DEFAULTS };
let page = 'editor';         // editor, queue, presets, history or settings
let ai = { checking: true, available: false, models: {} };

// ─── GPU status ─────────────────────────────────────────────────────
async function checkStatus() {
    try {
        ai = await getJson('/api/ai-status');
        if (ai.checking || ai.ffmpegFound === null || !ai.encoders) setTimeout(checkStatus, 300);
        if (ai.blocked?.ffmpeg) showBlocked(ai.blocked.ffmpeg);
        else if (ai.ffmpegFound === false) showPreviewMessage('FFmpeg was not found, so files cannot be opened or exported.');
    } catch (err) {
        ai = { checking: false, available: false, models: {}, warning: 'Could not check the GPU.' };
    }
    showStatus();
    settingsChanged();
}

/** "NVIDIA GeForce RTX 3050 Laptop GPU" is too long for the top bar. The status popup has the full name. */
const shortGpuName = (name) => name.replace(/NVIDIA |GeForce |\((R|TM)\)| Laptop GPU| Graphics/g, '').trim() || name;

/** Why "Fast" cannot be used, or an empty text. */
function noFastReason() {
    if (ai.encoders?.length !== 0) return '';
    if (!ai.gpus?.length) return 'No GPU encoder found';
    return ai.gpus.some(({ name }) => /nvidia/i.test(name)) ? 'Not working, try a new GPU driver' : 'Needs an NVIDIA GPU';
}

function showStatus() {
    const [text, state] = ai.blocked?.ffmpeg ? ['FFmpeg cannot start', 'bad'] : ai.blocked?.ai ? ['AI cannot start', 'bad']
        : ai.ffmpegFound === false ? ['FFmpeg not found', 'bad']
        : ai.checking ? ['Checking GPU', '']
        : ai.available ? [`${shortGpuName(ai.gpu.name)} ready`, 'ok']
        : ai.installed ? ['CPU ready, no GPU found', ''] : ['AI not installed', 'bad'];
    $('gpuText').textContent = text;
    $('gpuStatus').title = ai.gpu?.name || '';
    $('gpuStatus').querySelector('.dot').className = `dot ${state}`;
    refreshSettings();
}

const statusFacts = () => factList({
    'AI upscale': ai.checking ? 'Checking' : ai.available ? 'Ready' : 'Not available',
    GPU: ai.gpu?.name || (ai.checking ? '' : 'None found'),
    'GPU encoder': ai.encoders ? ai.encoders.join(', ') || `None, using the CPU. ${noFastReason()}.` : 'Checking',
    FFmpeg: ai.ffmpegFound === null ? 'Checking' : ai.blocked?.ffmpeg || (ai.ffmpegFound ? 'Ready' : 'Not found'),
    Note: ai.warning,
});

async function checkAgain() {
    try {
        await request('/api/ai-check', {});
    } catch (err) {
        showError(err.message);
    }
    checkStatus();
}

$('gpuStatus').addEventListener('click', () => {
    const again = el('button', { type: 'button', className: 'btn', textContent: 'Check again', disabled: ai.checking });
    again.addEventListener('click', () => { closePopup(true); checkAgain(); });
    openPopup($('gpuStatus'), el('div', { className: 'info' }, statusFacts(), again));
});

// ─── Import ─────────────────────────────────────────────────────────
// The desktop app opens the file where it is. A browser has to send a copy.
async function sendToServer(chosen) {
    const imported = await window.videoforge?.importFile(chosen);
    if (imported?.error) throw new Error(imported.error);
    if (imported) return imported;
    const form = new FormData();
    form.append('video', chosen);
    const res = await fetch('/api/upload', { method: 'POST', body: form });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'The file could not be copied.');
    return data;
}

let importing = 0; // a new number forgets the files that are still opening
let lastImport = Promise.resolve();

/** forLayer: it becomes a new layer as soon as it is ready. */
const importFile = (chosen, forLayer = false) => openFile(chosen.name, () => sendToServer(chosen), forLayer);
const importFiles = (list, forLayer) => { for (const chosen of list) importFile(chosen, forLayer); };

/** getFile makes the server ready for the file and returns { id, originalName, size, ext }. One file after the other. */
function openFile(title, getFile, forLayer = false) {
    const turn = importing;
    lastImport = lastImport.then(() => (turn === importing ? openNow(title, getFile, turn, forLayer) : null));
    return lastImport;
}

async function openNow(title, getFile, turn, forLayer) {
    const isFirst = !editor.files.length;
    if (isFirst) {
        showPage('editor');
        $('emptyView').hidden = true;
        showPreviewMessage(`Opening ${title}`);
    }
    try {
        const imported = await getFile();
        const info = await getJson(`/api/probe/${imported.id}`);
        if (turn !== importing) return;
        const added = editor.makeFile(imported, info, { forLayer });
        placeFile(added);
        if (!window.videoforge) saveToRecent(added);
    } catch (err) {
        if (turn !== importing) return;
        if (isFirst) clearWorkspace();
        showError(isFirst ? err.message : `${title}: ${err.message}`);
    }
}

/**
 * The first video goes to the timeline by itself, and the ones after it wait in Media. But someone who
 * converts one disc after the other never edits: the next one takes the place of one that is exported.
 */
function placeFile(added) {
    const { current } = editor;
    if (added.forLayer && editor.files.length) return void editor.addFile(added);
    if (!current && !editor.history) {
        editor.start(added);
        return openInPlayer(added);
    }
    const isDone = current && exported.has(current.id) && !work.hasFile() && editor.untouched;
    const isFirstVideo = editor.main?.state === 'sound';
    if (added.info.video && ((isDone && !added.info.isImage) || isFirstVideo)) {
        editor.replace(added);
        openInPlayer(added);
        if (isDone) showToast(`${added.name} is in the timeline now. ${current.name} stays in Media, under View.`, false, 6000);
        return;
    }
    editor.addFile(added);
    openMedia();
}

/** Play the original of a file, until its frames are counted. */
function openInPlayer(shown) {
    showPage('editor');
    player.open(shown.id, shown.info);
    $('outputName').value = shown.name.replace(/\.[^.]+$/, '');
    projectChanged();
}

function showFile() {
    const { info, name, ext, size } = file || {};
    const used = editor.joined ? editor.used.length : 1;
    $('fileName').hidden = !file || used > 1;
    $('fileFacts').textContent = '';
    if (!file) return;
    const kind = { '.dat': 'VCD', '.vob': 'DVD' }[ext] || ext.slice(1).toUpperCase();
    $('fileName').textContent = name;
    $('fileFacts').textContent = used > 1 ? `${editor.clips.length} clips from ${used} files`
        : [kind, info.isImage ? `${info.video.width} × ${info.video.height}` : info.video && `${info.video.fps} fps`, formatBytes(size)].filter(Boolean).join(', ');
}

function clearWorkspace() {
    file = null;
    work.reset();
    editor.close();
    player.close();
    compare.clear();
    view.open = false;
    panels.render();
    $('emptyView').hidden = false;
    $('outputName').value = '';
    $('fileInput').value = '';
    showRecent();
    settingsChanged();
}

let choosingLayer = false; // the chosen files become layers
const ALL_FILES = $('fileInput').accept;
const kindOfFile = (ext) => (['.mp3', '.wav', '.aac', '.flac'].includes(ext) ? 'sound' : ['.jpg', '.jpeg', '.png', '.webp', '.bmp'].includes(ext) ? 'image' : 'video');
function openFileDialog(accept, forLayer) {
    choosingLayer = forLayer;
    $('fileInput').accept = accept;
    $('fileInput').click();
}
const chooseFile = () => openFileDialog(ALL_FILES, false);
const chooseLayerFile = (kind) => openFileDialog(ALL_FILES.split(',').filter(ext => kindOfFile(ext) === kind).join(), true);
$('importBtn').addEventListener('click', chooseFile);
$('fileInput').addEventListener('change', () => {
    importFiles([...$('fileInput').files], choosingLayer);
    choosingLayer = false;
    $('fileInput').value = ''; // the same file can be chosen again
});
window.addEventListener('dragover', (e) => {
    e.preventDefault();
    if (e.dataTransfer.types.includes('Files')) $('preview').classList.add('dragging');
});
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('preview').classList.remove('dragging'); });
window.addEventListener('drop', (e) => {
    e.preventDefault();
    $('preview').classList.remove('dragging');
    const list = [...e.dataTransfer.files];
    const dropped = list.find(({ name }) => work.isProject(name));
    if (!list.length || document.querySelector('dialog[open]')) return; // a question comes first
    if (dropped) work.open(() => window.videoforge.readProject(dropped));
    else importFiles(list);
});

/** Seconds, from the counted frames if they are known. */
const lengthOf = ({ found, info, length = 0 }) => (info?.isImage ? 0 : found ? found.duration / 1e6 : Number(info?.duration) || length);

$('fileName').addEventListener('click', () => showFileInfo(file, $('fileName')));

function showFileInfo(file, anchor) {
    const { info, size } = file;
    const facts = {
        Container: info.container,
        Length: info.isImage ? '' : formatClock(lengthOf(file)),
        Size: formatBytes(size),
        Bitrate: info.bitrate === 'N/A' ? '' : `${info.bitrate} kbps`,
        Picture: info.isImage && `${info.video.width} × ${info.video.height}${info.video.pixelFormat && `, with ${info.video.pixelFormat}`}`,
        Video: info.video && !info.isImage && `${info.video.codecShort}, ${info.video.width} × ${info.video.height}, ${info.video.fps} fps, ${info.video.pixelFormat}`,
        Audio: info.audio && `${info.audio.codecShort}, ${info.audio.sampleRate} Hz, ${info.audio.channels} channels`,
    };
    const copy = el('button', { type: 'button', className: 'btn', textContent: 'Copy' });
    copy.addEventListener('click', () => {
        const lines = Object.entries(facts).filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`);
        copyText([`File: ${file.name}`, ...lines].join('\n'), 'File info copied');
        closePopup(true);
    });
    openPopup(anchor, el('div', { className: 'info' }, factList(facts), copy));
}

async function copyText(text, message) {
    try {
        await navigator.clipboard.writeText(text);
        showToast(message);
    } catch (err) {
        showError(`Could not copy: ${err.message}`);
    }
}

// ─── Export settings ────────────────────────────────────────────────
const isAudio = () => AUDIO_FORMATS.includes(options.format);
/** Audio files have no picture, and GIFs are always 480 pixels wide. */
const hasVideoOptions = () => !isAudio() && options.format !== 'gif' && file?.info.video !== null;
const usesCpu = () => CPU_FORMATS.includes(options.format) || options.encoder === 'cpu' || ai.encoders?.length === 0;
/** The chosen model, or another one if its files are not here. The choice stays, because it is saved. */
const modelInUse = () => (ai.available && !ai.models[options.model] ? Object.keys(MODEL_NAMES).find(name => ai.models[name]) : options.model);
const usesAI = () => options.scale !== 'off' && ai.available && hasVideoOptions();

function pressOne(group, attribute, value) {
    for (const button of $(group).querySelectorAll(`[data-${attribute}]`)) button.setAttribute('aria-pressed', button.dataset[attribute] === value);
}

/** Show the settings, and throw away results that belong to the old ones. */
function settingsChanged() {
    const videoOn = hasVideoOptions();
    const upscale = usesAI();
    pressOne('formats', 'format', options.format);
    const inMore = MORE_FORMATS.includes(options.format);
    $('moreFormats').textContent = inMore ? FORMAT_NAMES[options.format] : 'More';
    $('moreFormats').setAttribute('aria-pressed', inMore);

    $('aiGroup').disabled = !videoOn;
    pressOne('scales', 'scale', upscale || !videoOn ? options.scale : 'off');
    for (const button of $('scales').querySelectorAll('button')) button.disabled = button.dataset.scale !== 'off' && !ai.available;
    pressOne('models', 'model', modelInUse());
    $('models').classList.toggle('off', !upscale);
    for (const button of $('models').children) {
        const missing = ai.available && !ai.models[button.dataset.model];
        button.disabled = !ai.available || missing;
        button.title = missing ? 'The files of this model are not installed.' : '';
    }
    $('lookRow').hidden = !upscale || modelInUse() === 'animation';
    pressOne('looks', 'look', options.look);
    const note = aiNote();
    $('aiNote').textContent = note;
    $('aiNote').hidden = !note;

    $('cleanGroup').disabled = !videoOn;
    $('deinterlace').checked = options.deinterlace;
    $('noise').checked = options.noise;

    const cpuOnly = CPU_FORMATS.includes(options.format);
    const noFast = noFastReason();
    $('encoderGroup').disabled = !videoOn || cpuOnly;
    $('encoderGroup').title = cpuOnly ? `${FORMAT_NAMES[options.format]} is always made on the CPU.` : '';
    pressOne('encoders', 'encoder', usesCpu() ? 'cpu' : 'gpu');
    $('encoders').querySelector('[data-encoder="gpu"]').disabled = Boolean(noFast);
    $('gpuEncoderNote').textContent = noFast || 'Uses the GPU';

    for (const name of ['resolution', 'quality', 'sharpen', 'frameRate', 'customRate']) $(name).disabled = !videoOn;
    showRate();
    $('resolution').value = options.resolution;
    $('quality').value = options.quality;
    $('sharpen').checked = options.sharpen && !upscale;
    $('sharpen').disabled ||= upscale;
    $('sharpen').title = upscale ? 'Not used together with AI upscale.' : '';

    editor.setTarget(exportTarget());
    compare.update(Boolean(file) && upscale);
    showJoin();
    viewer.update(finalSize());
    showTimes();
    planEstimates();
    work.changed();
}

function aiNote() {
    if (options.format === 'gif') return 'GIFs are always 480 pixels wide, so AI upscale has no use.';
    if (!ai.checking && !ai.available) {
        const reason = ai.installed ? 'AI upscale needs a graphics card, and none that works was found.' : 'AI upscale is not installed.';
        return `${reason} Normal exports still work.`; // the details are in the status popup
    }
    if (!usesAI() || !file || options.resolution !== 'source') return '';
    // Limits of the GPU encoders, see encoders.js
    const factor = parseInt(options.scale, 10);
    const { width, height } = editor.joined || editor.framed ? finalSize() : { width: file.info.video.width * factor, height: file.info.video.height * factor };
    const side = Math.max(width, height);
    const limit = ['mp4', 'mkv', 'mov'].includes(options.format) ? 8192 : 4096;
    if (side <= limit || CPU_FORMATS.includes(options.format)) return '';
    return `The result is ${side} pixels long. That is too large for the GPU encoder, so the CPU has to do it, which is slow.`;
}

function setOption(name, value) {
    options[name] = value;
    settingsChanged();
}

for (const [group, name, key] of [['formats', 'format', 'format'], ['scales', 'scale', 'scale'], ['looks', 'look', 'look'], ['encoders', 'encoder', 'encoder']]) {
    $(group).addEventListener('click', (e) => {
        const button = e.target.closest(`[data-${name}]`);
        if (button) setOption(key, button.dataset[name]);
    });
}
$('models').addEventListener('click', (e) => {
    const button = e.target.closest('[data-model]');
    if (!button) return;
    if (options.scale === 'off') options.scale = '2x';
    setOption('model', button.dataset.model);
});
$('moreFormats').addEventListener('click', () => openMenu($('moreFormats'),
    MORE_FORMATS.map(format => ({ label: FORMAT_NAMES[format], checked: options.format === format, action: () => setOption('format', format) }))));
for (const name of ['deinterlace', 'noise', 'sharpen']) $(name).addEventListener('change', (e) => setOption(name, e.target.checked));
// ─── Frame rate ─────────────────────────────────────────────────────
const LISTED_RATES = [...$('frameRate').options].map(({ value, text }) => ({ value, text })).slice(1, -1);
const rateNumber = (fps) => Number(fps.split('/').reduce((a, b) => a / b).toFixed(3));
let customRate = null; // the options for which Custom was chosen, also if its number is in the list

/** The rate of the next export if it is another one than the timeline has, or null. */
function chosenRate() {
    const { frameRate } = options;
    return frameRate !== 'source' && hasVideoOptions() && !(editor.project && VideoForgeProject.isSameRate(frameRate, editor.project.output.fps)) ? frameRate : null;
}

/** What was typed, as a rate like 25/1, or null. */
function readRate(text) {
    const value = Number(text.trim().replace(',', '.'));
    const listed = LISTED_RATES.find(rate => rate.text === String(value));
    if (listed) return listed.value;
    const divide = (a, b) => (b ? divide(b, a % b) : a);
    const num = Math.round(value * 1000);
    const most = divide(num, 1000);
    const rate = `${num / most}/${1000 / most}`;
    return text.trim() && VideoForgeProject.isExportRate(rate) ? rate : null;
}

function showRate() {
    const isCustom = customRate === options || (options.frameRate !== 'source' && !LISTED_RATES.some(({ value }) => value === options.frameRate));
    $('frameRate').value = isCustom ? 'custom' : options.frameRate;
    $('customRateRow').hidden = !isCustom;
    const isTyping = document.activeElement === $('customRate');
    if (isCustom && !isTyping) $('customRate').value = rateNumber(options.frameRate);
    const isWrong = isCustom && isTyping && !readRate($('customRate').value);
    $('customRate').setAttribute('aria-invalid', isWrong);
    const rate = chosenRate();
    const isMore = rate && editor.used.some(one => one && !editor.isImage(one)) && editor.project && rateNumber(rate) > rateNumber(editor.project.output.fps);
    $('rateHint').textContent = isWrong ? 'Type a number from 1 to 120.' : isMore ? 'This does not make motion smoother.' : '';
    $('rateHint').hidden = !$('rateHint').textContent;
}
$('frameRate').addEventListener('change', () => {
    const { value } = $('frameRate');
    customRate = value === 'custom' ? options : null;
    if (value !== 'custom') return setOption('frameRate', value);
    if (options.frameRate === 'source') options.frameRate = editor.project && VideoForgeProject.isExportRate(editor.project.output.fps) ? editor.project.output.fps : '30/1';
    settingsChanged();
    $('customRate').focus();
    $('customRate').select();
});
$('customRate').addEventListener('input', () => {
    const rate = readRate($('customRate').value);
    if (rate) setOption('frameRate', rate);
    else showRate();
});
$('customRate').addEventListener('blur', showRate); // a number that cannot be used goes back to the last one

for (const name of ['resolution', 'quality']) $(name).addEventListener('change', (e) => setOption(name, e.target.value));

// In a small window the options open below the visible part
$('moreOptions').addEventListener('toggle', () => { if ($('moreOptions').open) $('moreOptions').scrollIntoView({ block: 'end' }); });

/** Animation is always sharp. */
const chosenLook = () => (modelInUse() === 'animation' ? 'sharp' : options.look);
const aiRequest = () => ({
    upscaleMode: options.scale, aiModel: modelInUse(), look: chosenLook(), deinterlace: options.deinterlace, denoise: options.noise, resolution: options.resolution,
});
const upscaleName = () => `${MODEL_NAMES[modelInUse()]} ${options.scale.replace('x', '×')}${modelInUse() === 'animation' ? '' : ` ${LOOK_NAMES[options.look]}`}`;

$('compareBtn').addEventListener('click', () => {
    if (compare.running) {
        compare.clear();
        planEstimates();
        return;
    }
    stopEstimates(); // they would keep the GPU busy
    const { width, height } = editor.joined || editor.framed ? finalSize() : {};
    const { file: shown, seconds, item, ...effects } = width ? editor.shown() : {};
    compare.start({ ...aiRequest(), ...(width ? { joinSize: `${width}x${height}`, picture: editor.project.output.picture, ...item, ...effects } : {}) }, upscaleName()).finally(planEstimates);
});

// ─── Time estimates ─────────────────────────────────────────────────
const estimates = new Map(); // key → seconds for one frame of the file, and its number of frames
let estimating = new AbortController();
let estimateTimer = null;

const estimateKey = (model, scale = options.scale) => [file.id, model, scale, options.deinterlace, options.noise].join();

function stopEstimates() {
    clearTimeout(estimateTimer);
    estimating.abort();
}

/** Time a few frames with each model: the chosen one first, the slowest one last. Waits until the settings are quiet. */
function planEstimates() {
    stopEstimates();
    if (!file || !usesAI() || compare.running) return;
    const { signal } = estimating = new AbortController();
    estimateTimer = setTimeout(async () => {
        const models = Object.keys(MODEL_NAMES).filter(name => ai.models[name]).map(name => [name]);
        for (const [model, scale] of [[modelInUse()], ...(hasMoreRoom() ? [[modelInUse(), '4x']] : []), ...models]) {
            if (estimates.has(estimateKey(model, scale))) continue;
            try {
                if (await estimate(model, signal, scale) === null) return; // an AI export is running, see endExport
            } catch (err) {
                if (!signal.aborted) console.warn(`No estimate for ${model}: ${err.message}`);
            }
            if (signal.aborted) return;
            showTimes();
        }
    }, 600);
}

let measuring = null; // { key, result } of the measurement that runs now

/** Seconds, or null if the GPU is busy with an export. */
async function estimate(model, signal, scale = options.scale) {
    const key = estimateKey(model, scale);
    if (!estimates.has(key)) { // always for the whole file. secondsFor() counts only what is kept.
        const result = getJson('/api/ai-estimate', { id: file.id, ...aiRequest(), aiModel: model, upscaleMode: scale }, signal);
        measuring = { key, result };
        const data = await result;
        if (data.busy) return null;
        estimates.set(key, data);
    }
    return secondsFor(model, scale);
}

/** The time for the frames that are kept, or undefined if it was not measured yet. */
function secondsFor(model, scale = options.scale) {
    const measured = estimates.get(estimateKey(model, scale));
    if (!measured) return undefined;
    if (!editor.project) return measured.seconds;
    // The time depends on the number of pixels. Clips that are large enough need no AI.
    const { output, media } = editor.project;
    const size = VideoForgeProject.frameSize(editor.project, { ...exportTarget(), scale: parseInt(scale, 10) });
    const pixels = ({ width, height }) => width * height;
    const first = media.find(({ id }) => id === file.mediaId);
    const layers = VideoForgeProject.smallLayers(editor.project, size).reduce((sum, { media: source, frames, share }) => sum + frames * share * pixels(source) / pixels(first), 0);
    if (!editor.joined) {
        const main = VideoForgeProject.keptParts(editor.project).reduce((sum, part) => sum + VideoForgeProject.picturesIn(first, part.out - part.in) * VideoForgeProject.shareOf(first, part), 0);
        return measured.seconds * (main + layers) / measured.frames;
    }
    const work = VideoForgeProject.keptParts(editor.project).reduce((sum, part) => {
        const source = media.find(({ id }) => id === part.mediaId);
        const seen = VideoForgeProject.seen(source, part);
        const fit = VideoForgeProject.place(size, seen, output.picture);
        const isLarge = seen.displayWidth >= fit.width && seen.displayHeight >= fit.height;
        return sum + (isLarge ? 0 : VideoForgeProject.picturesIn(source, part.out - part.in) * pixels(source) * VideoForgeProject.shareOf(source, part));
    }, 0);
    return measured.seconds / measured.frames * (work / pixels(first) + layers);
}

/** What decides the size, see frameSize() in project.js. null: only the sound is exported. A GIF has no resolution. */
const exportTarget = () => (isAudio() ? null : { resolution: options.format === 'gif' ? 'source' : options.resolution, scale: usesAI() ? parseInt(options.scale, 10) : 1 });

/** Width and height of the exported picture, or null. */
function finalSize(project = editor.project) {
    if (!project || editor.empty || isAudio()) return null;
    const size = VideoForgeProject.frameSize(project, exportTarget());
    return options.format === 'gif' ? { width: 480, height: 2 * Math.round(240 * size.height / size.width) } : size;
}

/** Is the chosen resolution larger than the result of 2x? Then 4x gives a sharper picture. */
function hasMoreRoom() {
    if (!usesAI() || !file || options.scale !== '2x' || options.resolution === 'source') return false;
    if (editor.framed) {
        const [source] = VideoForgeProject.shapes(editor.project);
        return VideoForgeProject.place(finalSize(), source, editor.project.output.picture).width > source.displayWidth * 2;
    }
    const size = editor.joined ? editor.project.output : file.info.video?.square;
    if (!size) return false;
    const [width, height] = options.resolution.split('x').map(Number);
    return Math.min(width, height * size.width / size.height) > size.width * 2;
}

function showTimes() {
    const show = Boolean(file) && usesAI();
    $('scaleHint').hidden = !hasMoreRoom();
    if (hasMoreRoom()) {
        const seconds = secondsFor(modelInUse(), '4x');
        $('scaleHint').textContent = `4× gives more detail here, ${seconds === undefined ? 'estimating' : seconds < 60 ? 'under 1 min' : `about ${formatEstimate(seconds)}`}`;
    }
    for (const button of $('models').children) {
        const seconds = show ? secondsFor(button.dataset.model) : undefined;
        const time = button.querySelector('.model-time');
        time.textContent = seconds !== undefined ? formatEstimate(seconds) : show && !button.disabled ? 'Estimating' : '';
        time.classList.toggle('waiting', seconds === undefined);
    }
    if (starting) return;
    const seconds = show ? secondsFor(modelInUse()) : undefined;
    const length = file && editor.project && !editor.empty ? ` ${formatClock(editor.seconds(editor.frames))}` : '';
    $('exportBtn').textContent = `Export${length}${seconds === undefined ? '' : `, ${seconds < 60 ? '' : 'about '}${formatEstimate(seconds)}`}`;
    $('exportBtn').disabled = !file || editor.empty || Boolean(work.problem());
    $('exportBtn').title = work.problem();
    for (const key of ['textContent', 'disabled', 'title']) $('smallExport')[key] = $('exportBtn')[key];
}

/** The length changed, or the frames were counted, or another file is the first one. */
function projectChanged() {
    const { current } = editor;
    const next = current?.info && current.id ? current : null;
    if (current || !editor.history) {
        const isOther = next !== file;
        file = next;
        if (isOther) settingsChanged(); // some of them depend on the file
    }
    showFile();
    showRate();
    showJoin();
    viewer.update(finalSize());
    media.render();
    const note = work.problem() || (editor.edited ? cutText() : '');
    $('cutNote').hidden = !note;
    $('cutNote').textContent = $('cutNote').title = note;
    showTimes();
    work.changed();
}

function cutText() {
    if (editor.layered && VideoForgeProject.isLayered(editor.project)) return `${editor.project.layers.length} layers${editor.joined ? `, joined from ${editor.used.length} files` : ''}`;
    if (editor.joined) return `${editor.clips.length} clips joined from ${editor.used.length} files`;
    if (editor.isImage(editor.used[0])) return editor.untouched ? '' : `${editor.clips.length} ${editor.clips.length === 1 ? 'clip' : 'clips'} of an image`;
    const whole = editor.used[0].found.frames;
    const cut = whole - editor.frames;
    if (!cut) return 'Clips moved, nothing cut out';
    const seconds = editor.seconds(cut);
    return `${seconds < 1 ? `${cut} ${cut === 1 ? 'frame' : 'frames'}` : formatClock(seconds)} cut out of ${formatClock(editor.seconds(whole))}`;
}

// ─── Clips that differ ──────────────────────────────────────────────
const rateText = (fps) => `${Number((fps.split('/').reduce((a, b) => a / b)).toFixed(2))} fps`;
const sizeName = (size) => size.replace('x', ' × ');

/** What an export makes of clips with another size, rate or sound. One line while they differ, and more under Details. */
function showJoin() {
    const found = editor.joined ? VideoForgeProject.differences(editor.project) : null;
    $('joinNote').hidden = !found;
    if (!found) return;
    const { rates, lostSound, larger, first } = found;
    const { fps, width, height, picture } = editor.project.output;
    const size = finalSize();
    const whole = size && VideoForgeProject.frameSize(editor.project, exportTarget());
    const isReshaped = Boolean(size) && VideoForgeProject.shapes(editor.project).some((source) => {
        const at = VideoForgeProject.place(whole, source);
        return at.width < whole.width || at.height < whole.height;
    });
    const result = isAudio() ? '' : options.format === 'gif' ? '480 pixels wide at 10 fps' : `${size.width} × ${size.height} at ${rateText(chosenRate() || fps)}`;
    const toStereo = lostSound && options.format !== 'gif';
    $('joinNote').hidden = !result && !toStereo;
    $('joinLine').textContent = result ? `Export: ${result}` : 'Surround sound becomes stereo';
    $('joinMore').hidden = !result;
    $('joinDetails').hidden = !result || $('joinMore').getAttribute('aria-expanded') !== 'true';
    $('joinText').textContent = [
        'The clips differ, so all get this size and frame rate.',
        isReshaped && `Clips with another shape ${{ fit: 'get black bars', fill: 'lose their edges', stretch: 'are stretched' }[picture]}.`,
        `${usesAI() ? 'Look and Clean up are' : 'Clean up is'} the same for all.`,
        toStereo && 'Surround sound becomes stereo.',
    ].filter(Boolean).join(' ');
    // A fixed resolution decides the size, so there is nothing to choose
    const choice = options.resolution === 'source' && result ? larger || first : null;
    $('joinSize').hidden = !choice;
    $('joinSizeText').textContent = larger ? `A clip is larger than ${width} × ${height}.` : 'You chose the larger size.';
    $('joinSizeBtn').textContent = choice ? `Use ${sizeName(choice)}` : '';
    $('joinSizeBtn').value = choice === first && !larger ? '' : choice || '';
    $('joinRateRow').hidden = rates.length < 2 || Boolean(chosenRate()) || !result || options.format === 'gif';
    $('joinRate').replaceChildren(...rates.map(rate => el('option', { value: rate, textContent: rateText(rate) })));
    $('joinRate').value = fps;
}
$('joinMore').addEventListener('click', () => {
    $('joinMore').setAttribute('aria-expanded', $('joinDetails').hidden);
    showJoin();
});
$('joinSizeBtn').addEventListener('click', () => {
    const before = document.activeElement === $('joinSizeBtn');
    editor.pick({ pickedSize: $('joinSizeBtn').value });
    if (before && !$('joinSize').hidden) $('joinSizeBtn').focus();
});
$('joinRate').addEventListener('change', () => editor.pick({ pickedFps: $('joinRate').value }));

// ─── Start an export ────────────────────────────────────────────────
let starting = false;
const exported = new Set(); // ids of files whose export was started

function exportRequest() {
    const upscale = usesAI();
    const filters = hasVideoOptions() && !upscale ? { noise: options.noise, sharpen: options.sharpen } : {};
    return {
        id: file.id,
        newJob: true,
        format: options.format,
        outputName: $('outputName').value.trim() || file.name.replace(/\.[^.]+$/, ''),
        resolution: options.resolution,
        quality: options.quality,
        encoder: usesCpu() ? 'cpu' : 'gpu',
        deinterlace: options.deinterlace,
        // Without any cut, the export is the one of a file that was never edited
        frameRate: chosenRate() || 'source',
        ...(editor.edited || editor.framed || chosenRate() ? { project: VideoForgeProject.tidy(editor.project) } : {}),
        ...(editor.joined || (editor.edited && editor.layered) ? { files: Object.fromEntries(editor.allUsed.map(({ mediaId, id }) => [mediaId, id])) } : {}),
        ...(upscale
            ? { upscale: true, aiUpscale: true, ...aiRequest() }
            : { upscale: Boolean(filters.noise || filters.sharpen), upscaleMode: filters.noise ? 'denoise' : 'sharpen', sharpen: Boolean(filters.sharpen) }),
    };
}

/** Layers can go on after the end of the main video. That is allowed, but nobody should be surprised. */
async function acceptPastEnd() {
    if (!editor.project || !editor.edited) return true;
    const { project } = editor;
    const heard = VideoForgeProject.pastEnd(project).filter(({ layer, item, media }) => (isAudio() ? !layer.muted && item.volume > 0 && media.hasSound : !(layer.hidden && layer.muted)));
    if (!heard.length) return true;
    const names = [...new Set(heard.map(({ layer }) => layer.name))];
    const list = names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
    return ask('Export only up to the end of the main video?', `The main video ends at ${formatClock(editor.seconds(editor.frames))}. ${names.length === 1 ? 'This layer goes' : 'These layers go'} on after that, and the rest is not exported: ${list}.`, 'Export');
}

async function startExport() {
    if (!file || starting || editor.empty) return;
    if (work.problem()) return showError(work.problem());
    if (chosenRate() && !editor.project) return showError('The frame rate can only be changed when the timeline is ready. Wait for it, or choose Same as video.');
    if (editor.trimming) editor.endTrim();
    editor.endChange();
    editor.cropping?.done();
    if (!await acceptPastEnd() || starting) return;
    starting = true;
    $('exportBtn').disabled = $('smallExport').disabled = true;
    const body = exportRequest();
    const encoder = usesCpu() ? 'CPU' : 'GPU';
    const job = {
        body, fileId: file.id, sourceSize: editor.joined || editor.layered ? editor.allUsed.reduce((sum, { size }) => sum + size, 0) : file.size,
        what: [usesAI() ? upscaleName() : 'Convert only', FORMAT_NAMES[options.format], hasVideoOptions() && encoder, chosenRate() && `${rateNumber(chosenRate())} fps`, editor.target && editor.project?.output.ratio !== 'original' && editor.project?.output.ratio, editor.target && editor.project && VideoForgeProject.isCropped(editor.project) && 'cropped', editor.edited && `${editor.joined ? `joined from ${editor.used.length} files,` : 'cut to'} ${formatClock(editor.seconds(editor.frames))}`].filter(Boolean).join(', '),
    };
    try {
        if (usesAI() && !await confirmTime(job)) return;
        await sendExport(job);
        if (!['editor', 'queue'].includes(page) || (page === 'editor' && !panels.isVisible('queue'))) showToast('Added to the queue');
    } catch (err) {
        showError(err.message);
    } finally {
        starting = false;
        showTimes();
        planEstimates();
    }
}

/**
 * Texts, shapes and drawings are drawn here, in the size that the server asks for, and with the same code as in the player. Then the
 * export does not need the page any more. Throws if a font is missing.
 */
async function drawTexts(project, { frame, ids }) {
    const texts = {};
    for (const id of ids) {
        const { item } = VideoForgeProject.find(project, id);
        await VideoForgeText.load(item);
        const drawn = VideoForgeText.draw(item, frame);
        if (!drawn) {
            texts[id] = null; // it lies outside
            continue;
        }
        const { canvas: { width, height }, left, top } = drawn;
        const pixels = drawn.canvas.getContext('2d').getImageData(0, 0, width, height).data;
        const data = await new Response(new Blob([pixels]).stream().pipeThrough(new CompressionStream('gzip'))).blob();
        const place = new URLSearchParams({ left, top, width, height, frameWidth: frame.width, frameHeight: frame.height });
        const res = await fetch(`/api/texts?${place}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data });
        const answer = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(answer.error || 'A text or a shape could not be drawn for the export.');
        texts[id] = answer.id;
    }
    return texts;
}

async function sendExport(job) {
    let answer = await getJson('/api/convert', job.body);
    if (answer.draw) answer = await getJson('/api/convert', { ...job.body, texts: await drawTexts(job.body.project, answer.draw) });
    if (!answer.id) throw new Error('The texts and shapes could not be drawn for the export. Please try again.');
    const { id, outputFileName } = answer;
    exported.add(job.fileId);
    addJobRow(id, { ...job, name: outputFileName });
}

/** Ask before a long export. Returns false if the user says no. Can change the model of the job. */
async function confirmTime(job) {
    $('exportBtn').textContent = $('smallExport').textContent = 'Estimating the time';
    // Do not start again if the chosen model is being measured right now
    if (measuring?.key === estimateKey(modelInUse())) await measuring.result.catch(() => {});
    stopEstimates();
    const seconds = await estimate(modelInUse(), AbortSignal.timeout(120000));
    if (seconds === null) {
        return ask('Add to the queue', 'Another AI export is running, so the time cannot be measured now. Add this one to the queue anyway?', 'Add to queue');
    }
    if (seconds <= LONG_EXPORT_SECONDS) return true;
    const model = await askLongExport(seconds);
    if (model && model !== modelInUse()) {
        setOption('model', model);
        job.body.aiModel = model;
        job.what = [upscaleName(), ...job.what.split(', ').slice(1)].join(', ');
    }
    return Boolean(model);
}

/** Show the time of the chosen model and of the next faster one. Resolves to a model, or to null. */
function askLongExport(seconds) {
    const chosen = modelInUse();
    const faster = { best: 'recommended', recommended: 'animation' }[chosen];
    let model = chosen;
    return new Promise((resolve) => {
        const list = el('div', { className: 'rows' });
        const add = (name, time) => {
            const about = $('models').querySelector(`[data-model="${name}"] small`).textContent;
            const button = el('button', { type: 'button', className: 'choice' },
                el('span', {}, el('b', { textContent: MODEL_NAMES[name] }), el('small', { textContent: about })),
                el('b', { className: 'num model-time', textContent: `about ${formatEstimate(time)}` }));
            button.setAttribute('aria-pressed', name === model);
            button.addEventListener('click', () => {
                model = name;
                for (const other of list.children) other.setAttribute('aria-pressed', other === button);
            });
            list.append(button);
        };
        add(chosen, seconds);
        const search = new AbortController();
        const note = el('p', { textContent: 'Measuring a faster model' });
        if (faster && ai.models[faster]) {
            estimate(faster, search.signal).then((time) => { if (time !== null && time < seconds) add(faster, time); }, () => {}).finally(() => note.remove());
        } else note.remove();
        openDialog('This export takes long', el('div', {}, el('p', { textContent: 'You can keep using VideoForge while it runs, and cancel it at any time.' }), list, note), {
            buttons: [{ label: 'Cancel' }, { label: 'Start export', main: true, action: () => resolve(model) }],
            onClose: () => { search.abort(); resolve(null); },
        });
    });
}

$('exportBtn').addEventListener('click', startExport);

// ─── Queue ──────────────────────────────────────────────────────────
const rows = new Map(); // id → { row, job, active }
let pollTimer = null;
let failedPolls = 0;

function addJobRow(id, job) {
    const row = $('jobTemplate').content.firstElementChild.cloneNode(true);
    row.querySelector('.job-title').textContent = row.querySelector('.job-title').title = job.name;
    row.querySelector('.job-what').textContent = job.what;
    row.querySelector('.job-status').textContent = 'Waiting';
    row.querySelector('.job-bar').setAttribute('aria-label', job.name);
    rows.set(id, { row, job, active: true });
    setButtons(row, [['Cancel', (button) => cancelExport(id, button)]]);
    $('queueList').append(row);
    $('queueEmpty').hidden = true;
    row.scrollIntoView({ block: 'nearest' });
    poll(0);
}

function setButtons(row, buttons) {
    row.querySelector('.job-buttons').replaceChildren(...buttons.map(([label, action]) => {
        const button = el('button', { type: 'button', className: 'btn', textContent: label });
        button.addEventListener('click', () => action(button));
        return button;
    }));
}

function removeRow(id) {
    rows.get(id)?.row.remove();
    rows.delete(id);
    $('queueEmpty').hidden = rows.size > 0;
}

function removeEndedRows() {
    for (const [id, { active }] of rows) if (!active) removeRow(id);
}

async function cancelExport(id, button) {
    button.disabled = true;
    try {
        const res = await fetch(`/api/cancel/${id}`, { method: 'POST' });
        // 409: it ended just before the click, and the next poll shows the result
        if (!res.ok && res.status !== 409) throw new Error((await res.json()).error);
        poll(0);
    } catch (err) {
        button.disabled = false;
        showError(`Could not cancel: ${err.message}`);
    }
}

function poll(delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
        try {
            const states = await getJson('/api/jobs');
            failedPolls = 0;
            for (const [id, entry] of rows) {
                if (entry.active) showJob(id, entry, states[id] || { status: 'error', error: 'This export is no longer known.' });
            }
        } catch (err) {
            if (++failedPolls === 5) showError('Lost the connection to the server. Trying again.');
        }
        if ([...rows.values()].some(entry => entry.active)) poll(500);
    }, delay);
}

function showJob(id, entry, data) {
    if (data.status !== 'queued' && data.status !== 'converting') return endExport(id, entry, data);
    const { row } = entry;
    const status = row.querySelector('.job-status');
    row.querySelector('.job-bar').setAttribute('aria-valuenow', data.progress);
    row.querySelector('.job-bar div').style.width = `${data.progress}%`;
    if (data.status === 'queued') status.textContent = 'Waiting';
    else if (data.speed && data.eta !== null) status.textContent = `${data.speed}, ${data.eta < 60 ? `${data.eta} s` : formatEstimate(data.eta)} left`;
    else status.textContent = data.stage;
    status.title = [data.stage, `${data.progress}%`, data.encoder, `running for ${formatClock(data.elapsed)}`].filter(Boolean).join(', ');
}

function endExport(id, entry, data) {
    const { row, job } = entry;
    const status = row.querySelector('.job-status');
    const note = row.querySelector('.job-note');
    entry.active = false;
    row.classList.add('ended');
    status.title = '';

    if (data.status === 'done') {
        endedNow.add(id);
        saveToHistory(id, data, job.body.format);
        row.querySelector('.job-title').textContent = row.querySelector('.job-title').title = data.outputFileName;
        const video = data.outputInfo?.video;
        status.textContent = [`Done in ${formatClock(Number(data.conversionTime))}`, data.encoder, `${formatBytes(job.sourceSize)} to ${formatBytes(data.outputSize)}`].filter(Boolean).join(', ');
        status.title = [video && `${video.width} × ${video.height}`, data.outputInfo && formatClock(data.outputInfo.duration), data.outputPath].filter(Boolean).join(', ');
        note.textContent = [data.damaged.length && `Damaged in the source: ${formatDamage(data.damaged)}`, data.warning].filter(Boolean).join('. ');
        note.hidden = !note.textContent;
        setButtons(row, window.videoforge
            ? [['Open file', () => openExport(id)], ['Show in folder', () => window.videoforge.showExport(id)]]
            : [['Download', () => { location.href = `/api/download/${id}`; }]]);
        if (job.fileId === file?.id && data.damaged.length && !job.body.project) {
            timeline.damage = data.damaged;
            timeline.plan();
        }
    } else if (data.status === 'cancelled') {
        status.textContent = 'Cancelled';
        setButtons(row, [['Remove', () => removeRow(id)]]);
    } else {
        row.classList.add('failed');
        status.textContent = data.error || 'The export failed.';
        status.title = data.errorDetail || '';
        setButtons(row, [['Try again', async (button) => {
            button.disabled = true;
            try {
                await sendExport(job);
                removeRow(id);
            } catch (err) {
                button.disabled = false;
                showError(err.message);
            }
        }]]);
    }
    if (data.status !== 'cancelled') window.videoforge?.exportEnded(id);
    if (!estimateTimer || job.body.aiUpscale) planEstimates(); // the GPU is free again
}

async function openExport(id) {
    const problem = await window.videoforge.openExport(id);
    if (problem) showError(problem);
}

/** Like "00:12, 01:05 to 01:09" */
function formatDamage(ranges) {
    const shown = ranges.slice(0, 40).map(({ from, to }) => {
        const [a, b] = [formatClock(from), formatClock(to)];
        return a === b ? a : `${a} to ${b}`;
    });
    return shown.join(', ') + (ranges.length > 40 ? ` and ${ranges.length - 40} more` : '');
}

// ─── History and recent files ───────────────────────────────────────
function readStored(key) {
    try {
        return JSON.parse(localStorage.getItem(key)) || [];
    } catch (e) {
        return [];
    }
}

let library = { history: readStored('vf_history'), recent: readStored('vf_recent'), view: readStored('vf_view') };
if (!window.videoforge) panels.load(library.view);

// The desktop app keeps the lists in a file. localStorage is lost when the port changes.
window.videoforge?.loadLibrary().then((saved) => {
    if (saved) library = saved;
    panels.load(library.view);
    if (page === 'history') showPage('history');
});

function saveLibrary() {
    localStorage.setItem('vf_history', JSON.stringify(library.history));
    localStorage.setItem('vf_recent', JSON.stringify(library.recent));
    localStorage.setItem('vf_view', JSON.stringify(library.view || {}));
    window.videoforge?.saveLibrary(library);
}

const timeNow = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function saveToHistory(id, data, format) {
    library.history.unshift({
        id, name: data.fileName, format: format.toUpperCase(), outputSize: data.outputSize || 0,
        conversionTime: data.conversionTime || '0', timestamp: timeNow(), date: new Date().toLocaleDateString(),
    });
    library.history.length = Math.min(library.history.length, 30);
    saveLibrary();
}

function saveToRecent({ id, name, size, ext }) {
    library.recent.unshift({ id, name, size, ext, timestamp: timeNow() });
    library.recent.length = Math.min(library.recent.length, 20);
    saveLibrary();
}

/** [{ name, size, open }]. The desktop app knows where the files are, a browser only has its copies. */
async function recentFiles() {
    if (!window.videoforge) {
        return library.recent.map(({ id, name, size, ext }) => ({ name, size, open: () => openFile(name, () => ({ id, originalName: name, size, ext })) }));
    }
    return (await window.videoforge.listRecent()).map(({ key, name, size }) => ({
        name, size,
        open: work.isProject(name) ? () => work.open(() => window.videoforge.readRecentProject(key)) : () => openFile(name, async () => {
            const opened = await window.videoforge.openRecent(key);
            if (opened.error) throw new Error(opened.error);
            return opened;
        }),
    }));
}

function recentButtons(files, onOpen = () => {}) {
    return files.map(({ name, size, open }) => {
        const button = el('button', { type: 'button', className: 'recent-file', title: name }, el('span', { textContent: name }), el('small', { className: 'num', textContent: work.isProject(name) ? 'Project' : formatBytes(size) }));
        button.addEventListener('click', () => { onOpen(); open(); });
        return button;
    });
}

/** Up to five files under the drop area. */
async function showRecent() {
    const files = (await recentFiles()).slice(0, 5);
    $('recentList').replaceChildren(...recentButtons(files));
    $('recent').hidden = files.length === 0;
}

function table(titles, lines, empty) {
    if (!lines.length) return el('p', { textContent: empty });
    return el('table', { className: 'table' },
        el('thead', {}, el('tr', {}, ...titles.map(title => el('th', { textContent: title })))),
        el('tbody', {}, ...lines.map(cells => el('tr', {}, ...cells.map(cell => el('td', {}, cell))))));
}

const endedNow = new Set(); // ids that the server still knows

function historyPage() {
    const lines = library.history.map((item) => {
        const button = el('button', { type: 'button', className: 'btn', textContent: window.videoforge ? 'Show in folder' : 'Download' });
        button.hidden = !endedNow.has(item.id);
        button.addEventListener('click', async () => {
            if (!window.videoforge) location.href = `/api/download/${encodeURIComponent(item.id)}`;
            else if (!await window.videoforge.showExport(item.id)) showError('The file was moved or deleted.');
        });
        return [item.name, item.format, formatBytes(item.outputSize), formatClock(Number(item.conversionTime)), `${item.date} ${item.timestamp}`, button];
    });
    const clear = el('button', { type: 'button', className: 'btn', textContent: 'Clear history', hidden: !lines.length });
    clear.addEventListener('click', () => { library.history = []; saveLibrary(); showPage('history'); });
    return [pageHead('History', clear), table(['Name', 'Format', 'Size', 'Time taken', 'Finished', ''], lines, 'No exports yet')];
}

async function openRecent(projects = false) {
    const files = (await recentFiles()).filter(({ name }) => work.isProject(name) === projects);
    const dialog = openDialog(projects ? 'Recent projects' : 'Recent files', files.length ? el('div', {}, ...recentButtons(files, () => dialog.close())) : el('p', { textContent: projects ? 'No projects yet' : 'No files yet' }), {
        buttons: files.length && !projects ? [{ label: 'Clear list', action: async () => {
            library.recent = [];
            saveLibrary();
            await window.videoforge?.clearRecent();
            showRecent();
        } }] : [],
    });
}

// ─── Presets ────────────────────────────────────────────────────────
const PRESETS = [
    ['Premiere and After Effects', 'MP4, 1080p, deinterlaced', { format: 'mp4', resolution: '1920x1080', quality: 'high', deinterlace: true }],
    ['Web', 'MP4, 720p, medium quality', { format: 'mp4', resolution: '1280x720', quality: 'medium' }],
    ['High quality', 'MP4, 1080p', { format: 'mp4', resolution: '1920x1080', quality: 'high' }],
    ['4K', 'MP4, 2160p', { format: 'mp4', resolution: '3840x2160', quality: 'high' }],
    ['Archive', 'MKV, same size as the source, high quality', { format: 'mkv', resolution: 'source', quality: 'high' }],
    ['GIF', '480 pixels wide, no sound', { format: 'gif', resolution: 'source', quality: 'medium' }],
    ['MP3 audio', 'Only the sound, 320 kbps', { format: 'mp3', resolution: 'source', quality: 'high' }],
    ['WAV audio', 'Only the sound, without loss', { format: 'wav', resolution: 'source', quality: 'high' }],
];

function applyPreset([name, , values]) {
    Object.assign(options, { deinterlace: false }, values); // everything else stays, such as the look
    settingsChanged();
    showToast(`Preset: ${name}`);
}

function presetsPage() {
    const list = el('div', { className: 'cards' });
    for (const preset of PRESETS) {
        const button = el('button', { type: 'button', className: 'choice' }, el('span', {}, el('b', { textContent: preset[0] }), el('small', { textContent: preset[1] })));
        button.addEventListener('click', () => applyPreset(preset));
        list.append(button);
    }
    return [pageHead('Presets'), el('p', { className: 'mute', textContent: 'A preset fills in the export settings on the right.' }), list];
}

function resetSettings() {
    options = { ...DEFAULTS, encoder: defaultEncoder };
    settingsChanged();
}

// ─── Settings ───────────────────────────────────────────────────────
let defaultEncoder = 'gpu';
getJson('/api/settings').then((saved) => {
    defaultEncoder = saved.encoder;
    setOption('encoder', defaultEncoder);
}).catch(() => {});

/** One line of the Settings page. */
const settingRow = (title, text, ...controls) => el('div', { className: 'setting' },
    el('div', {}, el('b', { textContent: title }), typeof text === 'string' ? el('div', { className: 'small', textContent: text }) : text),
    el('div', { className: 'setting-controls' }, ...controls));

function settingsPage() {
    const button = (textContent, action, props = {}) => {
        const node = el('button', { type: 'button', className: 'btn', textContent, ...props });
        node.addEventListener('click', action);
        return node;
    };
    const encoder = el('select', { disabled: ai.encoders?.length === 0 },
        el('option', { value: 'gpu', textContent: 'Fast, uses the GPU' }), el('option', { value: 'cpu', textContent: 'Smaller file, uses the CPU' }));
    encoder.setAttribute('aria-label', 'Default encoder');
    encoder.value = ai.encoders?.length === 0 ? 'cpu' : defaultEncoder;
    encoder.addEventListener('change', async () => {
        try {
            defaultEncoder = (await getJson('/api/settings', { encoder: encoder.value })).encoder;
            setOption('encoder', defaultEncoder);
        } catch (err) {
            encoder.value = defaultEncoder;
            showError(err.message);
        }
    });

    const cache = el('div', { className: 'small num', textContent: 'Copies and temporary files' });
    getJson(`/api/cache?keep=${openIds().join()}`).then(({ bytes }) => {
        cache.textContent = bytes ? `Frees ${formatBytes(bytes)} of copies and temporary files. Exports stay.` : 'Nothing to clear';
        clear.disabled = !bytes;
    }).catch(() => {});
    const clear = button('Clear cache', async () => { await clearCache(); refreshSettings(); });

    return [
        pageHead('Settings'),
        settingRow('Export folder', outputDir, button('Change', changeFolder)),
        settingRow('Default encoder', noFastReason() || 'Used for new exports', encoder),
        settingRow('AI upscale', statusFacts(), button('Check again', checkAgain, { disabled: ai.checking })),
        settingRow('Cache', cache, clear),
        settingRow('About VideoForge', 'Version, licenses and system info', button('About', () => $('about').showModal())),
    ];
}

/** Show new values, and keep the keyboard where it was. */
function refreshSettings() {
    if (page !== 'settings') return;
    const controls = () => [...$('page').querySelectorAll('button, select')];
    const at = controls().indexOf(document.activeElement);
    showPage('settings');
    controls()[at]?.focus();
}

/** Files in Media, also one that was taken out, because undo brings it back. */
const openIds = () => editor.files.map(({ id }) => id).filter(Boolean);

async function clearCache() {
    try {
        const { freedBytes } = await getJson('/api/clear-cache', { keep: openIds() });
        compare.clear();
        showToast(`Cache cleared, ${formatBytes(freedBytes)} freed`);
    } catch (err) {
        showError(`Could not clear the cache: ${err.message}`);
    }
}

// ─── Export folder ──────────────────────────────────────────────────
let outputDir = '';

function showFolder(dir) {
    outputDir = dir;
    // The end of a path says more than its start
    $('savePath').textContent = dir.split(/[\\/]/).filter(Boolean).slice(-2).join(dir.includes('\\') ? '\\' : '/') || dir;
    $('savePath').title = dir;
}
getJson('/api/output-path').then(data => showFolder(data.path)).catch(() => showFolder('Unknown'));

async function changeFolder() {
    // The desktop app has the system dialog. Browser mode needs its own list.
    const dir = window.videoforge ? await window.videoforge.chooseFolder(outputDir) : await browseFolders();
    if (!dir) return;
    try {
        showFolder((await getJson('/api/set-output-path', { outputDir: dir })).path);
        refreshSettings();
        showToast('Export folder changed');
    } catch (err) {
        showError(err.message);
    }
}
$('changeFolder').addEventListener('click', changeFolder);

function browseFolders() {
    return new Promise((resolve) => {
        const input = el('input', { type: 'text', spellcheck: false });
        input.setAttribute('aria-label', 'Folder');
        const go = el('button', { type: 'button', className: 'btn', textContent: 'Go' });
        const up = el('button', { type: 'button', className: 'btn', textContent: 'Up' });
        const list = el('div', { className: 'folders' });
        const show = async (dir) => {
            try {
                const data = await getJson(`/api/browse-dirs?path=${encodeURIComponent(dir)}`);
                const atRoot = ['This PC', 'ROOT'].includes(data.current);
                input.value = atRoot ? '' : data.current;
                const folders = atRoot ? data.drives || [] : data.dirs;
                list.replaceChildren(...folders.map((folder) => {
                    const button = el('button', { type: 'button', textContent: folder.name });
                    button.addEventListener('click', () => show(folder.path));
                    return button;
                }));
                if (!folders.length) list.append(el('p', { textContent: 'No folders here.' }));
            } catch (err) {
                list.replaceChildren(el('p', { textContent: err.message }));
            }
        };
        go.addEventListener('click', () => show(input.value));
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') show(input.value); });
        up.addEventListener('click', () => {
            const parent = input.value.replace(/[\\/]+$/, '').replace(/[^\\/]+$/, '');
            show(parent || 'ROOT');
        });
        openDialog('Export folder', el('div', {}, el('div', { className: 'row' }, input, go, up), list), {
            width: 560,
            buttons: [{ label: 'Cancel' }, { label: 'Use this folder', main: true, action: () => (input.value ? resolve(input.value) : false) }],
            onClose: () => resolve(null),
        });
        show(outputDir);
    });
}

// ─── Help ───────────────────────────────────────────────────────────
function openGuide() {
    const texts = {
        'How do I cut a video?': 'Click a clip in the timeline and drag its ends, or move the playhead and press Split. Delete removes the selected clip and closes the gap. Drag a clip to give it another place. Undo brings everything back, and the original file is never changed.',
        'How do I join videos?': 'Import another video. It waits in Media, which you can turn on and off under View. Press + to add it to the end of the timeline, or drag it to a place. The first clip sets the size and the frame rate. Clips with another shape get black bars, and clips without sound are silent.',
        'How do I blend two clips?': 'Click the button where two clips meet and choose Dissolve, Fade to black or Slide in Properties. Or drag one there from Effects, Between clips. The sound fades across too. Dissolve and Slide let the clips overlap, so the video gets a little shorter. Layers keep their time. Use on every join does the same everywhere, and Plain cut or Delete takes it away.',
        'How do I use photos?': 'Import a JPG, PNG, WebP or BMP like a video. It is shown for 5 seconds, and you can drag its ends to any length. On a layer, the video shines through the transparent parts of a PNG. In the main video they are black.',
        'How do I put a video or music on top?': 'Move the playhead to the place and press Add layer. Each layer has a row of its own, and the first row is in front. Drag a clip to another time, drag its ends to trim it, drag a clip up or down to put it in another row, or above all rows for a new layer, and drag the name of a layer up or down to change what is in front. The eye hides, the speaker mutes and the lock protects a layer. Properties has the place, size, opacity and volume. A video on top starts muted. What goes on after the end of the main video is not exported.',
        'How do I add a title?': 'Move the playhead and press Text beside the picture. The new title lasts 5 seconds, and you can type at once. Press Enter for another line. Properties has six looks, the fonts, the colours, an outline, a shadow and a background. Drag the title in the picture to move it, or a corner to resize it. In the timeline, drag its ends to change when it is seen. Letters that the chosen font does not have come from another font of the app, also Bengali and Hindi.',
        'How do I draw on the video?': 'The tools are beside the picture. Shape has a box, a circle and an arrow: choose one and drag in the picture. With the pen you draw freely, and lines that follow each other become one drawing. Press Escape or Select when you are done. All of them can be moved, resized, coloured, locked and trimmed like a title.',
        'How do I hide a face or a number plate?': 'Choose Shape, then Blur box, and drag it over the place. It blurs what is below it for as long as its clip lasts, so drag its ends in the timeline until the whole scene is covered. It stays where it is while things move in the video, so play the scene once and make the box large enough. If you crop or turn the video, the box moves along.',
        'How do I choose colours?': 'Click a colour in Properties. The picker opens beside the video. The eyedropper takes a colour from the picture, From this video has its main colours, and + saves a colour for all projects. For a title it also says if the words are easy to read there, and Fix it corrects the outline.',
        'How do I make a tall or square video?': 'Choose a Ratio above the picture, such as 9:16. Picture decides if the video gets black bars, loses its edges or is stretched. The size of the export is shown next to it. The zoom buttons on the right only change your view.',
        'How do I crop or turn a video?': 'Click a clip and press Crop. Drag the edges, or press Remove black borders to find them. Rotate turns the picture by 90 degrees. Done keeps the crop, and Escape leaves everything as it was. The first clip decides the size of the export while Ratio is Original.',
        'How do I move the panels?': 'Drag the name of a panel to a side, or onto another panel to make tabs. Drag the edges to resize. The three dots do the same with the keyboard. View has ready layouts, keeps your own one, and Reset layout brings everything back.',
        'Why do DAT and VOB files not open in my editor?': 'Newer editors dropped these old MPEG formats. Export to MP4 and the file opens normally. The preset "Premiere and After Effects" is made for this.',
        'How does AI upscale work?': 'Real-ESRGAN enlarges every frame on your graphics card and draws clean edges. It cannot bring back detail that was lost, so what it adds is a guess. Press "Preview upscale" to compare one frame before you start a long export.',
        'When should I deinterlace?': 'When moving edges show thin horizontal lines, as on many VHS tapes, VCDs and DVDs.',
        'Which frame rate should I choose?': 'Same as video is right for nearly everything. Another rate, under More options, repeats or leaves out frames so that the length and the sound stay the same. A higher rate does not make motion smoother.',
        'How do I save only the sound?': 'Choose MP3, or WAV, AAC or FLAC under More.',
        ...(window.videoforge ? { 'How do I save my work?': 'Press Ctrl + S. The project file holds your cuts and the export settings, but not the video, so keep both. If you move them, move them together. Unsaved work is also copied for you, and offered again after a crash.' } : {}),
        'What about damaged discs?': 'The export goes on. Where nothing can be read, the last good picture stays, so picture and sound still fit together. After an AI export, the damaged times are shown in the queue and on the timeline.',
    };
    openDialog('Guide', el('div', {}, ...Object.entries(texts).flatMap(([title, text]) => [el('h3', { textContent: title }), el('p', { textContent: text })])), { width: 560 });
}

const openShortcuts = () => openDialog('Keyboard shortcuts', factList({
    'Ctrl + O': 'Import, also several files', 'Ctrl + E': 'Export',
    ...(window.videoforge ? { 'Ctrl + N': 'New project', 'Ctrl + Shift + O': 'Open project', 'Ctrl + S': 'Save', 'Ctrl + Shift + S': 'Save as' } : { 'Ctrl + N': 'Clear workspace' }), Space: 'Play or pause', 'Left, Right': 'Move one frame', 'Home, End': 'Go to the start or the end',
    S: 'Split at the playhead', C: 'Crop the clip', T: 'Add a text', V: 'Select', P: 'Pen. Tab and the arrows draw without a mouse', R: 'Add a shape or a blur box', 'Arrows on a crop handle': 'Move the edge, with Shift in larger steps', 'Alt while dragging': 'Do not snap', Delete: 'Delete the selected clip', 'Ctrl + Left, Ctrl + Right': 'Move the selected clip. In a layer: one frame, with Shift 10', 'Ctrl + Up, Ctrl + Down': 'Bring the layer forward or send it back', 'Ctrl + Shift + Up, Ctrl + Shift + Down': 'Move the clip to the layer above or below', 'Ctrl + Z': 'Undo', 'Ctrl + Y, Ctrl + Shift + Z': 'Redo',
    'Left, Right on a trim handle': 'Trim one frame, with Shift 10 frames', 'Arrows on the frame in the picture': 'Move or resize the clip', H: 'Move the view while zoomed in', 'Ctrl + wheel on the picture': 'Shrink or enlarge the view', 'Arrows on a panel edge': 'Resize it, with Shift in larger steps', Esc: 'Stop a drag, close menus and dialogs',
}));

$('aboutClose').addEventListener('click', () => $('about').close());
closeOnOutsideClick($('about'));
async function openLicenses() {
    try {
        openDialog('Licenses', el('pre', { textContent: await (await request('/api/licenses')).text() }), { width: 720 });
    } catch (err) {
        showError(err.message);
    }
}
$('licensesBtn').addEventListener('click', openLicenses);
$('systemInfoBtn').addEventListener('click', async () => {
    try {
        await copyText(await (await request('/api/system-info')).text(), 'System info copied');
    } catch (err) {
        showError(err.message);
    }
});

// ─── Menus, rail and keyboard ───────────────────────────────────────
const canMoveClip = () => Boolean(editor.chosen) && (!editor.chosen.layer.main || editor.clips.length > 1);
const MENUS = {
    file: () => [
        ...(window.videoforge ? [ // a browser cannot tell where a file is, so it has no projects
            { label: 'New project', keys: 'Ctrl+N', action: newWorkspace },
            { label: 'Open project', keys: 'Ctrl+Shift+O', action: work.choose },
            { label: 'Recent projects', action: () => openRecent(true) },
            null,
            { label: 'Save', keys: 'Ctrl+S', action: () => work.save(), disabled: !work.canSave() },
            { label: 'Save as', keys: 'Ctrl+Shift+S', action: () => work.save({ as: true }), disabled: !work.canSave() },
            null,
        ] : []),
        { label: 'Import', keys: 'Ctrl+O', action: chooseFile },
        { label: 'Recent files', action: () => openRecent() },
        null,
        { label: 'Clear cache', action: clearCache },
        ...(window.videoforge ? [] : [{ label: 'Clear workspace', keys: 'Ctrl+N', action: newWorkspace }]),
    ],
    edit: () => [
        ...(editor.ready ? [
            { label: 'Undo', keys: 'Ctrl+Z', action: () => editor.undo(), disabled: !editor.canUndo },
            { label: 'Redo', keys: 'Ctrl+Y', action: () => editor.redo(), disabled: !editor.canRedo },
            { label: 'Split at the playhead', keys: 'S', action: () => editor.split(), disabled: $('splitBtn').disabled },
            { label: 'Delete the clip', keys: 'Delete', action: () => editor.remove(), disabled: $('deleteBtn').disabled },
            { label: 'Crop or turn the clip', keys: 'C', action: () => cropper.toggle(), disabled: $('cropBtn').disabled },
            { label: 'Move the clip left', keys: 'Ctrl+Left', action: () => editor.moveSelected(-1), disabled: !canMoveClip() },
            { label: 'Move the clip right', keys: 'Ctrl+Right', action: () => editor.moveSelected(1), disabled: !canMoveClip() },
            ...(editor.layered ? [
                { label: 'Bring the layer forward', keys: 'Ctrl+Up', action: () => editor.moveSelectedLayer(-1), disabled: !editor.selected },
                { label: 'Send the layer back', keys: 'Ctrl+Down', action: () => editor.moveSelectedLayer(1), disabled: !editor.selected },
            ] : []),
            { label: 'Move the clip to the layer above', keys: 'Ctrl+Shift+Up', action: () => editor.selectedToLayer(-1), disabled: !editor.selected },
            { label: 'Move the clip to the layer below', keys: 'Ctrl+Shift+Down', action: () => editor.selectedToLayer(1), disabled: !editor.selected },
            { label: 'Add a text', keys: 'T', action: () => editor.addText(), disabled: editor.empty },
            { label: 'Add a shape or a blur box', keys: 'R', action: () => tools.choose('shape'), disabled: !tools.canDraw },
            { label: 'Draw with the pen', keys: 'P', action: () => tools.choose('pen'), disabled: !tools.canDraw },
            { label: 'Add layer', action: () => timeline.openLayerMenu($('layerBtn')) },
            null,
        ] : []),
        { label: 'Reset export settings', action: resetSettings },
    ],
    view: () => panels.menu(),
    presets: () => PRESETS.map(preset => ({ label: preset[0], action: () => applyPreset(preset) })),
    help: () => [
        { label: 'Guide', action: openGuide },
        { label: 'Keyboard shortcuts', action: openShortcuts },
        { label: 'Licenses', action: openLicenses },
        null,
        { label: 'About VideoForge', action: () => $('about').showModal() },
    ],
};
for (const button of document.querySelectorAll('[data-menu]')) {
    button.addEventListener('click', () => openMenu(button, MENUS[button.dataset.menu]()));
}

async function newWorkspace() {
    if (!await work.leave()) return;
    importing++; // forget an import that is still opening
    showPage('editor');
    clearWorkspace();
    removeEndedRows(); // running exports go on
}

// ─── Pages ──────────────────────────────────────────────────────────
// The editor is always in the page. panels.js shows the panels that belong to $('center').dataset.page
const PAGES = { history: historyPage, presets: presetsPage, settings: settingsPage };

const pageHead = (title, ...buttons) => el('div', { className: 'page-head' }, el('h2', { textContent: title }), ...buttons);

function showPage(name) {
    if (name !== 'editor') player.pause();
    page = $('center').dataset.page = name;
    for (const button of document.querySelectorAll('.rail button')) {
        if (button.dataset.page === name) button.setAttribute('aria-current', 'page');
        else button.removeAttribute('aria-current');
    }
    $('page').hidden = !PAGES[name];
    $('page').setAttribute('aria-label', name);
    $('page').replaceChildren(...(PAGES[name]?.() || []));
    panels.render();
}
document.querySelector('.rail').addEventListener('click', (e) => {
    const button = e.target.closest('[data-page]');
    if (button) showPage(button.dataset.page);
});

document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    const key = `${e.shiftKey ? 'shift ' : ''}${e.key.toLowerCase()}`;
    const action = (e.ctrlKey || e.metaKey) && !e.altKey && {
        o: chooseFile, e: startExport, n: newWorkspace,
        ...(window.videoforge && { 'shift o': work.choose, s: () => work.save(), 'shift s': () => work.save({ as: true }) }),
    }[key];
    if (action) {
        e.preventDefault();
        action();
    } else if (page === 'editor' && !popup) editorKey(e);
});

/** Keys of the timeline. None of them act while typing in a box, and buttons keep their own keys. */
function editorKey(e) {
    const inBox = e.target.closest('input:not([type="checkbox"]):not([type="range"]), select, textarea');
    const undoes = (e.ctrlKey || e.metaKey) && ['z', 'y'].includes(e.key.toLowerCase()) && inBox?.matches('select'); // a list has no undo of its own
    if ((inBox && !undoes) || e.altKey) return;
    let action;
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && ['ArrowUp', 'ArrowDown'].includes(e.key)) {
        if (!editor.files.length) return;
        e.preventDefault();
        return e.repeat ? undefined : editor.selectedToLayer(e.key === 'ArrowUp' ? -1 : 1);
    }
    if (e.ctrlKey || e.metaKey) action = { z: e.shiftKey ? 'redo' : 'undo', y: 'redo', arrowleft: 'left', arrowright: 'right', ...(editor.layered && { arrowup: 'front', arrowdown: 'back' }) }[e.key.toLowerCase()];
    else if (e.key === ' ') action = !e.target.closest('button, summary, input:not([type="range"])') && 'toggle';
    else if (e.key.toLowerCase() === 's') action = 'split';
    else if (['v', 'p', 'r', 'h'].includes(e.key.toLowerCase())) {
        const name = { v: 'select', p: 'pen', r: 'shape', h: 'hand' }[e.key.toLowerCase()];
        const button = $('toolStrip').querySelector(`[data-tool="${name}"]`);
        if (e.repeat || button.disabled || $('toolStrip').hidden) return;
        e.preventDefault();
        return tools.choose(name);
    }
    else if (e.key.toLowerCase() === 'c' && !e.repeat && editor.ready) return cropper.toggle();
    else if (e.key.toLowerCase() === 't' && !e.repeat && editor.ready) {
        e.preventDefault(); // the box has the keyboard now, and must not get this letter
        return editor.addText();
    } else if (e.key === 'Delete') action = 'remove';
    else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) && !e.target.closest('input[type="range"]')) action = e.key;
    if (!action || !editor.files.length) return;
    e.preventDefault();
    if (action === 'toggle') return player.toggle();
    if (action === 'left' || action === 'right') return editor.moveSelected(action === 'left' ? -1 : 1, e.shiftKey);
    if (action === 'front' || action === 'back') return editor.moveSelectedLayer(action === 'front' ? -1 : 1);
    if (['split', 'remove', 'undo', 'redo'].includes(action)) {
        if (!e.repeat) editor[action]();
        return;
    }
    const step = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity }[action];
    if (editor.ready) editor.step(step);
    else if (player.duration && file) player.seek({ Home: 0, End: player.duration }[action] ?? video.currentTime + step / (Number(file.info.video?.fps) || 25));
}

panels.render();
settingsChanged();
showRecent();
checkStatus();
work.start();
