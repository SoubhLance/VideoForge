/* app.js - Import, export settings, queue, menus and dialogs. */

const FORMAT_NAMES = { mp4: 'MP4', mkv: 'MKV', mov: 'MOV', webm: 'WebM', avi: 'AVI', gif: 'GIF', mp3: 'MP3', flv: 'FLV', '3gp': '3GP', mpeg: 'MPEG', wav: 'WAV', aac: 'AAC', flac: 'FLAC' };
const MORE_FORMATS = ['flv', '3gp', 'mpeg', 'wav', 'aac', 'flac'];
const AUDIO_FORMATS = ['mp3', 'wav', 'aac', 'flac'];
const CPU_FORMATS = ['webm', 'mpeg']; // no GPU encoder for these
const MODEL_NAMES = { recommended: 'Recommended', animation: 'Animation', best: 'Best quality' };
const LONG_EXPORT_SECONDS = 30 * 60;
const DEFAULTS = {
    format: 'mp4', scale: 'off', model: 'recommended', deinterlace: false, noise: false,
    encoder: 'gpu', resolution: 'source', quality: 'medium', sharpen: false,
};

let file = null;             // the open file: { id, name, size, ext, info }
let options = { ...DEFAULTS };
let ai = { checking: true, available: false, models: {} };

// ─── GPU status ─────────────────────────────────────────────────────
async function checkStatus() {
    try {
        ai = await getJson('/api/ai-status');
        if (ai.checking || ai.ffmpegFound === null || !ai.encoders) setTimeout(checkStatus, 300);
        if (ai.ffmpegFound === false) showPreviewMessage('FFmpeg was not found, so files cannot be opened or exported.');
    } catch (err) {
        ai = { checking: false, available: false, models: {}, warning: 'Could not check the GPU.' };
    }
    if (!ai.checking && !ai.available) options.scale = 'off';
    if (ai.encoders?.length === 0) options.encoder = 'cpu';
    if (ai.available && !ai.models[options.model]) options.model = Object.keys(MODEL_NAMES).find(name => ai.models[name]);
    showStatus();
    settingsChanged();
}

function showStatus() {
    const short = ai.gpu?.name.replace(/NVIDIA|GeForce|AMD|Intel\(R\)|\((R|TM)\)|Laptop GPU|Graphics/g, '').replace(/\s+/g, ' ').trim();
    const [text, state] = ai.ffmpegFound === false ? ['FFmpeg not found', 'bad']
        : ai.checking ? ['Checking GPU', '']
        : ai.available ? [`${short || ai.gpu.name} ready`, 'ok']
        : ai.installed ? ['No GPU, using CPU', 'bad'] : ['AI not installed', 'bad'];
    $('gpuText').textContent = text;
    $('gpuStatus').querySelector('.dot').className = `dot ${state}`;
}

const statusFacts = () => factList({
    'AI upscale': ai.checking ? 'Checking' : ai.available ? 'Ready' : 'Not available',
    GPU: ai.gpu?.name || (ai.checking ? '' : 'None found'),
    'GPU encoder': ai.encoders ? ai.encoders.join(', ') || 'None, using the CPU' : 'Checking',
    FFmpeg: ai.ffmpegFound === null ? 'Checking' : ai.ffmpegFound ? 'Ready' : 'Not found',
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

let importing = 0;

async function importFile(chosen) {
    const turn = ++importing; // a newer import wins
    clearWorkspace();
    $('emptyView').hidden = true;
    showPreviewMessage(`Opening ${chosen.name}`);
    try {
        const { id, originalName, size, ext } = await sendToServer(chosen);
        const info = await getJson(`/api/probe/${id}`);
        if (turn !== importing) return;
        file = { id, name: originalName, size, ext, info };
        saveToRecent(file);
        player.open(id, info);
        showFile();
        settingsChanged();
    } catch (err) {
        if (turn !== importing) return;
        clearWorkspace();
        showError(err.message);
    }
}

function showFile() {
    const { info, name, ext, size } = file;
    const kind = { '.dat': 'VCD', '.vob': 'DVD' }[ext] || ext.slice(1).toUpperCase();
    $('fileName').textContent = name;
    $('fileName').hidden = false;
    $('fileFacts').textContent = [kind, info.video && `${info.video.fps} fps`, formatBytes(size)].filter(Boolean).join(', ');
    $('outputName').value = name.replace(/\.[^.]+$/, '');
}

function clearWorkspace() {
    file = null;
    player.close();
    compare.clear();
    $('emptyView').hidden = false;
    $('fileName').hidden = true;
    $('fileFacts').textContent = '';
    $('outputName').value = '';
    $('fileInput').value = '';
    settingsChanged();
}

const chooseFile = () => $('fileInput').click();
$('importBtn').addEventListener('click', chooseFile);
$('fileInput').addEventListener('change', () => { if ($('fileInput').files[0]) importFile($('fileInput').files[0]); });
window.addEventListener('dragover', (e) => { e.preventDefault(); $('preview').classList.add('dragging'); });
window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('preview').classList.remove('dragging'); });
window.addEventListener('drop', (e) => {
    e.preventDefault();
    $('preview').classList.remove('dragging');
    if (e.dataTransfer.files[0]) importFile(e.dataTransfer.files[0]);
});

