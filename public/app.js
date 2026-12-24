/* ═══════════════════════════════════════════════════════════════
   VideoForge — Client Application (with AI Upscale support)
   Fixed: file import, video preview, menu items, conversion
   ═══════════════════════════════════════════════════════════════ */

const API = '';

// Names of files and folders are untrusted text
function escapeHtml(value) {
    const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(value ?? '').replace(/[&<>"']/g, c => entities[c]);
}

// State
let currentFileId = null;
let selectedFormat = 'mp4';
let upscaleOn = false;
let selectedScale = '2x';
let probeData = null;
let aiAvailable = false;

// DOM refs
const dropZone = document.getElementById('dropZone');
const fileInput = document.getElementById('fileInput');
const fileInfoPanel = document.getElementById('fileInfoPanel');
const fileNameEl = document.getElementById('fileName');
const fileSizeEl = document.getElementById('fileSize');
const probeInfoEl = document.getElementById('probeInfo');
const convertBtn = document.getElementById('convertBtn');
const progressWrap = document.getElementById('progressWrap');
const errorBox = document.getElementById('errorBox');
const errorText = document.getElementById('errorText');
const doneBox = document.getElementById('doneBox');
const timeBadge = document.getElementById('timeBadge');
const reportInput = document.getElementById('reportInput');
const reportOutput = document.getElementById('reportOutput');
const dlBtn = document.getElementById('dlBtn');
const newBtn = document.getElementById('newBtn');
const upscaleRow = document.getElementById('upscaleRow');
const upscaleOptions = document.getElementById('upscaleOptions');
const warningNotice = document.getElementById('warningNotice');
const warningText = document.getElementById('warningText');
const aiBadge = document.getElementById('aiBadge');

// Video preview elements
const videoPlayer = document.getElementById('videoPlayer');
const monitorOverlay = document.getElementById('monitorOverlay');
const monitorPlayBtn = document.getElementById('monitorPlayBtn');
const monitorPauseBtn = document.getElementById('monitorPauseBtn');
const timelineBar = document.getElementById('timelineBar');
const timelineScrub = document.getElementById('timelineScrub');
const timelineHead = document.getElementById('timelineHead');
const timecodeEl = document.getElementById('timecodeEl');

// ─── Check AI & GPU availability on load ─────────────────────────
let aiData = null;

async function checkAIStatus() {
    try {
        const res = await fetch(`${API}/api/ai-status`);
        const data = await res.json();
        aiData = data;
        if (data.checking || data.ffmpegFound === null || !data.encoders) setTimeout(checkAIStatus, 300);
        showEngineStatus(data);

        aiAvailable = !data.checking && data.available;
        if (aiBadge) {
            aiBadge.classList.toggle('ai-ready', aiAvailable);
            aiBadge.classList.toggle('ai-off', !aiAvailable && !data.checking);
            if (data.checking) aiBadge.textContent = 'Checking GPU…';
            else if (aiAvailable) aiBadge.textContent = `AI Ready (${data.gpu.name})`;
            else aiBadge.textContent = data.installed ? 'NO GPU' : 'AI not installed';
        }
        updateAIButtons();
        if (aiAvailable) showAIModels(data.models);
    } catch (e) {
        aiAvailable = false;
        aiData = { warning: 'Could not check if AI is installed.' };
        if (aiBadge) {
            aiBadge.textContent = 'AI status unknown';
            aiBadge.classList.remove('ai-ready');
            aiBadge.classList.add('ai-off');
        }
        updateAIButtons();
    }
}
checkAIStatus();

let ffmpegWarningShown = false;
function showEngineStatus({ ffmpegFound, encoders }) {
    if (ffmpegFound !== null) document.getElementById('engineBadge').textContent = ffmpegFound ? 'FFMPEG STABLE' : 'FFMPEG MISSING';
    if (ffmpegFound === false && !ffmpegWarningShown) {
        ffmpegWarningShown = true;
        showError('FFmpeg was not found, so files cannot be opened or exported.');
    }
    if (encoders && encoders.length === 0) {
        const select = document.getElementById('encoderSelect');
        select.options[0].disabled = true;
        select.options[0].textContent = 'Fast (GPU) – not available';
        select.value = 'cpu';
    }
}

// Look for the GPU again, for example after a driver update
async function recheckAI() {
    try {
        await fetch(`${API}/api/ai-check`, { method: 'POST' });
    } catch (e) { /* checkAIStatus reports it */ }
    checkAIStatus();
}
document.getElementById('aiCheckBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    recheckAI();
});

// 2x and 4x need Real-ESRGAN. Denoise and Sharpen are FFmpeg filters.
const AI_SCALES = ['2x', '4x'];

function updateAIButtons() {
    const checking = Boolean(aiData.checking);
    if (!checking) {
        if (!aiAvailable && AI_SCALES.includes(selectedScale)) selectedScale = null;
        if (aiAvailable && !selectedScale) selectedScale = '2x';
    }
    const reason = checking ? 'Checking GPU…' : aiData.warning || '';
    document.querySelectorAll('.scale-btn').forEach(btn => {
        btn.disabled = !aiAvailable && AI_SCALES.includes(btn.dataset.scale);
        btn.title = btn.disabled ? reason : '';
        btn.classList.toggle('active', btn.dataset.scale === selectedScale);
    });
    document.getElementById('aiNote').textContent = aiAvailable || checking ? reason : `${reason} Denoise and Sharpen still work.`;
    document.getElementById('aiCheckBtn').style.display = !checking && reason ? '' : 'none';
    showAIOptions();
}

// A model without its files cannot be chosen
function showAIModels(models) {
    const select = document.getElementById('aiModelSelect');
    for (const option of select.options) {
        option.dataset.label ??= option.textContent;
        option.disabled = !models[option.value];
        option.textContent = option.dataset.label + (option.disabled ? ' (not installed)' : '');
    }
    if (select.selectedOptions[0]?.disabled) select.value = [...select.options].find(option => !option.disabled).value;
}

// The model and light denoise only apply to 2x and 4x
function showAIOptions() {
    document.getElementById('aiOptions').style.display = aiAvailable && AI_SCALES.includes(selectedScale) ? '' : 'none';
}

// ─── Drag & Drop & Import Handler ──────────────────────────
if (dropZone) {
    dropZone.addEventListener('dragover', e => {
        e.preventDefault();
        dropZone.classList.add('dragover');
    });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
    dropZone.addEventListener('drop', e => {
        e.preventDefault();
        dropZone.classList.remove('dragover');
        if (e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]);
    });

    // Make the entire drop zone clickable to open file dialog
    dropZone.addEventListener('click', () => {
        fileInput.click();
    });
}

const importBtn = document.getElementById('importBtn');
if (importBtn) {
    importBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        fileInput.click();
    });
}

if (fileInput) {
    fileInput.addEventListener('change', () => {
        if (fileInput.files[0]) uploadFile(fileInput.files[0]);
    });
}

// ─── History & Recent Asset Persistence ────────────────────
function readStored(key) {
    try {
        return JSON.parse(localStorage.getItem(key)) || [];
    } catch (e) {
        return [];
    }
}

let library = { history: readStored('vf_history'), recent: readStored('vf_recent') };

// The desktop app keeps the lists in a file. localStorage is lost when the port changes.
window.videoforge?.loadLibrary().then(saved => { if (saved) library = saved; });

function saveLibrary() {
    localStorage.setItem('vf_history', JSON.stringify(library.history));
    localStorage.setItem('vf_recent', JSON.stringify(library.recent));
    window.videoforge?.saveLibrary(library);
}

function saveToHistory(id, jobData, format) {
    library.history.unshift({
        id,
        name: jobData.fileName,
        format: format.toUpperCase(),
        outputSize: jobData.outputSize || 0,
        conversionTime: jobData.conversionTime || '0',
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        date: new Date().toLocaleDateString()
    });
    library.history.length = Math.min(library.history.length, 30);
    saveLibrary();
}

function clearHistory() {
    library.history = [];
    saveLibrary();
}

async function clearServerCache() {
    try {
        showToast('Purging temp cache and clearing disk space…');
        const res = await fetch(`${API}/api/clear-cache`, { method: 'POST' });
        if (!res.ok) throw new Error('Failed to purge cache');
        const data = await res.json();
        clearHistory();
        clearRecent();
        showToast(`Cache purged! Freed ${formatBytes(data.freedBytes)} of disk storage.`);
        closeActiveModal();
    } catch (err) {
        showToast(`Error purging cache: ${err.message}`);
    }
}

function saveToRecent(fileData) {
    library.recent.unshift({
        id: fileData.id,
        name: fileData.originalName,
        size: fileData.size,
        ext: fileData.ext,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    });
    library.recent.length = Math.min(library.recent.length, 20);
    saveLibrary();
}

function clearRecent() {
    library.recent = [];
    saveLibrary();
}

// ─── Format buttons ─────────────────────────────────────────
document.querySelectorAll('.fmt-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.fmt-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        selectedFormat = btn.dataset.fmt;
    });
});

