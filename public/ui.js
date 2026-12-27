/* ui.js - Small helpers for the page: texts, menus, popups, dialogs and messages. */

const $ = (id) => document.getElementById(id);

/** Create an element. Texts are set as text, so names of files are always safe. */
function el(tag, props = {}, ...children) {
    const { role, ...rest } = props;
    const node = Object.assign(document.createElement(tag), rest);
    if (role) node.setAttribute('role', role);
    node.append(...children);
    return node;
}

// ─── Texts ──────────────────────────────────────────────────────────
function formatBytes(bytes) {
    if (!bytes) return '0 MB';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const value = bytes / 1024 ** i;
    return `${value.toFixed(value < 10 && i > 1 ? 1 : 0)} ${units[i]}`;
}

/** 18:04, or 1:02:03 */
function formatClock(seconds) {
    const s = Math.max(0, Math.floor(seconds || 0));
    const two = (n) => String(n).padStart(2, '0');
    const h = Math.floor(s / 3600);
    return `${h ? `${h}:` : ''}${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** < 1 min, 45 min, 1 h 20 min, 8 h */
function formatEstimate(seconds) {
    if (seconds < 60) return '< 1 min';
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(minutes / 60);
    return hours < 5 && minutes % 60 ? `${hours} h ${minutes % 60} min` : `${Math.round(minutes / 60)} h`;
}

/** A list of facts: { Label: value }. Empty values are left out. */
function factList(facts) {
    const list = el('dl', { className: 'facts' });
    for (const [label, value] of Object.entries(facts)) {
        if (value !== null && value !== undefined && value !== '') list.append(el('dt', { textContent: label }), el('dd', { textContent: value }));
    }
    return list;
}

// ─── Menus and popups ───────────────────────────────────────────────
let popup = null; // { node, anchor }

function closePopup(returnFocus = false) {
    if (!popup) return;
    const { node, anchor } = popup;
    popup = null;
    node.remove();
    anchor.setAttribute('aria-expanded', 'false');
    if (returnFocus) anchor.focus();
}

/** Show a node next to its button. A second click on the button closes it. */
function openPopup(anchor, node) {
    const wasOpen = popup?.anchor === anchor;
    closePopup();
    if (wasOpen) return;
    node.classList.add('popup');
    document.body.append(node);
    const at = anchor.getBoundingClientRect();
    const { width, height } = node.getBoundingClientRect();
    node.style.left = `${Math.max(10, Math.min(at.left, innerWidth - width - 10))}px`;
    node.style.top = `${at.bottom + 4 + height < innerHeight ? at.bottom + 4 : Math.max(10, at.top - height - 4)}px`;
    anchor.setAttribute('aria-expanded', 'true');
    popup = { node, anchor };
}

/**
 * Fit a long list to the room: below its button, or beside the panel if there is not enough. It never covers the nodes of clear.
 * most: its height.
 */
function fitPopup(clear, most) {
    if (!popup) return;
    const { node, anchor } = popup;
    const at = anchor.getBoundingClientRect();
    const boxes = clear.filter(one => one.offsetParent).map(one => one.getBoundingClientRect());
    node.style.maxHeight = `${most}px`;
    const { width, height } = node.getBoundingClientRect();
    const isAcross = (left, box) => box.left < left + width && box.right > left;
    const left = Math.max(10, Math.min(at.left, innerWidth - width - 10));
    const floor = Math.min(innerHeight - 10, ...boxes.filter(box => isAcross(left, box) && box.bottom > at.bottom).map(box => box.top - 6));
    const room = floor - at.bottom - 4;
    if (room >= Math.min(height, 160)) {
        Object.assign(node.style, { left: `${left}px`, top: `${at.bottom + 4}px`, maxHeight: `${Math.min(most, room)}px` });
        return;
    }
    const panel = (anchor.closest('.place') || anchor).getBoundingClientRect();
    const beside = panel.left - width - 8 >= 10 ? panel.left - width - 8 : Math.min(innerWidth - width - 10, panel.right + 8);
    Object.assign(node.style, { left: `${beside}px`, top: `${Math.max(10, Math.min(at.top, innerHeight - height - 10))}px` });
}

/** items: { label, action, keys: shortcut such as Ctrl+S, checked: one of several, ticked: on or off, disabled } or null for a line */
function openMenu(anchor, items) {
    const menu = el('div', { role: 'menu' });
    for (const item of items) {
        if (!item) {
            menu.append(el('hr'));
            continue;
        }
        if (item.heading) {
            menu.append(el('div', { className: 'menu-head', textContent: item.heading }));
            continue;
        }
        const button = el('button', { type: 'button', textContent: item.label, disabled: Boolean(item.disabled), role: 'checked' in item ? 'menuitemradio' : 'ticked' in item ? 'menuitemcheckbox' : 'menuitem' });
        if (item.keys) {
            const keys = el('span', { className: 'keys', textContent: item.keys });
            keys.setAttribute('aria-hidden', 'true'); // the next line says it to a screen reader
            button.setAttribute('aria-keyshortcuts', item.keys.replace('Ctrl', 'Control').replace(/(Left|Right|Up|Down)$/, 'Arrow$1'));
            button.append(keys);
        }
        if ('checked' in item || 'ticked' in item) button.setAttribute('aria-checked', item.checked ?? item.ticked);
        button.addEventListener('click', () => { closePopup(true); item.action(); });
        menu.append(button);
    }
    menu.addEventListener('keydown', (e) => {
        const buttons = [...menu.querySelectorAll('button:enabled')];
        const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
        if (!step) return;
        e.preventDefault();
        buttons.at((buttons.indexOf(document.activeElement) + step) % buttons.length).focus();
    });
    openPopup(anchor, menu);
    if (popup) menu.querySelector('button:enabled').focus();
}

document.addEventListener('pointerdown', (e) => {
    if (popup && !popup.node.contains(e.target) && !popup.anchor.contains(e.target)) closePopup();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopup(true);
    if (e.key === 'Tab') closePopup();
});
window.addEventListener('resize', () => closePopup());

// ─── Dialogs ────────────────────────────────────────────────────────
const closeOnOutsideClick = (dialog) => dialog.addEventListener('pointerdown', (e) => {
    const box = dialog.getBoundingClientRect();
    const inside = e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom;
    if (e.target === dialog && !inside) dialog.close();
});

/**
 * Open a dialog. buttons: { label, action, main }. An action that returns false keeps it open.
 * Esc and a click outside close it.
 */
function openDialog(title, body, { width = 460, buttons = [], onClose = () => {} } = {}) {
    const foot = el('div', { className: 'dialog-foot' });
    const dialog = el('dialog', { className: 'dialog' }, el('h2', { textContent: title }), el('div', { className: 'dialog-body' }, body), foot);
    dialog.style.setProperty('--width', `${width}px`);
    dialog.setAttribute('aria-label', title);
    for (const { label, action, main } of [...buttons, ...(buttons.some(b => b.main) ? [] : [{ label: 'Close' }])]) {
        const button = el('button', { type: 'button', className: `btn${main ? ' main' : ''}`, textContent: label, autofocus: Boolean(main) });
        button.addEventListener('click', async () => { if (await action?.() !== false) dialog.close(); });
        foot.append(button);
    }
    closeOnOutsideClick(dialog);
    dialog.addEventListener('close', () => { dialog.remove(); onClose(); });
    document.body.append(dialog);
    dialog.showModal();
    return dialog;
}

/** Ask a question. Resolves to true or false. */
function ask(title, text, yes) {
    return new Promise((resolve) => {
        openDialog(title, el('p', { textContent: text }), {
            buttons: [{ label: 'Cancel' }, { label: yes, main: true, action: () => resolve(true) }],
            onClose: () => resolve(false), // does nothing after a yes
        });
    });
}

/** Like ask(), for more answers. choices: { label, value, main }. Resolves to null if it is closed. */
function choose(title, body, choices) {
    return new Promise((resolve) => {
        openDialog(title, typeof body === 'string' ? el('p', { textContent: body }) : body, {
            buttons: choices.map(({ label, value, main }) => ({ label, main, action: () => resolve(value) })),
            onClose: () => resolve(null),
        });
    });
}

// ─── Messages ───────────────────────────────────────────────────────
let toastTimer = null;

function showToast(text, isError = false, time = isError ? 8000 : 3000) {
    document.querySelector('.toast')?.remove();
    const toast = el('div', { className: `toast${isError ? ' bad' : ''}`, textContent: text, role: isError ? 'alert' : 'status', popover: 'manual' });
    document.body.append(toast);
    toast.showPopover(); // above open dialogs
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.remove(), time);
}
const showError = (text) => showToast(text, true);

/** Fetch from the server. Throws the server's own message. */
async function request(url, body, signal) {
    const res = await fetch(url, body ? {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
    } : { signal });
    if (!res.ok) {
        const { error, blocked } = await res.json().catch(() => ({}));
        throw Object.assign(new Error(error || 'The server did not answer correctly.'), { blocked });
    }
    return res;
}
const getJson = async (...args) => (await request(...args)).json();