$('fileName').addEventListener('click', () => {
    const { info, size } = file;
    const facts = {
        Container: info.container,
        Length: formatClock(info.duration),
        Size: formatBytes(size),
        Bitrate: info.bitrate === 'N/A' ? '' : `${info.bitrate} kbps`,
        Video: info.video && `${info.video.codecShort}, ${info.video.width} × ${info.video.height}, ${info.video.fps} fps, ${info.video.pixelFormat}`,
        Audio: info.audio && `${info.audio.codecShort}, ${info.audio.sampleRate} Hz, ${info.audio.channels} channels`,
    };
    const copy = el('button', { type: 'button', className: 'btn', textContent: 'Copy' });
    copy.addEventListener('click', () => {
        const lines = Object.entries(facts).filter(([, value]) => value).map(([label, value]) => `${label}: ${value}`);
        copyText([`File: ${file.name}`, ...lines].join('\n'), 'File info copied');
        closePopup(true);
    });
    openPopup($('fileName'), el('div', { className: 'info' }, factList(facts), copy));
});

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
    pressOne('models', 'model', options.model);
    $('models').classList.toggle('off', !upscale);
    for (const button of $('models').children) {
        const missing = ai.available && !ai.models[button.dataset.model];
        button.disabled = !ai.available || missing;
        button.title = missing ? 'The files of this model are not installed.' : '';
    }
    const note = aiNote();
    $('aiNote').textContent = note;
    $('aiNote').hidden = !note;

    $('cleanGroup').disabled = !videoOn;
    $('deinterlace').checked = options.deinterlace;
    $('noise').checked = options.noise;

    const cpuOnly = CPU_FORMATS.includes(options.format);
    $('encoderGroup').disabled = !videoOn || cpuOnly;
    $('encoderGroup').title = cpuOnly ? `${FORMAT_NAMES[options.format]} is always made on the CPU.` : '';
    pressOne('encoders', 'encoder', cpuOnly ? 'cpu' : options.encoder);
    const noGpuEncoder = ai.encoders?.length === 0;
    $('encoders').querySelector('[data-encoder="gpu"]').disabled = noGpuEncoder;
    $('gpuEncoderNote').textContent = noGpuEncoder ? 'Not available' : 'Uses the GPU';

    for (const name of ['resolution', 'quality', 'sharpen']) $(name).disabled = !videoOn;
    $('resolution').value = options.resolution;
    $('quality').value = options.quality;
    $('sharpen').checked = options.sharpen && !upscale;
    $('sharpen').disabled ||= upscale;
    $('sharpen').title = upscale ? 'Not used together with AI upscale.' : '';

    compare.update(Boolean(file) && upscale);
    showTimes();
    planEstimates();
}

function aiNote() {
    if (options.format === 'gif') return 'GIFs are always 480 pixels wide, so AI upscale has no use.';
    if (!ai.checking && !ai.available) return `${ai.warning || ''} Normal exports still work.`.trim();
    if (!usesAI() || !file || options.resolution !== 'source') return '';
    // Limits of the GPU encoders, see encoders.js
    const side = Math.max(file.info.video.width, file.info.video.height) * parseInt(options.scale, 10);
    const limit = ['mp4', 'mkv', 'mov'].includes(options.format) ? 8192 : 4096;
    if (side <= limit || CPU_FORMATS.includes(options.format)) return '';
    return `The result is ${side} pixels long. That is too large for the GPU encoder, so the CPU has to do it, which is slow.`;
}