// ─── Upscale toggle ─────────────────────────────────────────
if (upscaleRow) {
    upscaleRow.addEventListener('click', () => {
        upscaleOn = !upscaleOn;
        upscaleRow.classList.toggle('on', upscaleOn);
        if (upscaleOptions) upscaleOptions.classList.toggle('show', upscaleOn);
    });
}

document.querySelectorAll('.scale-btn').forEach(btn => {
    btn.addEventListener('click', e => {
        e.stopPropagation();
        document.querySelectorAll('.scale-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        selectedScale = btn.dataset.scale;
        showAIOptions();

        // Auto-enable upscaling when any scale preset button is clicked
        upscaleOn = true;
        if (upscaleRow) upscaleRow.classList.add('on');
        if (upscaleOptions) upscaleOptions.classList.add('show');
    });
});

// ─── Remove file ────────────────────────────────────────────
const removeBtn = document.getElementById('fileRemoveBtn');
if (removeBtn) removeBtn.addEventListener('click', resetAll);

// ─── New file ───────────────────────────────────────────────
if (newBtn) newBtn.addEventListener('click', resetAll);

// ─── Convert ────────────────────────────────────────────────
if (convertBtn) convertBtn.addEventListener('click', startConvert);

// ─── Download ───────────────────────────────────────────────
if (dlBtn) {
    dlBtn.addEventListener('click', () => {
        if (!currentFileId) return;
        window.location.href = `${API}/api/download/${currentFileId}`;
    });
}

// ─── Menu bar functionality ─────────────────────────────────
(function setupMenus() {
    const menuItems = document.querySelectorAll('.menu-item');
    let activeMenu = null;
    let activeDropdown = null;

    const menuConfigs = {
        'File': [
            { label: 'Import Media...', icon: '📂', action: () => fileInput.click() },
            { label: 'Clear Cache & Temp Files', icon: '🧹', action: clearServerCache },
            { label: 'separator' },
            { label: 'Clear Workspace', icon: '🗑️', action: resetAll },
        ],
        'Edit': [
            { label: 'Reset Export Settings', icon: '↩️', action: resetExportSettings },
            { label: 'separator' },
            { label: 'Select All Formats', icon: '☑️', action: () => { /* placeholder */ } },
        ],
        'Queue': [
            { label: 'View Active Jobs', icon: '📋', action: () => { /* scroll to queue */ document.querySelector('.footer-bar')?.scrollIntoView({behavior: 'smooth'}); } },
            { label: 'Clear Completed', icon: '🧹', action: () => { if(doneBox) doneBox.classList.remove('show'); } },
        ],
        'Presets': [
            { label: 'Web Optimized (MP4 720p)', icon: '🌐', action: () => applyPreset('mp4', '1280x720', 'medium') },
            { label: 'High Quality (MP4 1080p)', icon: '🎬', action: () => applyPreset('mp4', '1920x1080', 'high') },
            { label: '4K Master (MP4 4K)', icon: '📺', action: () => applyPreset('mp4', '3840x2160', 'high') },
            { label: 'separator' },
            { label: 'Quick GIF', icon: '🖼️', action: () => applyPreset('gif', 'source', 'medium') },
            { label: 'Archive (MKV Lossless)', icon: '📦', action: () => applyPreset('mkv', 'source', 'high') },
        ],
        'Help': [
            { label: 'About VideoForge', icon: 'ℹ️', action: showAboutDialog },
            { label: 'General FAQ & Guide', icon: '❓', action: openFaqModal },
            { label: 'separator' },
            { label: 'Keyboard Shortcuts', icon: '⌨️', action: () => showToast('Ctrl+O: Import | Ctrl+E: Export | Ctrl+N: New') },
        ],
    };

    function closeActiveMenu() {
        if (activeDropdown) {
            activeDropdown.remove();
            activeDropdown = null;
        }
        if (activeMenu) {
            activeMenu.classList.remove('menu-active');
            activeMenu = null;
        }
    }

    menuItems.forEach(item => {
        item.addEventListener('click', (e) => {
            e.stopPropagation();
            const label = item.textContent.trim();
            const config = menuConfigs[label];
            if (!config) return;

            if (activeMenu === item) {
                closeActiveMenu();
                return;
            }

            closeActiveMenu();

            activeMenu = item;
            item.classList.add('menu-active');

            const dropdown = document.createElement('div');
            dropdown.className = 'menu-dropdown';

            config.forEach(entry => {
                if (entry.label === 'separator') {
                    const sep = document.createElement('div');
                    sep.className = 'menu-separator';
                    dropdown.appendChild(sep);
                    return;
                }

                const menuBtn = document.createElement('div');
                menuBtn.className = 'menu-dropdown-item';
                if (entry.disabled && entry.disabled()) menuBtn.classList.add('disabled');

                menuBtn.innerHTML = `<span class="menu-dropdown-icon">${entry.icon || ''}</span><span>${entry.label}</span>`;
                menuBtn.addEventListener('click', (ev) => {
                    ev.stopPropagation();
                    if (entry.disabled && entry.disabled()) return;
                    closeActiveMenu();
                    entry.action();
                });
                dropdown.appendChild(menuBtn);
            });

            const rect = item.getBoundingClientRect();
            dropdown.style.position = 'fixed';
            dropdown.style.top = (rect.bottom + 2) + 'px';
            dropdown.style.left = rect.left + 'px';
            document.body.appendChild(dropdown);
            activeDropdown = dropdown;
        });
    });

    document.addEventListener('click', () => closeActiveMenu());
})();

// ─── Video Preview Player ───────────────────────────────────
function showMonitorMessage(title, text) {
    videoPlayer.style.display = 'none';
    if (!monitorOverlay) return;
    Object.assign(monitorOverlay.style, { display: 'flex', flexDirection: 'column', gap: '8px', padding: '20px', textAlign: 'center' });
    monitorOverlay.innerHTML = `
        <div style="font-size: 28px; margin-bottom: 2px;">🎬</div>
        <div style="font-size: 14px; font-weight: 700; color: #f39c12;">${escapeHtml(title)}</div>
        <div style="font-size: 12px; color: var(--text-secondary); max-width: 520px; line-height: 1.5;">${escapeHtml(text)}</div>
    `;
}

// Play the original if possible, otherwise a short clip made by the server
function setupVideoPreview(id, preview) {
    if (!videoPlayer) return;
    let usingClip = preview === 'clip';

    const load = () => {
        videoPlayer.src = `${API}/api/${usingClip ? 'preview' : 'stream'}/${id}`;
        videoPlayer.preload = 'metadata';
        if (usingClip) showMonitorMessage('Preparing preview…', 'You can export without waiting for it.');
    };

    videoPlayer.onerror = () => {
        if (id !== currentFileId || !videoPlayer.getAttribute('src')) return;
        if (usingClip) return showMonitorMessage('No preview for this file', 'You can still export it.');
        usingClip = true; // the player could not open the original after all
        load();
    };

    videoPlayer.onloadedmetadata = () => {
        videoPlayer.style.display = 'block';
        if (monitorOverlay) monitorOverlay.style.display = 'none';
        updateTimecode(0, videoPlayer.duration);
    };

    videoPlayer.ontimeupdate = () => {
        if (!videoPlayer.duration) return;
        const pct = (videoPlayer.currentTime / videoPlayer.duration) * 100;
        if (timelineScrub) timelineScrub.style.width = pct + '%';
        if (timelineHead) timelineHead.style.left = pct + '%';
        updateTimecode(videoPlayer.currentTime, videoPlayer.duration);
    };

    videoPlayer.onended = () => {
        if (monitorPlayBtn) monitorPlayBtn.style.display = '';
        if (monitorPauseBtn) monitorPauseBtn.style.display = 'none';
    };

    load();
}

if (monitorPlayBtn) {
    monitorPlayBtn.addEventListener('click', () => {
        if (videoPlayer && videoPlayer.src && videoPlayer.readyState >= 1) {
            videoPlayer.play();
            monitorPlayBtn.style.display = 'none';
            if (monitorPauseBtn) monitorPauseBtn.style.display = '';
        }
    });
}

if (monitorPauseBtn) {
    monitorPauseBtn.addEventListener('click', () => {
        if (videoPlayer) {
            videoPlayer.pause();
            monitorPauseBtn.style.display = 'none';
            if (monitorPlayBtn) monitorPlayBtn.style.display = '';
        }
    });
}

// Timeline seek
if (timelineBar) {
    timelineBar.addEventListener('click', (e) => {
        if (!videoPlayer || !videoPlayer.duration) return;
        const rect = timelineBar.getBoundingClientRect();
        const pct = (e.clientX - rect.left) / rect.width;
        videoPlayer.currentTime = pct * videoPlayer.duration;
    });
}

function updateTimecode(current, total) {
    if (!timecodeEl) return;
    timecodeEl.textContent = `${formatTimecode(current)} / ${formatTimecode(total)}`;
}

function formatTimecode(seconds) {
    if (!seconds || isNaN(seconds)) return '00:00:00';
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = Math.floor(seconds % 60);
    return `${h.toString().padStart(2, '0')}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

// ═══════════════════════════════════════════════════════════════

function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return (bytes / Math.pow(k, i)).toFixed(1) + ' ' + units[i];
}

function formatDuration(seconds) {
    if (!seconds || seconds === 'N/A') return 'N/A';
    const s = parseFloat(seconds);
    const m = Math.floor(s / 60);
    const sec = Math.floor(s % 60);
    if (m > 0) return `${m}m ${sec}s`;
    return `${sec}s`;
}

let currentOriginalBaseName = '';
let currentOriginalName = '';

function sanitizeOutputName(name, fallbackName = 'output') {
    if (!name || typeof name !== 'string') return fallbackName;
    let clean = name.replace(/[\\/:*?"<>|]/g, '_').trim();
    clean = clean.replace(/^[.\s]+|[.\s]+$/g, '');
    if (!clean) return fallbackName;
    return clean;
}

// The desktop app opens the file where it is. A browser has to send a copy.
async function sendToServer(file) {
    const imported = await window.videoforge?.importFile(file);
    if (imported?.error) throw new Error(imported.error);
    if (imported) return imported;

    const formData = new FormData();
    formData.append('video', file);
    const res = await fetch(`${API}/api/upload`, { method: 'POST', body: formData });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    return data;
}

// ─── Upload File ────────────────────────────────────────────
async function uploadFile(file) {
    resetUI();
    fileNameEl.textContent = file.name;
    fileSizeEl.textContent = formatBytes(file.size);
    fileInfoPanel.classList.add('show');
    dropZone.style.display = 'none';

    // Auto-populate Output Name input with original filename without extension
    const lastDotIndex = file.name.lastIndexOf('.');
    const baseName = lastDotIndex > 0 ? file.name.substring(0, lastDotIndex) : file.name;
    currentOriginalBaseName = baseName;
    currentOriginalName = file.name;

    const outputNameInput = document.getElementById('outputNameInput');
    if (outputNameInput) {
        outputNameInput.value = baseName;
    }

    probeInfoEl.innerHTML = '<div class="probe-loading"><span class="spinner"></span> Analyzing…</div>';

    try {
        const data = await sendToServer(file);
        currentFileId = data.id;
        saveToRecent(data);

        // Probe file
        probeInfoEl.innerHTML = '<div class="probe-loading"><span class="spinner"></span> Analyzing video metadata…</div>';

        const probeRes = await fetch(`${API}/api/probe/${data.id}`);
        if (!probeRes.ok) {
            const err = await probeRes.json();
            throw new Error(err.error || 'Failed to analyze file');
        }

        probeData = await probeRes.json();
        renderProbeInfo(probeData);

        setupVideoPreview(data.id, probeData.preview);

        convertBtn.disabled = false;
        showToast('File ready for conversion');

    } catch (err) {
        showError(err.message);
        probeInfoEl.innerHTML = '';
    }
}

function renderProbeInfo(info) {
    let html = '<div class="probe-grid">';

    html += probeItem('Container', info.container);
    html += probeItem('Duration', formatDuration(info.duration));
    html += probeItem('Bitrate', info.bitrate !== 'N/A' ? info.bitrate + ' kbps' : 'N/A');
    html += probeItem('File Size', formatBytes(info.size));

    if (info.video) {
        html += probeItem('Video Codec', info.video.codecShort);
        html += probeItem('Resolution', info.video.width + '×' + info.video.height);
        html += probeItem('FPS', info.video.fps);
        html += probeItem('Pixel Fmt', info.video.pixelFormat);
    }

    if (info.audio) {
        html += probeItem('Audio Codec', info.audio.codecShort);
        html += probeItem('Sample Rate', info.audio.sampleRate + ' Hz');
        html += probeItem('Channels', info.audio.channels);
    }

    html += '</div>';

    if (info.preview === 'clip') {
        html += `<div style="margin-top: 12px; background: rgba(243, 156, 18, 0.12); border: 1px solid rgba(243, 156, 18, 0.35); border-radius: var(--radius); padding: 10px 14px; font-size: 12px; color: var(--text-primary); line-height: 1.4;">
            <strong>💡 Short preview:</strong> The player cannot open this format, so the monitor shows the first ${Number(info.clipSeconds)} seconds. Exports always use the whole file.
        </div>`;
    }

    html += `<div style="margin-top: 10px; display: flex; justify-content: flex-end;">
        <button class="vf-mini-btn" id="copyProbeBtn" type="button">📋 Copy Stream Data</button>
    </div>`;
    probeInfoEl.innerHTML = html;

    const copyBtn = document.getElementById('copyProbeBtn');
    if (copyBtn) {
        copyBtn.addEventListener('click', () => {
            const summary = `Asset: ${fileNameEl ? fileNameEl.textContent : 'File'}\nContainer: ${info.container}\nDuration: ${formatDuration(info.duration)}\nSize: ${formatBytes(info.size)}\nVideo: ${info.video ? info.video.codecShort + ' ' + info.video.width + 'x' + info.video.height + ' @ ' + info.video.fps + 'fps' : 'N/A'}\nAudio: ${info.audio ? info.audio.codecShort + ' ' + info.audio.sampleRate + 'Hz' : 'N/A'}`;
            navigator.clipboard.writeText(summary);
            showToast('Technical stream data copied to clipboard!');
        });
    }
}

function probeItem(label, value) {
    return `<div class="probe-item"><div class="probe-label">${label}</div><div class="probe-value">${escapeHtml(value)}</div></div>`;
}

// Global window drag-and-drop handler
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
    e.preventDefault();
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        uploadFile(e.dataTransfer.files[0]);
    }
});

// ─── Start Conversion ───────────────────────────────────────
async function startConvert() {
    if (!currentFileId) return;
    if (upscaleOn && !selectedScale) {
        showError('Choose Denoise or Sharpen, or turn off Neural Super-Resolution. The AI options are not available.');
        return;
    }

    const id = currentFileId;
    const format = selectedFormat;
    hideError();
    hideWarning();
    convertBtn.style.display = 'none';
    doneBox.classList.remove('show');

    // Determine if this is an AI upscale request
    const isAIUpscale = upscaleOn && AI_SCALES.includes(selectedScale);
    const deinterlaceChecked = document.getElementById('deinterlaceCheck')?.checked || false;

    // Get and sanitize custom output name
    const outputNameInput = document.getElementById('outputNameInput');
    const userSpecifiedName = outputNameInput ? outputNameInput.value : '';
    const sanitizedName = sanitizeOutputName(userSpecifiedName, currentOriginalBaseName || 'video');

    try {
        const body = {
            id,
            format,
            outputName: sanitizedName,
            resolution: document.getElementById('resSelect').value,
            quality: document.getElementById('qualSelect').value,
            upscale: upscaleOn,
            upscaleMode: selectedScale || undefined,
            aiUpscale: isAIUpscale,
            deinterlace: deinterlaceChecked,
            aiModel: document.getElementById('aiModelSelect').value,
            denoise: document.getElementById('aiDenoiseCheck').checked,
            encoder: document.getElementById('encoderSelect').value,
        };

        const isAudioFormat = document.querySelector(`.fmt-btn[data-fmt="${format}"]`).classList.contains('fmt-audio');
        let estimate = '';
        if (isAIUpscale && !isAudioFormat && format !== 'gif') {
            estimate = await confirmAITime(body);
            if (estimate === null) {
                if (id === currentFileId) convertBtn.style.display = '';
                return;
            }
        }

        const res = await fetch(`${API}/api/convert`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });

        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.error || 'Conversion failed');
        }

        showToast(`Conversion started… ${estimate}`);

        addQueueRow(id, currentOriginalName, format, probeData);

    } catch (err) {
        if (id === currentFileId) convertBtn.style.display = '';
        showError(err.message);
    }
}

// ─── Time estimate for AI exports ───────────────────────────
const LONG_EXPORT_SECONDS = 30 * 60;

/** Time a few frames. Returns a text with the estimate, or null if the user says no. */
async function confirmAITime(body) {
    convertBtn.style.display = '';
    convertBtn.disabled = true;
    convertBtn.textContent = 'TIMING A FEW FRAMES…';
    let data;
    try {
        const res = await fetch(`${API}/api/ai-estimate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not estimate the time');
    } finally {
        convertBtn.disabled = !currentFileId;
        convertBtn.textContent = 'START EXPORT';
    }

    if (data.busy) {
        const text = 'Another AI export is running, so the time cannot be measured now. Add this one to the queue anyway?';
        if (!await askToStart(text)) return null;
        if (body.id === currentFileId) convertBtn.style.display = 'none';
        return '';
    }
    const time = `Estimated time: ${formatEstimate(data.seconds)}`;
    if (data.seconds > LONG_EXPORT_SECONDS && !await askToStart(`${time} for ${data.frames} frames. Start anyway?`)) return null;
    if (body.id === currentFileId) convertBtn.style.display = 'none';
    return time;
}

function formatEstimate(seconds) {
    if (seconds < 60) return 'under 1 min';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `about ${minutes} min`;
    return `about ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

function askToStart(text) {
    closeActiveModal();
    return new Promise((resolve) => {
        const modal = document.createElement('div');
        modal.className = 'vf-modal-overlay';
        modal.id = 'vfActiveModal';
        modal.innerHTML = `
            <div class="vf-modal vf-modal-md">
                <div class="vf-modal-header"><div class="vf-modal-title">⏱️ Long export</div></div>
                <div class="vf-modal-body"><p class="vf-modal-desc">${escapeHtml(text)}</p></div>
                <div class="vf-modal-footer">
                    <button class="vf-btn vf-btn-primary" type="button">Start export</button>
                    <button class="vf-btn vf-btn-secondary" type="button">Cancel</button>
                </div>
            </div>
        `;
        const answer = (yes) => { modal.remove(); resolve(yes); };
        modal.querySelector('.vf-btn-primary').addEventListener('click', () => answer(true));
        modal.querySelector('.vf-btn-secondary').addEventListener('click', () => answer(false));
        document.body.appendChild(modal);
    });
}

// ─── Encode queue: one row per export ───────────────────────
const queueRows = new Map(); // id → { el, format, probe, active }
let pollTimer = null;
let failedPolls = 0;

function addQueueRow(id, name, format, probe) {
    queueRows.get(id)?.el.remove();
    const el = document.getElementById('queueRowTemplate').content.firstElementChild.cloneNode(true);
    const nameEl = el.querySelector('.name-col');
    nameEl.textContent = nameEl.title = name;
    el.querySelector('.status-col').textContent = 'Queued';
    el.querySelector('.cancel-btn').addEventListener('click', () => cancelExport(id));
    progressWrap.appendChild(el);
    queueRows.set(id, { el, format, probe, active: true });
    progressWrap.classList.add('show');
    schedulePoll(0);
}

function removeQueueRow(id) {
    queueRows.get(id)?.el.remove();
    queueRows.delete(id);
    progressWrap.classList.toggle('show', queueRows.size > 0);
}

// Cancelled rows stay visible until the next import or export
function removeFinishedRows() {
    for (const [id, row] of queueRows) if (!row.active) removeQueueRow(id);
}

async function cancelExport(id) {
    const row = queueRows.get(id);
    const button = row.el.querySelector('.cancel-btn');
    button.disabled = true;
    button.textContent = 'Cancelling…';
    try {
        const res = await fetch(`${API}/api/cancel/${id}`, { method: 'POST' });
        // 409: it ended just before the click, and the next poll shows the result
        if (!res.ok && res.status !== 409) throw new Error((await res.json()).error);
    } catch (err) {
        button.disabled = false;
        button.textContent = 'Cancel';
        showError(`Could not cancel: ${err.message}`);
    }
}

function schedulePoll(delay) {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(pollJobs, delay);
}

async function pollJobs() {
    try {
        const res = await fetch(`${API}/api/jobs`);
        if (!res.ok) throw new Error('Server error');
        const states = await res.json();
        failedPolls = 0;
        for (const [id, row] of queueRows) {
            if (!row.active) continue;
            if (states[id]) updateQueueRow(id, row, states[id]);
            else endExport(id, row, { status: 'error', error: 'This export is no longer known to the server.' });
        }
    } catch (err) {
        if (++failedPolls === 5) showError('Lost connection to server. Trying again…');
    }
    if ([...queueRows.values()].some(row => row.active)) schedulePoll(500);
}

function updateQueueRow(id, row, data) {
    if (data.status !== 'queued' && data.status !== 'converting') return endExport(id, row, data);

    const running = data.status === 'converting';
    const status = row.el.querySelector('.status-col');
    status.textContent = status.title = data.stage;
    row.el.querySelector('.progress-bar').style.width = `${data.progress}%`;
    row.el.querySelector('.progress-pct').textContent = `${data.progress}%`;
    row.el.querySelector('.detail-col').textContent = running
        ? [formatClock(data.elapsed), data.speed || '–', `ETA ${data.eta === null ? '–' : formatClock(data.eta)}`, data.encoder].filter(Boolean).join(' • ')
        : 'Waiting';
}

function endExport(id, row, data) {
    row.active = false;
    const isCurrent = id === currentFileId;

    if (data.status === 'done') {
        removeQueueRow(id);
        saveToHistory(id, data, row.format);
        if (isCurrent) showDoneBox(data, row);
        showToast(`Export complete: ${data.outputFileName}`);
        return;
    }

    if (isCurrent) convertBtn.style.display = ''; // allow exporting again
    if (data.status === 'cancelled') {
        row.el.querySelector('.status-col').textContent = 'Cancelled';
        row.el.querySelector('.progress-bar').style.width = '0%';
        row.el.querySelector('.progress-pct').textContent = '';
        row.el.querySelector('.detail-col').textContent = '';
        row.el.querySelector('.cancel-btn').remove();
        showToast('Export cancelled');
    } else {
        const name = row.el.querySelector('.name-col').textContent;
        removeQueueRow(id);
        showError(`${name}: ${data.error || 'Conversion failed'}`);
    }
}

function formatClock(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.floor((seconds % 3600) / 60);
    const s = String(Math.floor(seconds % 60)).padStart(2, '0');
    return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// ─── Show Done Box ──────────────────────────────────────────
function showDoneBox(data, { format, probe }) {
    timeBadge.textContent = `Completed in ${data.conversionTime || '?'}s`;

    // Show warning if present (e.g., AI fallback)
    if (data.warning) {
        showWarning(data.warning);
    }

    // Build input report
    let inputHtml = '';
    if (probe) {
        inputHtml += reportRow('Format', probe.container);
        inputHtml += reportRow('Duration', formatDuration(probe.duration));
        if (probe.video) {
            inputHtml += reportRow('Resolution', probe.video.width + '×' + probe.video.height);
            inputHtml += reportRow('Codec', probe.video.codecShort);
        }
        inputHtml += reportRow('Size', formatBytes(probe.size));
    }
    reportInput.innerHTML = inputHtml;

    // Build output report
    let outHtml = '';
    outHtml += reportRow('Format', format.toUpperCase());
    if (data.outputInfo) {
        outHtml += reportRow('Duration', formatDuration(data.outputInfo.duration));
        if (data.outputInfo.video) {
            outHtml += reportRow('Resolution', data.outputInfo.video.width + '×' + data.outputInfo.video.height);
            outHtml += reportRow('Codec', data.outputInfo.video.codec);
        }
        outHtml += reportRow('Bitrate', (data.outputInfo.bitrate || 'N/A') + ' kbps');
    }
    outHtml += reportRow('Size', formatBytes(data.outputSize));
    if (data.encoder) outHtml += reportRow('Encoder', data.encoder);
    if (data.damaged?.length) outHtml += reportRow('Damaged source', formatDamage(data.damaged));
    outHtml += reportRow('Saved to', data.outputPath);
    reportOutput.innerHTML = outHtml;

    doneBox.classList.add('show');
}

/** Damaged times of the source, like "0:12, 1:05–1:09". */
function formatDamage(ranges) {
    const shown = ranges.slice(0, 40).map(({ from, to }) => {
        const [a, b] = [formatClock(from), formatClock(to)];
        return a === b ? a : `${a}–${b}`;
    });
    return shown.join(', ') + (ranges.length > 40 ? ` and ${ranges.length - 40} more` : '');
}

function reportRow(label, value) {
    return `<div class="report-item"><span class="rl">${label}</span><span class="rv">${escapeHtml(value)}</span></div>`;
}

// ─── Warning notice ─────────────────────────────────────────
function showWarning(msg) {
    if (warningNotice && warningText) {
        warningText.textContent = msg;
        warningNotice.classList.add('show');
    }
}

function hideWarning() {
    if (warningNotice) {
        warningNotice.classList.remove('show');
    }
}

// ─── Toast notifications ────────────────────────────────────
function showToast(msg) {
    // Remove existing toast
    const existing = document.querySelector('.toast-notification');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.className = 'toast-notification';
    toast.textContent = msg;
    document.body.appendChild(toast);

    // Animate in
    requestAnimationFrame(() => {
        toast.classList.add('show');
    });

    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 3000);
}

// ─── Preset application ────────────────────────────────────
function applyPreset(format, resolution, quality, deinterlace = false) {
    // Set format
    document.querySelectorAll('.fmt-btn').forEach(b => b.classList.remove('active'));
    const fmtBtn = document.querySelector(`.fmt-btn[data-fmt="${format}"]`);
    if (fmtBtn) { fmtBtn.classList.add('active'); selectedFormat = format; }

    // Set resolution
    const resSelect = document.getElementById('resSelect');
    if (resSelect) resSelect.value = resolution;

    // Set quality
    const qualSelect = document.getElementById('qualSelect');
    if (qualSelect) qualSelect.value = quality;

    // Set deinterlace
    const deinterlaceCheck = document.getElementById('deinterlaceCheck');
    if (deinterlaceCheck) deinterlaceCheck.checked = !!deinterlace;

    showToast(`Preset applied: ${format.toUpperCase()} ${resolution === 'source' ? '' : resolution} ${quality}`);
}

function resetExportSettings() {
    applyPreset('mp4', 'source', 'medium');
    if (upscaleOn) {
        upscaleOn = false;
        if (upscaleRow) upscaleRow.classList.remove('on');
        if (upscaleOptions) upscaleOptions.classList.remove('show');
    }
    showToast('Export settings reset to defaults');
}

function showAboutDialog() {
    openAboutModal();
}

function openAboutModal() {
    closeActiveModal();

    const modal = document.createElement('div');
    modal.className = 'vf-modal-overlay vf-glass-overlay';
    modal.id = 'vfActiveModal';

    modal.innerHTML = `
        <div class="vf-modal vf-modal-md vf-modal-glass">
            <div class="vf-modal-header" style="background: rgba(0, 0, 0, 0.3); border-bottom: 1px solid rgba(255, 255, 255, 0.1);">
                <div class="vf-modal-title">✨ About VideoForge Workstation</div>
                <button class="vf-modal-close" type="button">✕</button>
            </div>
            <div class="vf-modal-body" style="text-align: center; padding: 28px 24px;">
                <img src="logo.png" alt="VideoForge Logo" class="vf-about-logo">
                <h3 style="font-size: 22px; font-weight: 800; color: var(--text-primary); margin-bottom: 4px; letter-spacing: -0.02em;">
                    VideoForge 
                    <span style="font-size: 11px; font-family: var(--font-mono); background: rgba(243, 156, 18, 0.2); color: #f39c12; border: 1px solid rgba(243, 156, 18, 0.4); border-radius: 12px; padding: 3px 10px; font-weight: 700; vertical-align: middle; margin-left: 6px;">v1.0.0 (Build 2026.1)</span>
                </h3>
                <p style="font-size: 12px; color: var(--text-muted); margin-bottom: 20px;">Next-Generation Video Transcoding & AI Super-Resolution Workstation</p>

                <div class="vf-glass-card">
                    <p style="margin-bottom: 10px;">
                        <strong style="color: var(--text-primary);">👨‍💻 Lead Developer:</strong> <span style="color: var(--accent); font-weight: 700;">Soubhik Sadhu</span>
                    </p>
                    <p style="margin-bottom: 10px;">
                        <strong style="color: var(--text-primary);">🎬 Built For Legacy Media:</strong> Engineered to transcode and recover <strong>old/legacy media files</strong> (such as <code>.dat</code>, <code>.vob</code>, <code>.flv</code>, <code>.3gp</code>, <code>.avi</code>, <code>.mpeg</code>) that are unsupported or fail to open in modern editors like <strong>Adobe Premiere Pro</strong> or <strong>After Effects</strong>.
                    </p>
                    <p style="margin-bottom: 0;">
                        <strong style="color: var(--text-primary);">💖 Open Source & Community Driven:</strong> VideoForge is completely free to use! If you encounter any issues or want to enhance functionality, feel free to contribute on GitHub.
                    </p>
                </div>

                <div style="display: flex; align-items: center; justify-content: center; gap: 12px;">
                    <a href="https://github.com/SoubhLance/VideoForge" target="_blank" rel="noopener noreferrer" class="vf-btn vf-btn-primary" style="display: inline-flex; align-items: center; gap: 8px; text-decoration: none; padding: 10px 22px; font-size: 13px; font-weight: 600; border-radius: 6px; box-shadow: 0 4px 14px rgba(243, 156, 18, 0.3);">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z"/></svg>
                        GitHub: SoubhLance/VideoForge
                    </a>
                </div>
            </div>
            <div class="vf-modal-footer" style="background: rgba(0, 0, 0, 0.3); border-top: 1px solid rgba(255, 255, 255, 0.1);">
                <button class="vf-btn vf-btn-secondary vf-modal-cancel" type="button">Close</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    modal.querySelector('.vf-modal-close').addEventListener('click', closeActiveModal);
    modal.querySelector('.vf-modal-cancel').addEventListener('click', closeActiveModal);
    modal.addEventListener('click', e => { if (e.target === modal) closeActiveModal(); });
}