function setOption(name, value) {
    options[name] = value;
    settingsChanged();
}

for (const [group, name, key] of [['formats', 'format', 'format'], ['scales', 'scale', 'scale'], ['encoders', 'encoder', 'encoder']]) {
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
for (const name of ['resolution', 'quality']) $(name).addEventListener('change', (e) => setOption(name, e.target.value));

// In a small window the options open below the visible part
$('moreOptions').addEventListener('toggle', () => { if ($('moreOptions').open) $('moreOptions').scrollIntoView({ block: 'end' }); });

const aiRequest = () => ({
    upscaleMode: options.scale, aiModel: options.model, deinterlace: options.deinterlace, denoise: options.noise, resolution: options.resolution,
});
const upscaleName = () => `${MODEL_NAMES[options.model]} ${options.scale.replace('x', '×')}`;

$('compareBtn').addEventListener('click', () => {
    if (compare.running) {
        compare.clear();
        planEstimates();
        return;
    }
    stopEstimates(); // they would keep the GPU busy
    compare.start(aiRequest(), upscaleName()).finally(planEstimates);
});

// ─── Time estimates ─────────────────────────────────────────────────
const estimates = new Map(); // key → seconds
let estimating = new AbortController();
let estimateTimer = null;

const estimateKey = (model) => [file.id, model, options.scale, options.deinterlace, options.noise].join();

function stopEstimates() {
    clearTimeout(estimateTimer);
    estimating.abort();
}

/** Time a few frames with each model, the chosen one first. Waits until the settings are quiet. */
function planEstimates() {
    stopEstimates();
    if (!file || !usesAI() || compare.running) return;
    const { signal } = estimating = new AbortController();
    estimateTimer = setTimeout(async () => {
        const models = [options.model, ...Object.keys(MODEL_NAMES)].filter(name => ai.models[name]);
        for (const model of models) {
            if (estimates.has(estimateKey(model))) continue;
            try {
                if (await estimate(model, signal) === null) return; // an AI export is running, see endExport
            } catch (err) {
                if (!signal.aborted) console.warn(`No estimate for ${model}: ${err.message}`);
            }
            if (signal.aborted) return;
            showTimes();
        }
    }, 600);
}

/** Seconds, or null if the GPU is busy with an export. */
async function estimate(model, signal) {
    const key = estimateKey(model);
    if (!estimates.has(key)) {
        const data = await getJson('/api/ai-estimate', { id: file.id, ...aiRequest(), aiModel: model }, signal);
        if (data.busy) return null;
        estimates.set(key, data.seconds);
    }
    return estimates.get(key);
}

function showTimes() {
    const show = Boolean(file) && usesAI();
    for (const button of $('models').children) {
        const seconds = show ? estimates.get(estimateKey(button.dataset.model)) : undefined;
        const time = button.querySelector('.model-time');
        time.textContent = seconds !== undefined ? formatEstimate(seconds) : show && !button.disabled ? 'Estimating' : '';
        time.classList.toggle('waiting', seconds === undefined);
    }
    if (starting) return;
    const seconds = show ? estimates.get(estimateKey(options.model)) : undefined;
    $('exportBtn').textContent = seconds === undefined ? 'Export' : `Export, ${seconds < 60 ? '' : 'about '}${formatEstimate(seconds)}`;
    $('exportBtn').disabled = !file;
}

// ─── Start an export ────────────────────────────────────────────────
let starting = false;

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
        encoder: options.encoder,
        deinterlace: options.deinterlace,
        ...(upscale
            ? { upscale: true, aiUpscale: true, ...aiRequest() }
            : { upscale: Boolean(filters.noise || filters.sharpen), upscaleMode: filters.noise ? 'denoise' : 'sharpen', sharpen: Boolean(filters.sharpen) }),
    };
}

async function startExport() {
    if (!file || starting) return;
    starting = true;
    $('exportBtn').disabled = true;
    const body = exportRequest();
    const encoder = CPU_FORMATS.includes(options.format) || options.encoder === 'cpu' ? 'CPU' : 'GPU';
    const job = {
        body, fileId: file.id, sourceSize: file.size,
        what: [usesAI() ? upscaleName() : 'Convert only', FORMAT_NAMES[options.format], hasVideoOptions() && encoder].filter(Boolean).join(', '),
    };
    try {
        if (usesAI() && !await confirmTime()) return;
        await sendExport(job);
    } catch (err) {
        showError(err.message);
    } finally {
        starting = false;
        showTimes();
        planEstimates();
    }
}