// ─── Helpers ────────────────────────────────────────────────
function showError(msg) {
    if (errorText) errorText.textContent = msg;
    if (errorBox) errorBox.classList.add('show');
}

function hideError() {
    if (errorBox) errorBox.classList.remove('show');
}

function resetUI() {
    hideError();
    hideWarning();
    if (doneBox) doneBox.classList.remove('show');
    removeFinishedRows(); // running exports stay in the queue
    if (convertBtn) { convertBtn.style.display = ''; convertBtn.disabled = true; }
    probeData = null;
}

function resetAll() {
    currentFileId = null;
    resetUI();
    if (fileInfoPanel) fileInfoPanel.classList.remove('show');
    if (dropZone) dropZone.style.display = '';
    if (fileInput) fileInput.value = '';

    // Reset video preview
    if (videoPlayer) {
        videoPlayer.pause();
        videoPlayer.removeAttribute('src');
        videoPlayer.load();
        videoPlayer.style.display = 'none';
    }
    if (monitorOverlay) monitorOverlay.style.display = '';
    if (monitorPlayBtn) monitorPlayBtn.style.display = '';
    if (monitorPauseBtn) monitorPauseBtn.style.display = 'none';
    if (timelineScrub) timelineScrub.style.width = '0%';
    if (timelineHead) timelineHead.style.left = '0%';
    if (timecodeEl) timecodeEl.textContent = '00:00:00 / 00:00:00';

}