async function sendExport(job) {
    const { id, outputFileName } = await getJson('/api/convert', job.body);
    addJobRow(id, { ...job, name: outputFileName });
}

/** Ask before a long export. Returns false if the user says no. */
async function confirmTime() {
    stopEstimates();
    $('exportBtn').textContent = 'Estimating the time';
    const seconds = await estimate(options.model, AbortSignal.timeout(120000));
    if (seconds === null) {
        return ask('Add to the queue', 'Another AI export is running, so the time cannot be measured now. Add this one to the queue anyway?', 'Add to queue');
    }
    if (seconds <= LONG_EXPORT_SECONDS) return true;
    return ask('Long export', `This export takes about ${formatEstimate(seconds)}. Start it anyway?`, 'Start export');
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
        if (job.fileId === file?.id && data.damaged.length) showTicks(data.damaged);
    } else if (data.status === 'cancelled') {
        status.textContent = 'Cancelled';
        setButtons(row, [['Remove', () => removeRow(id)]]);
    } else {
        row.classList.add('failed');
        status.textContent = data.error || 'The export failed.';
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

let library = { history: readStored('vf_history'), recent: readStored('vf_recent') };

// The desktop app keeps the lists in a file. localStorage is lost when the port changes.
window.videoforge?.loadLibrary().then((saved) => { if (saved) library = saved; });

function saveLibrary() {
    localStorage.setItem('vf_history', JSON.stringify(library.history));
    localStorage.setItem('vf_recent', JSON.stringify(library.recent));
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

function table(titles, lines, empty) {
    if (!lines.length) return el('p', { textContent: empty });
    return el('table', { className: 'table' },
        el('thead', {}, el('tr', {}, ...titles.map(title => el('th', { textContent: title })))),
        el('tbody', {}, ...lines.map(cells => el('tr', {}, ...cells.map(cell => el('td', {}, cell))))));
}

function openHistory() {
    const lines = library.history.map((item) => {
        const button = el('button', { type: 'button', className: 'btn', textContent: window.videoforge ? 'Show in folder' : 'Download' });
        button.addEventListener('click', async () => {
            if (!window.videoforge) location.href = `/api/download/${encodeURIComponent(item.id)}`;
            else if (!await window.videoforge.showExport(item.id)) showError('This export is from an earlier start. Look for it in your export folder.');
        });
        return [item.name, item.format, formatBytes(item.outputSize), formatClock(Number(item.conversionTime)), `${item.date} ${item.timestamp}`, button];
    });
    openDialog('History', table(['Name', 'Format', 'Size', 'Time taken', 'Finished', ''], lines, 'No exports yet.'), {
        width: 760,
        buttons: lines.length ? [{ label: 'Clear history', action: () => { library.history = []; saveLibrary(); } }] : [],
    });
}

function openRecent() {
    const lines = library.recent.map(item => [item.name, formatBytes(item.size), item.timestamp]);
    openDialog('Recent files', table(['Name', 'Size', 'Opened'], lines, 'No files yet.'), {
        width: 560,
        buttons: lines.length ? [{ label: 'Clear list', action: () => { library.recent = []; saveLibrary(); } }] : [],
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
    Object.assign(options, { deinterlace: false }, values);
    settingsChanged();
    showToast(`Preset: ${name}`);
}

function openPresets() {
    const list = el('div', { className: 'rows' });
    const dialog = openDialog('Presets', list);
    for (const preset of PRESETS) {
        const button = el('button', { type: 'button', className: 'choice' }, el('span', {}, el('b', { textContent: preset[0] }), el('small', { textContent: preset[1] })));
        button.addEventListener('click', () => { applyPreset(preset); dialog.close(); });
        list.append(button);
    }
}

function resetSettings() {
    options = { ...DEFAULTS, encoder: ai.encoders?.length === 0 ? 'cpu' : 'gpu' };
    settingsChanged();
}

// ─── Settings ───────────────────────────────────────────────────────
function openSettings() {
    const folder = el('dd', { textContent: outputDir });
    openDialog('Settings', el('div', {}, el('dl', { className: 'facts' }, el('dt', { textContent: 'Export folder' }), folder), statusFacts()), {
        width: 520,
        buttons: [
            { label: 'Change folder', action: async () => { await changeFolder(); folder.textContent = outputDir; return false; } },
            { label: 'Check GPU again', action: checkAgain },
        ],
    });
}

async function clearCache() {
    try {
        const { freedBytes } = await getJson('/api/clear-cache', { keep: file?.id });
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
        'Why do DAT and VOB files not open in my editor?': 'Newer editors dropped these old MPEG formats. Export to MP4 and the file opens normally. The preset "Premiere and After Effects" is made for this.',
        'How does AI upscale work?': 'Real-ESRGAN enlarges every frame on your graphics card and adds detail. Press "Preview upscale" to compare one frame before you start a long export.',
        'When should I deinterlace?': 'When moving edges show thin horizontal lines, as on many VHS tapes, VCDs and DVDs.',
        'How do I save only the sound?': 'Choose MP3, or WAV, AAC or FLAC under More.',
        'What about damaged discs?': 'The export goes on. Where nothing can be read, the last good picture stays, so picture and sound still fit together. After an AI export, the damaged times are shown in the queue and on the timeline.',
    };
    openDialog('Guide', el('div', {}, ...Object.entries(texts).flatMap(([title, text]) => [el('h3', { textContent: title }), el('p', { textContent: text })])), { width: 560 });
}

const openShortcuts = () => openDialog('Keyboard shortcuts', factList({
    'Ctrl + O': 'Import', 'Ctrl + E': 'Export', 'Ctrl + N': 'Clear workspace', Space: 'Play or pause', 'Left, Right': 'Move 5 seconds on the timeline', Esc: 'Close menus and dialogs',
}));

$('aboutClose').addEventListener('click', () => $('about').close());
closeOnOutsideClick($('about'));
$('licensesBtn').addEventListener('click', async () => {
    try {
        openDialog('Licenses', el('pre', { textContent: await (await request('/api/licenses')).text() }), { width: 720 });
    } catch (err) {
        showError(err.message);
    }
});
$('systemInfoBtn').addEventListener('click', async () => {
    try {
        await copyText(await (await request('/api/system-info')).text(), 'System info copied');
    } catch (err) {
        showError(err.message);
    }
});

// ─── Menus, rail and keyboard ───────────────────────────────────────
const MENUS = {
    file: () => [
        { label: 'Import', action: chooseFile },
        { label: 'Recent files', action: openRecent },
        null,
        { label: 'Clear cache', action: clearCache },
        { label: 'Clear workspace', action: newWorkspace },
    ],
    edit: () => [{ label: 'Reset export settings', action: resetSettings }],
    presets: () => PRESETS.map(preset => ({ label: preset[0], action: () => applyPreset(preset) })),
    help: () => [
        { label: 'Guide', action: openGuide },
        { label: 'Keyboard shortcuts', action: openShortcuts },
        null,
        { label: 'About VideoForge', action: () => $('about').showModal() },
    ],
};
for (const button of document.querySelectorAll('[data-menu]')) {
    button.addEventListener('click', () => openMenu(button, MENUS[button.dataset.menu]()));
}

function newWorkspace() {
    importing++; // forget an import that is still opening
    clearWorkspace();
    removeEndedRows(); // running exports go on
}

const PAGES = { editor: () => $('preview').scrollIntoView(), queue: () => $('queue').focus(), presets: openPresets, history: openHistory, settings: openSettings };
document.querySelector('.rail').addEventListener('click', (e) => {
    const button = e.target.closest('[data-page]');
    if (button) PAGES[button.dataset.page]();
});

document.addEventListener('keydown', (e) => {
    if (document.querySelector('dialog[open]')) return;
    const action = (e.ctrlKey || e.metaKey) && { o: chooseFile, e: startExport, n: newWorkspace }[e.key.toLowerCase()];
    if (action) {
        e.preventDefault();
        action();
    } else if (e.key === ' ' && !e.target.closest('button, select, summary, input:not([type="range"])')) {
        e.preventDefault();
        player.toggle();
    }
});

settingsChanged();
checkStatus();