// ─── Keyboard shortcuts ─────────────────────────────────────
document.addEventListener('keydown', (e) => {
    // Ctrl+O => Import
    if (e.ctrlKey && e.key === 'o') {
        e.preventDefault();
        fileInput.click();
    }
    // Ctrl+E => Export/Convert
    if (e.ctrlKey && e.key === 'e') {
        e.preventDefault();
        if (convertBtn && !convertBtn.disabled) startConvert();
    }
    // Ctrl+N => New/Clear
    if (e.ctrlKey && e.key === 'n') {
        e.preventDefault();
        resetAll();
    }
    // Escape => close menus & active modals
    if (e.key === 'Escape') {
        document.dispatchEvent(new Event('click'));
        closeFolderBrowser();
        closeActiveModal();
    }
});

// ─── Sidebar navigation & Actions ──────────────────────────
document.querySelectorAll('.sidebar-item').forEach(item => {
    item.addEventListener('click', () => {
        document.querySelectorAll('.sidebar-item').forEach(i => i.classList.remove('active'));
        item.classList.add('active');

        const action = item.dataset.action || item.textContent.trim().toLowerCase();
        handleSidebarAction(action);
    });
});

function handleSidebarAction(action) {
    switch (action) {
        case 'media':
            if (fileInfoPanel && fileInfoPanel.classList.contains('show')) {
                fileInfoPanel.scrollIntoView({ behavior: 'smooth' });
                showToast('Viewing active media workstation');
            } else {
                if (dropZone) dropZone.scrollIntoView({ behavior: 'smooth' });
                fileInput.click();
            }
            break;

        case 'queue':
            const queueEl = document.querySelector('.footer-bar');
            if (queueEl) {
                queueEl.scrollIntoView({ behavior: 'smooth' });
                queueEl.classList.add('glow-pulse');
                setTimeout(() => queueEl.classList.remove('glow-pulse'), 1500);
            }
            showToast('Encode Queue monitor focused');
            break;

        case 'presets':
            openPresetsModal();
            break;

        case 'convert':
            const inspector = document.querySelector('.inspector');
            if (inspector) inspector.scrollIntoView({ behavior: 'smooth' });
            if (currentFileId) {
                if (convertBtn) {
                    convertBtn.classList.add('glow-pulse');
                    setTimeout(() => convertBtn.classList.remove('glow-pulse'), 1500);
                }
                showToast('Export Settings focused. Click START EXPORT to process.');
            } else {
                showToast('Please import a media asset first to start conversion');
                if (dropZone) dropZone.classList.add('glow-pulse');
                setTimeout(() => dropZone && dropZone.classList.remove('glow-pulse'), 1500);
            }
            break;

        case 'upscale':
            upscaleOn = true;
            if (upscaleRow) upscaleRow.classList.add('on');
            if (upscaleOptions) upscaleOptions.classList.add('show');
            const upscaleEl = document.getElementById('upscaleRow');
            if (upscaleEl) {
                upscaleEl.scrollIntoView({ behavior: 'smooth' });
                upscaleEl.classList.add('glow-pulse');
                setTimeout(() => upscaleEl.classList.remove('glow-pulse'), 1500);
            }
            showToast(aiAvailable ? 'Neural Super-Resolution AI enabled' : 'AI upscaling is not available');
            break;

        case 'history':
            openHistoryModal();
            break;

        case 'recent':
            openRecentModal();
            break;

        case 'settings':
            openSettingsModal();
            break;

        default:
            break;
    }
}

// ─── Workspace Modal Dialogs ────────────────────────────────
function closeActiveModal() {
    const activeModal = document.getElementById('vfActiveModal');
    if (activeModal) activeModal.remove();
}

function openPresetsModal() {
    closeActiveModal();

    const modal = document.createElement('div');
    modal.className = 'vf-modal-overlay';
    modal.id = 'vfActiveModal';

    modal.innerHTML = `
        <div class="vf-modal vf-modal-md">
            <div class="vf-modal-header">
                <div class="vf-modal-title">⚡ Quick Presets Library</div>
                <button class="vf-modal-close" type="button">✕</button>
            </div>
            <div class="vf-modal-body">
                <p class="vf-modal-desc">Choose a pre-configured production preset to instantly optimize export settings:</p>
                <div class="vf-preset-grid">
                    <div class="vf-preset-card" data-fmt="mp4" data-res="1920x1080" data-qual="high" data-deinterlace="true">
                        <div class="preset-badge master">PREMIERE PRO</div>
                        <div class="preset-name">🎬 Premiere / After Effects Ready</div>
                        <div class="preset-desc">MP4 H.264 • 1080p • YADIF Deinterlaced • Fixes legacy VCD/DAT/VOB for Adobe timeline</div>
                    </div>
                    <div class="vf-preset-card" data-fmt="mp4" data-res="1280x720" data-qual="medium">
                        <div class="preset-badge">FAST</div>
                        <div class="preset-name">🌐 Web Optimized</div>
                        <div class="preset-desc">MP4 H.264 • 720p • Balanced bitrate for web streaming</div>
                    </div>
                    <div class="vf-preset-card" data-fmt="mp4" data-res="3840x2160" data-qual="high">
                        <div class="preset-badge ultra">4K ULTRA</div>
                        <div class="preset-name">📺 4K UHD Workstation</div>
                        <div class="preset-desc">MP4 H.264 • 3840x2160 • Pristine 4K resolution master</div>
                    </div>
                    <div class="vf-preset-card" data-fmt="mp3" data-res="source" data-qual="high">
                        <div class="preset-badge">AUDIO</div>
                        <div class="preset-name">🎵 Extract 320k MP3 Audio</div>
                        <div class="preset-desc">MP3 Audio • 320 kbps High Bitrate • Fast audio extraction</div>
                    </div>
                    <div class="vf-preset-card" data-fmt="wav" data-res="source" data-qual="high">
                        <div class="preset-badge">STUDIO</div>
                        <div class="preset-name">🔊 Extract Lossless WAV Audio</div>
                        <div class="preset-desc">WAV Audio • 16-bit PCM Uncompressed • Studio master audio</div>
                    </div>
                    <div class="vf-preset-card" data-fmt="gif" data-res="source" data-qual="medium">
                        <div class="preset-badge">ANIMATION</div>
                        <div class="preset-name">🖼️ High-FPS GIF</div>
                        <div class="preset-desc">Animated GIF • Lanczos palette • Loopable playback</div>
                    </div>
                    <div class="vf-preset-card" data-fmt="mkv" data-res="source" data-qual="high">
                        <div class="preset-badge">ARCHIVE</div>
                        <div class="preset-name">📦 MKV Lossless Container</div>
                        <div class="preset-desc">Matroska MKV • Source Resolution • Uncompressed multi-track</div>
                    </div>
                </div>
            </div>
            <div class="vf-modal-footer">
                <button class="vf-btn vf-btn-secondary vf-modal-cancel" type="button">Close</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    modal.querySelector('.vf-modal-close').addEventListener('click', closeActiveModal);
    modal.querySelector('.vf-modal-cancel').addEventListener('click', closeActiveModal);
    modal.addEventListener('click', e => { if (e.target === modal) closeActiveModal(); });

    modal.querySelectorAll('.vf-preset-card').forEach(card => {
        card.addEventListener('click', () => {
            applyPreset(card.dataset.fmt, card.dataset.res, card.dataset.qual, card.dataset.deinterlace === 'true');
            closeActiveModal();
        });
    });
}

function openHistoryModal() {
    closeActiveModal();

    const history = library.history;
    const modal = document.createElement('div');
    modal.className = 'vf-modal-overlay';
    modal.id = 'vfActiveModal';

    let historyRows = '';
    if (history.length === 0) {
        historyRows = `<tr><td colspan="6" class="vf-empty-cell">No past conversion history recorded yet.</td></tr>`;
    } else {
        historyRows = history.map((item) => `
            <tr>
                <td class="vf-cell-name"><strong>${escapeHtml(item.name)}</strong></td>
                <td><span class="status-tag status-ready">${item.format}</span></td>
                <td>${formatBytes(item.outputSize)}</td>
                <td>${item.conversionTime}s</td>
                <td>${item.date} ${item.timestamp}</td>
                <td>
                    ${item.id ? `<button class="vf-mini-btn" data-download="${escapeHtml(item.id)}">⬇ Download</button>` : '—'}
                </td>
            </tr>
        `).join('');
    }

    modal.innerHTML = `
        <div class="vf-modal vf-modal-lg">
            <div class="vf-modal-header">
                <div class="vf-modal-title">📜 Conversion History</div>
                <button class="vf-modal-close" type="button">✕</button>
            </div>
            <div class="vf-modal-body">
                <div class="vf-table-wrap">
                    <table class="vf-table">
                        <thead>
                            <tr>
                                <th>Asset Name</th>
                                <th>Format</th>
                                <th>Export Size</th>
                                <th>Time</th>
                                <th>Completed</th>
                                <th>Action</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${historyRows}
                        </tbody>
                    </table>
                </div>
            </div>
            <div class="vf-modal-footer">
                <button class="vf-btn vf-btn-danger" id="vfPurgeCacheBtn" type="button" style="background: var(--warning); border-color: var(--warning); color: #000; font-weight: 600;">🧹 Clear Cache & Free Space</button>
                ${history.length > 0 ? `<button class="vf-btn vf-btn-danger" id="vfClearHistBtn" type="button">Clear History</button>` : ''}
                <button class="vf-btn vf-btn-secondary vf-modal-cancel" type="button">Close</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    modal.querySelector('.vf-modal-close').addEventListener('click', closeActiveModal);
    modal.querySelector('.vf-modal-cancel').addEventListener('click', closeActiveModal);
    modal.addEventListener('click', e => { if (e.target === modal) closeActiveModal(); });

    modal.querySelectorAll('[data-download]').forEach(btn => {
        btn.addEventListener('click', () => {
            window.location.href = `${API}/api/download/${encodeURIComponent(btn.dataset.download)}`;
        });
    });

    const clearBtn = modal.querySelector('#vfClearHistBtn');
    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            clearHistory();
            openHistoryModal();
            showToast('Conversion history cleared');
        });
    }

    const purgeCacheBtn = modal.querySelector('#vfPurgeCacheBtn');
    if (purgeCacheBtn) {
        purgeCacheBtn.addEventListener('click', () => {
            clearServerCache();
        });
    }
}

function openRecentModal() {
    closeActiveModal();

    const recent = library.recent;
    const modal = document.createElement('div');
    modal.className = 'vf-modal-overlay';
    modal.id = 'vfActiveModal';

    let recentRows = '';
    if (recent.length === 0) {
        recentRows = `<tr><td colspan="4" class="vf-empty-cell">No recent imported media assets found.</td></tr>`;
    } else {
        recentRows = recent.map(item => `
            <tr>
                <td class="vf-cell-name"><strong>${escapeHtml(item.name)}</strong></td>
                <td>${formatBytes(item.size)}</td>
                <td>${item.timestamp}</td>
                <td>
                    <span class="status-tag status-ready">LOADED</span>
                </td>
            </tr>
        `).join('');
    }

    modal.innerHTML = `
        <div class="vf-modal vf-modal-md">
            <div class="vf-modal-header">
                <div class="vf-modal-title">📂 Recent Assets</div>
                <button class="vf-modal-close" type="button">✕</button>
            </div>
            <div class="vf-modal-body">
                <div class="vf-table-wrap">
                    <table class="vf-table">
                        <thead>
                            <tr>
                                <th>File Name</th>
                                <th>Size</th>
                                <th>Imported At</th>
                                <th>Status</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${recentRows}
                        </tbody>
                    </table>
                </div>
            </div>
            <div class="vf-modal-footer">
                ${recent.length > 0 ? `<button class="vf-btn vf-btn-danger" id="vfClearRecentBtn" type="button">Clear Recent</button>` : ''}
                <button class="vf-btn vf-btn-primary" id="vfImportNewBtn" type="button">Import New Media</button>
                <button class="vf-btn vf-btn-secondary vf-modal-cancel" type="button">Close</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    modal.querySelector('.vf-modal-close').addEventListener('click', closeActiveModal);
    modal.querySelector('.vf-modal-cancel').addEventListener('click', closeActiveModal);
    modal.addEventListener('click', e => { if (e.target === modal) closeActiveModal(); });

    const importNew = modal.querySelector('#vfImportNewBtn');
    if (importNew) {
        importNew.addEventListener('click', () => {
            closeActiveModal();
            fileInput.click();
        });
    }

    const clearBtn = modal.querySelector('#vfClearRecentBtn');
    if (clearBtn) {
        clearBtn.addEventListener('click', () => {
            clearRecent();
            openRecentModal();
            showToast('Recent assets cleared');
        });
    }
}

function openSettingsModal() {
    closeActiveModal();

    const currentPath = customOutputDir || '';
    const modal = document.createElement('div');
    modal.className = 'vf-modal-overlay';
    modal.id = 'vfActiveModal';

    modal.innerHTML = `
        <div class="vf-modal vf-modal-md">
            <div class="vf-modal-header">
                <div class="vf-modal-title">⚙️ System & Workspace Settings</div>
                <button class="vf-modal-close" type="button">✕</button>
            </div>
            <div class="vf-modal-body">
                <div class="vf-settings-group">
                    <label class="control-label">EXPORT OUTPUT DIRECTORY</label>
                    <div class="path-selection-box">
                        <span class="path-text" id="settingPathText">${escapeHtml(currentPath)}</span>
                        <button class="path-browse-btn" id="settingBrowseBtn" type="button">Choose…</button>
                    </div>
                </div>

                <div class="vf-settings-group">
                    <label class="control-label">HARDWARE ACCELERATION & GPU STATUS</label>
                    <div class="vf-status-box">
                        <div class="vf-status-line">
                            <span>FFmpeg Engine:</span>
                            <span class="status-tag ${aiData && aiData.ffmpegFound ? 'status-ready">DETECTED & READY' : 'status-off">NOT FOUND'}</span>
                        </div>
                        <div class="vf-status-line" style="margin-top: 6px;">
                            <span>GPU Encoding:</span>
                            <span class="status-tag ${aiData && aiData.encoders?.length ? 'status-ready' : 'status-off'}">${escapeHtml(aiData && aiData.encoders?.length ? aiData.encoders.join(', ') : 'Not available, using CPU')}</span>
                        </div>
                        ${aiData && aiData.available ? `
                        <div class="vf-status-line" style="margin-top: 6px;">
                            <span>GPU Device:</span>
                            <strong style="color: var(--accent); font-size: 12px;">${escapeHtml(aiData.gpu.name)}</strong>
                        </div>
                        <div class="vf-status-line" style="margin-top: 6px;">
                            <span>GPU Status:</span>
                            <span class="status-tag status-ready">Detected ✓</span>
                        </div>
                        <div class="vf-status-line" style="margin-top: 6px;">
                            <span>AI Selected:</span>
                            <span class="status-tag status-ready">Yes (GPU ${aiData.gpu.id !== undefined ? aiData.gpu.id : 0})</span>
                        </div>
                        ` : `
                        <div class="vf-status-line" style="margin-top: 6px;">
                            <span>AI Upscaling:</span>
                            <span class="status-tag status-off">${aiData?.checking ? 'Checking GPU…' : aiData?.installed ? 'No GPU' : 'AI not installed'}</span>
                        </div>
                        <div style="margin-top: 10px; padding: 8px 12px; background: rgba(243, 156, 18, 0.15); border: 1px solid #f39c12; border-radius: 4px; color: #f39c12; font-size: 11px;">
                            ⚠️ ${escapeHtml(aiData?.checking ? 'The first check can take a while.' : aiData?.warning || 'Could not check if AI is installed.')} Normal exports still work.
                        </div>
                        <button class="path-browse-btn" id="settingAiCheckBtn" type="button" style="margin-top: 8px;">Check again</button>
                        `}
                    </div>
                </div>

                <div class="vf-settings-group">
                    <label class="control-label">WORKFLOW PREFERENCES</label>
                    <div class="vf-checkbox-row">
                        <input type="checkbox" id="prefAutoPlay" checked>
                        <label for="prefAutoPlay">Automatically load video into monitor preview on import</label>
                    </div>
                </div>
            </div>
            <div class="vf-modal-footer">
                <button class="vf-btn vf-btn-primary" id="vfSaveSettingsBtn" type="button">Save Settings</button>
                <button class="vf-btn vf-btn-secondary vf-modal-cancel" type="button">Close</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    modal.querySelector('.vf-modal-close').addEventListener('click', closeActiveModal);
    modal.querySelector('.vf-modal-cancel').addEventListener('click', closeActiveModal);
    modal.addEventListener('click', e => { if (e.target === modal) closeActiveModal(); });

    modal.querySelector('#settingAiCheckBtn')?.addEventListener('click', () => {
        closeActiveModal();
        recheckAI();
        showToast('Checking GPU…');
    });

    modal.querySelector('#settingBrowseBtn').addEventListener('click', () => {
        openFolderBrowser();
    });

    modal.querySelector('#vfSaveSettingsBtn').addEventListener('click', () => {
        closeActiveModal();
        showToast('Settings saved successfully');
    });
}

// ─── Output Path / Folder Browser ──────────────────────────
let customOutputDir = null;
const pathTextEl = document.querySelector('.path-text');
const pathBrowseBtn = document.querySelector('.path-browse-btn');

if (pathBrowseBtn) {
    pathBrowseBtn.addEventListener('click', openFolderBrowser);
}

// Show where exports are really saved
function showOutputPath(dir) {
    customOutputDir = dir;
    [pathTextEl, document.getElementById('settingPathText')].forEach(el => {
        if (!el) return;
        el.textContent = dir;
        el.title = dir;
    });
}

fetch(`${API}/api/output-path`)
    .then(res => res.json())
    .then(data => showOutputPath(data.path))
    .catch(() => { if (pathTextEl) pathTextEl.textContent = 'Unknown'; });

async function openFolderBrowser() {
    // The desktop app has the system dialog. The list below is for browser mode.
    if (window.videoforge) {
        const dir = await window.videoforge.chooseFolder(customOutputDir);
        if (dir) await setOutputFolder(dir);
        return;
    }

    // Remove existing modal
    closeFolderBrowser();

    const modal = document.createElement('div');
    modal.className = 'folder-browser-overlay';
    modal.id = 'folderBrowserModal';

    modal.innerHTML = `
        <div class="folder-browser-modal">
            <div class="fb-header">
                <span class="fb-title">Select Output Directory</span>
                <button class="fb-close-btn" type="button">✕</button>
            </div>
            <div class="fb-path-bar">
                <button class="fb-up-btn" type="button" title="Go up">⬆</button>
                <input class="fb-path-input" type="text" spellcheck="false" />
                <button class="fb-go-btn" type="button">Go</button>
            </div>
            <div class="fb-drives-bar" id="fbDrivesBar"></div>
            <div class="fb-dir-list" id="fbDirList">
                <div class="fb-loading">Loading...</div>
            </div>
            <div class="fb-footer">
                <button class="fb-select-btn" type="button">Select This Folder</button>
                <button class="fb-cancel-btn" type="button">Cancel</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    // Wire up events
    modal.querySelector('.fb-close-btn').addEventListener('click', closeFolderBrowser);
    modal.querySelector('.fb-cancel-btn').addEventListener('click', closeFolderBrowser);
    modal.querySelector('.fb-select-btn').addEventListener('click', selectCurrentFolder);
    modal.querySelector('.fb-up-btn').addEventListener('click', goUpFolder);
    modal.querySelector('.fb-go-btn').addEventListener('click', () => {
        const input = modal.querySelector('.fb-path-input');
        browseTo(input.value);
    });
    modal.querySelector('.fb-path-input').addEventListener('keydown', (e) => {
        if (e.key === 'Enter') browseTo(e.target.value);
    });
    modal.addEventListener('click', (e) => {
        if (e.target === modal) closeFolderBrowser();
    });

    // Start browsing at current output path or default
    const startPath = customOutputDir || (navigator.platform.includes('Win') ? 'D:\\' : '/');
    browseTo(startPath);
}

let currentBrowsePath = '';

async function browseTo(dirPath) {
    const modal = document.getElementById('folderBrowserModal');
    if (!modal) return;

    const dirList = modal.querySelector('#fbDirList');
    const pathInput = modal.querySelector('.fb-path-input');
    const drivesBar = modal.querySelector('#fbDrivesBar');

    dirList.innerHTML = '<div class="fb-loading"><span class="spinner"></span> Loading...</div>';

    try {
        const res = await fetch(`${API}/api/browse-dirs?path=${encodeURIComponent(dirPath)}`);
        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.error || 'Failed to browse');
        }
        const data = await res.json();

        currentBrowsePath = data.current;
        pathInput.value = data.current;

        // Render drives bar
        if (data.drives && data.drives.length > 0) {
            drivesBar.innerHTML = data.drives.map(d =>
                `<button class="fb-drive-btn" data-path="${escapeHtml(d.path)}">${escapeHtml(d.name)}</button>`
            ).join('');
            drivesBar.querySelectorAll('.fb-drive-btn').forEach(btn => {
                btn.addEventListener('click', () => browseTo(btn.dataset.path));
            });
            drivesBar.style.display = 'flex';
        } else {
            drivesBar.style.display = 'none';
        }

        // Render dirs
        if (data.current === 'This PC' || data.current === 'ROOT') {
            if (data.drives && data.drives.length > 0) {
                dirList.innerHTML = data.drives.map(d =>
                    `<div class="fb-dir-item" data-path="${escapeHtml(d.path)}">
                        <span class="fb-dir-icon">💽</span>
                        <span class="fb-dir-name">${escapeHtml(d.name)} (${escapeHtml(d.path)})</span>
                    </div>`
                ).join('');

                dirList.querySelectorAll('.fb-dir-item').forEach(item => {
                    item.addEventListener('dblclick', () => browseTo(item.dataset.path));
                    item.addEventListener('click', () => {
                        dirList.querySelectorAll('.fb-dir-item').forEach(i => i.classList.remove('selected'));
                        item.classList.add('selected');
                        pathInput.value = item.dataset.path;
                        currentBrowsePath = item.dataset.path;
                    });
                });
            } else {
                dirList.innerHTML = '<div class="fb-empty">No system drives found</div>';
            }
        } else if (data.dirs.length === 0) {
            dirList.innerHTML = '<div class="fb-empty">No subdirectories</div>';
        } else {
            dirList.innerHTML = data.dirs.map(d =>
                `<div class="fb-dir-item" data-path="${escapeHtml(d.path)}">
                    <span class="fb-dir-icon">📁</span>
                    <span class="fb-dir-name">${escapeHtml(d.name)}</span>
                </div>`
            ).join('');

            dirList.querySelectorAll('.fb-dir-item').forEach(item => {
                item.addEventListener('dblclick', () => browseTo(item.dataset.path));
                item.addEventListener('click', () => {
                    dirList.querySelectorAll('.fb-dir-item').forEach(i => i.classList.remove('selected'));
                    item.classList.add('selected');
                    pathInput.value = item.dataset.path;
                    currentBrowsePath = item.dataset.path;
                });
            });
        }

    } catch (err) {
        dirList.innerHTML = `<div class="fb-error">Error: ${escapeHtml(err.message)}</div>`;
    }
}

function goUpFolder() {
    const modal = document.getElementById('folderBrowserModal');
    if (!modal) return;
    const pathInput = modal.querySelector('.fb-path-input');
    const current = pathInput.value;

    if (!current || current === 'This PC' || current === 'ROOT') {
        return;
    }

    // Check if current is root drive like 'D:\' or 'D:' or 'C:\'
    if (navigator.platform.includes('Win') && /^[A-Z]:[\\/]?$/i.test(current.trim())) {
        browseTo('ROOT');
        return;
    }

    // Go up one level
    const parent = current.replace(/[\\/][^\\/]+[\\/]?$/, '');
    if (!parent || parent === current || /^[A-Z]:$/i.test(parent)) {
        browseTo('ROOT');
    } else {
        browseTo(parent.endsWith(':') ? parent + '\\' : parent);
    }
}

async function selectCurrentFolder() {
    if (!currentBrowsePath || currentBrowsePath === 'This PC' || currentBrowsePath === 'ROOT') {
        showToast('Please select a valid drive or directory');
        return;
    }
    if (await setOutputFolder(currentBrowsePath)) closeFolderBrowser();
}

async function setOutputFolder(dir) {
    try {
        const res = await fetch(`${API}/api/set-output-path`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ outputDir: dir })
        });

        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.error || 'Failed to set output path');
        }

        const data = await res.json();
        showOutputPath(data.path);
        showToast(`Output directory set: ${data.path}`);
        return true;

    } catch (err) {
        showToast(`Error: ${err.message}`);
        return false;
    }
}

function closeFolderBrowser() {
    const modal = document.getElementById('folderBrowserModal');
    if (modal) modal.remove();
}

function openFaqModal() {
    closeActiveModal();

    const modal = document.createElement('div');
    modal.className = 'vf-modal-overlay';
    modal.id = 'vfActiveModal';

    modal.innerHTML = `
        <div class="vf-modal vf-modal-lg">
            <div class="vf-modal-header">
                <div class="vf-modal-title">❓ General FAQ & Troubleshooting Guide</div>
                <button class="vf-modal-close" type="button">✕</button>
            </div>
            <div class="vf-modal-body" style="padding: 24px;">
                <div class="vf-faq-list" style="display: flex; flex-direction: column; gap: 16px;">
                    <div class="vf-faq-item" style="background: var(--bg-panel-dark); border: 1px solid var(--border-default); border-radius: var(--radius); padding: 16px;">
                        <h4 style="color: var(--accent); font-size: 14px; font-weight: 700; margin-bottom: 6px;">Q: Why won't .dat / .vob files open in Adobe Premiere Pro or After Effects?</h4>
                        <p style="color: var(--text-secondary); font-size: 12px; line-height: 1.5;">
                            Modern Adobe software dropped native support for legacy MPEG-1/2 formats (.dat, .vob, .3gp, .flv). VideoForge transcodes these raw video streams into standardized H.264 MP4 with Rec.709 color profile, making them 100% timeline compatible!
                        </p>
                    </div>

                    <div class="vf-faq-item" style="background: var(--bg-panel-dark); border: 1px solid var(--border-default); border-radius: var(--radius); padding: 16px;">
                        <h4 style="color: var(--accent); font-size: 14px; font-weight: 700; margin-bottom: 6px;">Q: How does Neural Super-Resolution AI Upscaling work?</h4>
                        <p style="color: var(--text-secondary); font-size: 12px; line-height: 1.5;">
                            VideoForge utilizes Real-ESRGAN NCNN Vulkan running directly on your dedicated GPU (NVIDIA / AMD). It extracts video frames, reconstructs missing high-frequency details, sharpens edges, and upscales 352x288 / 480p videos to crisp 1080p or 4K resolution.
                        </p>
                    </div>

                    <div class="vf-faq-item" style="background: var(--bg-panel-dark); border: 1px solid var(--border-default); border-radius: var(--radius); padding: 16px;">
                        <h4 style="color: var(--accent); font-size: 14px; font-weight: 700; margin-bottom: 6px;">Q: What is YADIF Deinterlacing and when should I use it?</h4>
                        <p style="color: var(--text-secondary); font-size: 12px; line-height: 1.5;">
                            YADIF (Yet Another Deinterlacing Filter) removes horizontal comb lines found in old VHS tapes, VCDs (.dat), and DVDs (.vob). Enable the <strong>Deinterlace (YADIF 60fps)</strong> checkbox whenever processing interlaced video rips.
                        </p>
                    </div>

                    <div class="vf-faq-item" style="background: var(--bg-panel-dark); border: 1px solid var(--border-default); border-radius: var(--radius); padding: 16px;">
                        <h4 style="color: var(--accent); font-size: 14px; font-weight: 700; margin-bottom: 6px;">Q: How do I extract audio without video?</h4>
                        <p style="color: var(--text-secondary); font-size: 12px; line-height: 1.5;">
                            Select <strong>MP3</strong>, <strong>WAV</strong>, <strong>AAC</strong>, or <strong>FLAC</strong> in the CONTAINER / FORMAT section. VideoForge will instantly extract the audio track without re-encoding video.
                        </p>
                    </div>

                    <div class="vf-faq-item" style="background: var(--bg-panel-dark); border: 1px solid var(--border-default); border-radius: var(--radius); padding: 16px;">
                        <h4 style="color: var(--accent); font-size: 14px; font-weight: 700; margin-bottom: 6px;">Q: How do I back out of drive D:\ in the folder browser?</h4>
                        <p style="color: var(--text-secondary); font-size: 12px; line-height: 1.5;">
                            Click the <strong>⬆ (Go up)</strong> button at the root of drive D:\ to return to <strong>This PC</strong>, which lists all available drive letters (C:\, D:\, E:\, etc.). You can also use the drive shortcut buttons at the top.
                        </p>
                    </div>
                </div>
            </div>
            <div class="vf-modal-footer">
                <button class="vf-btn vf-btn-secondary vf-modal-cancel" type="button">Close</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    modal.querySelector('.vf-modal-close').addEventListener('click', closeActiveModal);
    modal.querySelector('.vf-modal-cancel').addEventListener('click', closeActiveModal);
    modal.addEventListener('click', e => { if (e.target === modal) closeActiveModal(); });
}

