/**
 * panels.js - Shows the layout of layout.js: panels around the viewer, tabs, dragging, edges and menus.
 *
 * A panel is an element with data-panel="its id". It has a place in the page for each place on the
 * screen, in the order that people see, so the Tab key follows. Panels are moved with moveBefore(),
 * which keeps the focus, typed text and everything that runs. The viewer never moves in the page.
 */
const panels = (() => {
    const L = VideoForgeLayout;
    const dock = $('center');
    const EDGES = ['left', 'right', 'top', 'bottom', 'below'];
    const WHERE = { left: 'left', right: 'right', top: 'top', bottom: 'bottom', below: 'bottom edge' };
    const DRAG_DISTANCE = 6;

    const panelOf = (id) => document.querySelector(`[data-panel="${id}"]`);
    const placeNode = (name) => dock.querySelector(`.place[data-place="${name}"]`);
    const edgeNode = (name) => dock.querySelector(`.edge[data-edge="${name}"]`);

    let chosen = L.PRESETS.simple.layout; // what the user has, also if the window is too small for it
    let mine = null;                      // My layout
    let shown = chosen;                   // what is on the screen
    let sizes = null;
    let isTooLarge = false;               // Simple is shown instead of the chosen layout
    let drag = null;

    const hasJobs = () => $('queueList').querySelector('.job') !== null;
    /** Places that take room. Nothing to see below before the first export, so the viewer has it. */
    const usedIn = (layout) => L.PLACES.filter(name => layout.places[name].panels.length && (name !== 'below' || hasJobs()));
    const space = () => ({ width: dock.clientWidth, height: dock.clientHeight });
    const LAYERED = 296; // height of a timeline with layers, unless the user chose one
    /** The rows of the layers need more room than one video. If there is not enough, the usual height stays. */
    function fitNow(layout) {
        const name = L.placeOf(layout, 'timeline');
        const isUsual = editor.layered && name && layout.places[name].size === null;
        return (isUsual && L.fit(L.resize(layout, name, LAYERED), space(), usedIn(layout))) || L.fit(layout, space(), usedIn(layout));
    }
    /** Media can be open by itself, see openMedia(). */
    const mediaIsExtra = () => view.open && view.media === undefined && !L.isOpen(chosen, 'media');
    const withMedia = () => (mediaIsExtra() ? L.open(chosen, 'media') : chosen);
    /** Export settings must stay in front there. Media or Effects may be open too. Both together are Editing. */
    const isSimple = (layout) => L.PLACES.every(name => (name === 'left' ? layout.places.left.panels.length < 2
        : `${layout.places[name].panels.filter(id => id !== 'properties')}` === `${L.PRESETS.simple.layout.places[name].panels}`));
    /** Properties belong to the layers and effects: without any, nobody sees the panel. With the first one it opens by itself, beside the export settings. */
    function withProperties(layout) {
        if (!editor.hasProperties) return L.isOpen(layout, 'properties') ? L.close(layout, 'properties') : layout;
        if (L.isOpen(layout, 'properties') || view.properties === false) return layout;
        const beside = L.placeOf(layout, 'settings');
        if (!beside || view.properties) return L.open(layout, 'properties');
        const next = L.move(layout, 'properties', beside).layout;
        const isQuiet = isSimple(layout) && !editor.hasClipSettings && !editor.chosenJoin; // only a tab to click
        const group = { ...next.places[beside], ...(isQuiet ? { active: layout.places[beside].active } : {}) };
        return { ...next, places: { ...next.places, [beside]: { ...group, panels: ['properties', ...group.panels.filter(id => id !== 'properties')] } } };
    }

    // ─── Show ───────────────────────────────────────────────────────
    function put(node, parent, before = null) {
        if (node.parentNode === parent && node.nextElementSibling === before) return;
        const scrolled = [node, ...node.querySelectorAll('*')].filter(one => one.scrollTop || one.scrollLeft).map(one => [one, one.scrollTop, one.scrollLeft]);
        const focused = node.contains(document.activeElement) ? document.activeElement : null;
        if (parent.moveBefore) parent.moveBefore(node, before);
        else parent.insertBefore(node, before);
        for (const [one, scrollTop, scrollLeft] of scrolled) Object.assign(one, { scrollTop, scrollLeft });
        if (focused && document.activeElement !== focused) focused.focus();
    }

    function headOf(name, { panels: ids, active }) {
        const node = placeNode(name).querySelector('.place-head');
        const key = `${ids} ${active}`;
        if (node.dataset.key === key) return;
        node.dataset.key = key;
        const single = ids.length === 1;
        const names = ids.map((id) => {
            const tab = single ? el('h2', { textContent: L.PANELS[id].name }) : el('button', { type: 'button', role: 'tab', textContent: L.PANELS[id].name, tabIndex: id === active ? 0 : -1 });
            tab.dataset.tab = id;
            tab.title = `Drag to move ${L.PANELS[id].name}`;
            if (!single) {
                tab.setAttribute('aria-selected', id === active);
                tab.setAttribute('aria-controls', panelOf(id).id);
            }
            return tab;
        });
        const list = el('div', { className: 'tabs' }, ...names);
        if (!single) {
            list.setAttribute('role', 'tablist');
            list.setAttribute('aria-label', `Panels at the ${WHERE[name]}`);
        }
        const dots = el('button', { type: 'button', className: 'dots', title: 'Move or close', innerHTML: '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>' });
        dots.dataset.dots = '';
        dots.setAttribute('aria-label', `Move or close ${L.PANELS[active].name}`);
        dots.setAttribute('aria-haspopup', 'menu');
        dots.addEventListener('click', () => openMenu(dots, panelMenu(L.placeOf(shown, active), active)));
        node.replaceChildren(list, dots);
        for (const id of ids) {
            const extra = panelOf(id).querySelector('.panel-extra'); // more text beside the name
            if (extra) extra.style.left = `${names.at(-1).offsetLeft + names.at(-1).offsetWidth + 14}px`;
        }
    }

    function render() {
        const focused = document.activeElement;
        const head = focused?.closest('.place-head') && (focused.dataset.tab || placeNode(focused.closest('.place').dataset.place).dataset.active);
        const onTab = Boolean(focused?.dataset.tab);

        const wanted = [withProperties(withMedia()), withProperties(chosen), L.close(chosen, 'properties')].find(fitNow);
        const wasTooLarge = isTooLarge;
        isTooLarge = !wanted;
        shown = wanted || L.PRESETS.simple.layout;
        sizes = fitNow(shown) || L.USUAL;
        if (isTooLarge && !wasTooLarge) showToast('This layout does not fit the window, so Simple is shown. It comes back in a larger window.', false, 6000);

        const inEditor = page === 'editor';
        const here = page === 'queue' ? L.close(shown, 'queue') : shown; // the queue page has it
        const used = usedIn(here).filter(name => inEditor || name === 'right');
        for (const name of L.PLACES) {
            const node = placeNode(name);
            const group = here.places[name];
            const isUsed = used.includes(name);
            node.hidden = !isUsed;
            edgeNode(name).hidden = !isUsed;
            node.dataset.active = group.active ?? '';
            let next = null;
            for (const id of [...group.panels].reverse()) {
                const panel = panelOf(id);
                put(panel, node, next);
                panel.hidden = id !== group.active;
                panel.setAttribute('role', group.panels.length > 1 ? 'tabpanel' : 'region');
                next = panel;
            }
            if (group.panels.length && isUsed) headOf(name, group);
            else node.querySelector('.place-head').dataset.key = '';
            showSize(name, isUsed ? sizes[name] : 0);
        }
        for (const id of L.IDS) {
            if (L.isOpen(here, id)) continue;
            const onPage = id === 'queue' && page === 'queue';
            put(panelOf(id), onPage ? $('queuePage') : $('closedPanels'));
            panelOf(id).hidden = !onPage;
        }
        $('queuePage').hidden = page !== 'queue';
        $('viewer').hidden = !inEditor;
        $('smallExport').hidden = $('settingsPanel').checkVisibility();

        // The keyboard stays with the panel, or goes to the menu that opens it again
        const isLost = focused && focused !== document.body && !focused.checkVisibility();
        if (isLost || (head && focused.closest('.place')?.dataset.active !== head)) {
            const node = head && L.isOpen(shown, head) ? placeNode(L.placeOf(shown, head)) : null;
            const button = node?.checkVisibility() && ((onTab && node.querySelector(`[role="tab"][data-tab="${head}"]`)) || node.querySelector('.dots'));
            (button || document.querySelector('[data-menu="view"]')).focus();
        }
        media.render();
        effectsPanel.render();
        timeline.plan();
    }

    function showSize(name, size) {
        dock.style.setProperty(`--${name}`, `${size}px`);
        dock.style.setProperty(`--${name}-gap`, `${size ? L.GAP : 0}px`);
        if (!size || page !== 'editor') return;
        const edge = edgeNode(name);
        const { least, most } = L.limits(shown, name, space(), usedIn(shown)) || { least: size, most: size };
        for (const [key, value] of [['min', least], ['max', most], ['now', size]]) edge.setAttribute(`aria-value${key}`, Math.round(value));
    }

    // ─── Change ─────────────────────────────────────────────────────
    function save() {
        library.view = { layout: chosen, mine, media: view.media, properties: view.properties };
        saveLibrary();
    }

    /** Take over a layout. Not if it has no room, so nothing the user does ends in another layout. */
    function change(next) {
        if (next === shown) return;
        if (!fitNow(next)) return showToast('There is not enough room for that in this window.');
        const isOpen = L.isOpen(next, 'media');
        if (isOpen !== L.isOpen(shown, 'media')) view.media = isOpen;
        const hasProperties = L.isOpen(next, 'properties');
        if (hasProperties !== L.isOpen(shown, 'properties')) view.properties = hasProperties;
        view.open = false;
        chosen = next;
        save();
        render();
    }

    /** Why it is not possible, or do it. */
    function attempt({ layout, problem }) {
        if (problem) showToast(problem);
        else change(layout);
    }

    /** One of the layouts of the View menu. Media opens by itself again, like for a new user. */
    function choose(layout) {
        chosen = layout;
        isTooLarge = false;
        Object.assign(view, { media: undefined, open: false, properties: undefined });
        save();
        render();
    }

    function saveMine() {
        mine = shown;
        save();
        showToast('Saved as My layout, under View');
    }

    function toggle(id) {
        if (L.isOpen(shown, id)) return change(L.close(shown, id));
        change(L.open(shown, id));
    }

    /** What was saved the last time. Something damaged is Simple. */
    function load(saved) {
        const read = L.read(saved?.layout);
        mine = L.read(saved?.mine);
        chosen = read || L.PRESETS.simple.layout;
        if (typeof saved?.media === 'boolean') view.media = saved.media;
        if (typeof saved?.properties === 'boolean') view.properties = saved.properties;
        if (!saved?.layout) { // version 2.1 only had panels that are on or off
            for (const id of ['settings', 'queue']) if (saved?.[id] === false) chosen = L.close(chosen, id);
            if (saved?.media === true) chosen = L.open(chosen, 'media');
        } else if (!read) showToast('The saved layout was damaged, so Simple is shown.');
        render();
    }

    // ─── Menus ──────────────────────────────────────────────────────
    const namesIn = (name) => shown.places[name].panels.map(id => L.PANELS[id].name).join(' and ');

    function panelMenu(name, id) {
        const { panels: ids } = shown.places[name];
        const others = L.PLACES.filter(to => to !== name && (to !== 'below' || id === 'queue'));
        const isFull = (to) => shown.places[to].panels.length > 0;
        const groups = others.filter(to => ids.length > 1 || isFull(to));
        return [
            ...others.map(to => ({ label: `Move to the ${WHERE[to]}${isFull(to) ? `, with ${namesIn(to)}` : ''}`, action: () => attempt(L.move(shown, id, to)) })),
            ...(groups.length ? [null] : []),
            ...groups.map(to => ({ label: isFull(to) ? `Swap ${ids.length > 1 ? 'the group ' : ''}with ${namesIn(to)}` : `Move the group to the ${WHERE[to]}`, action: () => attempt(L.moveGroup(shown, name, to)) })),
            null,
            { label: `Close ${L.PANELS[id].name}`, action: () => change(L.close(shown, id)) },
            ...(ids.length > 1 ? [{ label: 'Close the group', action: () => change(ids.reduce(L.close, shown)) }] : []),
        ];
    }

    function menu() {
        const now = L.close(mediaIsExtra() ? chosen : shown, 'properties');
        const layoutItem = ({ name, layout }) => ({ label: name, checked: !isTooLarge && L.isSame(now, L.close(layout, 'properties')), action: () => choose(layout) });
        return [
            { heading: 'Panels' },
            ...L.IDS.filter(id => id !== 'properties' || editor.hasProperties).map(id => ({ label: L.PANELS[id].name, ticked: L.isOpen(shown, id), action: () => toggle(id) })),
            null,
            { heading: 'Layouts' },
            ...Object.values(L.PRESETS).map(layoutItem),
            ...(mine ? [layoutItem({ name: 'My layout', layout: mine })] : []),
            null,
            { label: 'Save this layout', action: saveMine },
            { label: 'Reset layout', action: () => choose(L.PRESETS.simple.layout) },
        ];
    }

    // ─── Drag a panel or a group ────────────────────────────────────
    /** Where a drop is possible: a place with panels as it is, or a side of the viewer. */
    function dropAreas({ id, from, group }) {
        const inside = dock.getBoundingClientRect();
        const box = $('viewer').getBoundingClientRect();
        const [w, h] = [box.width, box.height];
        const free = {
            left: [box.left, box.top + h * 0.26, w * 0.24, h * 0.48], right: [box.right - w * 0.24, box.top + h * 0.26, w * 0.24, h * 0.48],
            top: [box.left, box.top, w, h * 0.24], bottom: [box.left, box.bottom - h * 0.24, w, h * 0.24],
            below: [box.left, inside.bottom - 30, w, 30],
        };
        return ['below', 'left', 'right', 'top', 'bottom'].filter(name => name !== from && (name !== 'below' || id === 'queue')).map((name) => {
            const node = placeNode(name);
            const isFull = shown.places[name].panels.length > 0;
            const [left, top, width, height] = !node.hidden ? Object.values((({ left, top, width, height }) => ({ left, top, width, height }))(node.getBoundingClientRect())) : free[name];
            const result = group ? L.moveGroup(shown, from, name) : L.move(shown, id, name);
            const problem = result.problem || (fitNow(result.layout) ? null : 'There is not enough room for that in this window.');
            const label = problem ? (/width/.test(problem) ? 'Needs more width' : 'Not possible here') : !isFull ? { below: 'Bottom edge' }[name] || name[0].toUpperCase() + name.slice(1) : group ? 'Swap places' : 'Join this group';
            const area = el('div', { className: `drop-area${problem ? ' refused' : ''}` }, el('span', { textContent: label }));
            Object.assign(area.style, { left: `${left - inside.left}px`, top: `${top - inside.top}px`, width: `${width}px`, height: `${height}px` });
            return { node: area, left, top, right: left + width, bottom: top + height, result: { ...result, problem } };
        });
    }

    function startDrag(e) {
        const head = e.target.closest('.place-head');
        if (!head || e.button !== 0 || e.target.closest('.dots') || page !== 'editor') return;
        const from = head.parentNode.dataset.place;
        const id = e.target.closest('[data-tab]')?.dataset.tab;
        drag = { head, from, id: id || shown.places[from].active, group: !id, x: e.clientX, y: e.clientY, areas: null, over: null, pointer: e.pointerId };
    }

    function moveDrag(e) {
        if (!drag || e.pointerId !== drag.pointer) return;
        if (!drag.areas) {
            if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < DRAG_DISTANCE) return;
            closePopup();
            drag.head.setPointerCapture(e.pointerId);
            drag.areas = dropAreas(drag);
            drag.label = el('div', { className: 'drag-label', textContent: drag.group ? namesIn(drag.from) : L.PANELS[drag.id].name });
            $('dropAreas').replaceChildren(...drag.areas.map(({ node }) => node).reverse(), drag.label);
            $('dropAreas').hidden = false;
            document.body.classList.add('arranging');
        }
        const { left, top } = dock.getBoundingClientRect();
        drag.label.style.transform = `translate(${e.clientX - left + 12}px, ${e.clientY - top + 12}px)`;
        drag.over = drag.areas.find(area => e.clientX >= area.left && e.clientX < area.right && e.clientY >= area.top && e.clientY < area.bottom) || null;
        for (const area of drag.areas) area.node.classList.toggle('over', area === drag.over);
    }

    function endDrag(keep) {
        if (!drag) return;
        const { areas, over, id } = drag;
        drag = null;
        $('dropAreas').hidden = true;
        $('dropAreas').replaceChildren();
        document.body.classList.remove('arranging');
        if (!keep) return;
        if (areas) {
            if (over) attempt(over.result);
        } else if (L.isOpen(shown, id) && !L.isShown(shown, id)) change(L.show(shown, id));
    }

    dock.addEventListener('pointerdown', startDrag);
    dock.addEventListener('mousedown', (e) => { if (e.target.closest('.place-head, .edge') && !e.target.closest('button')) e.preventDefault(); }); // the focus stays where the user types
    dock.addEventListener('pointermove', moveDrag);
    dock.addEventListener('pointerup', () => endDrag(true));
    dock.addEventListener('pointercancel', () => endDrag(false));
    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || !(drag || sizing)) return;
        e.preventDefault();
        endDrag(false);
        endSizing(false);
    }, true);

    dock.addEventListener('keydown', (e) => {
        const tab = e.target.closest('[role="tab"]');
        if (!tab) return;
        const tabs = [...tab.parentNode.children];
        const at = tabs.indexOf(tab);
        const next = { ArrowLeft: tabs.at(at - 1), ArrowRight: tabs[(at + 1) % tabs.length], Home: tabs[0], End: tabs.at(-1), Enter: tab, ' ': tab }[e.key];
        if (!next || e.ctrlKey || e.altKey || e.metaKey) return;
        e.preventDefault();
        e.stopPropagation(); // not a frame of the video
        const id = next.dataset.tab;
        next.focus();
        if (!L.isShown(shown, id)) change(L.show(shown, id));
    });

    // ─── Edges ──────────────────────────────────────────────────────
    let sizing = null; // { name, start, at, limits, size }
    const SIGN = { left: 1, top: 1, right: -1, bottom: -1, below: -1 }; // a larger x or y makes these places larger
    const isUpright = (name) => name === 'left' || name === 'right';

    function setSize(name, size) {
        const { least, most } = L.limits(shown, name, space(), usedIn(shown));
        const next = Math.max(least, Math.min(most, size));
        showSize(name, next);
        return next;
    }

    function endSizing(keep) {
        if (!sizing) return;
        const { name, size, edge } = sizing;
        sizing = null;
        edge.classList.remove('active');
        if (keep && size !== null) change(L.resize(shown, name, size));
        else render();
    }

    for (const name of EDGES) {
        const edge = edgeNode(name);
        edge.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            edge.setPointerCapture(e.pointerId);
            edge.classList.add('active');
            sizing = { name, edge, start: sizes[name], at: isUpright(name) ? e.clientX : e.clientY, size: null };
        });
        edge.addEventListener('pointermove', (e) => {
            if (sizing?.edge !== edge) return;
            const moved = (isUpright(name) ? e.clientX : e.clientY) - sizing.at;
            if (moved || sizing.size !== null) sizing.size = setSize(name, sizing.start + moved * SIGN[name]);
        });
        edge.addEventListener('pointerup', () => endSizing(true));
        edge.addEventListener('pointercancel', () => endSizing(false));
        edge.addEventListener('dblclick', () => change(L.resize(shown, name, null)));
        edge.addEventListener('keydown', (e) => {
            if (e.ctrlKey || e.altKey || e.metaKey) return;
            const { least, most } = L.limits(shown, name, space(), usedIn(shown));
            const step = (isUpright(name) ? { ArrowLeft: -1, ArrowRight: 1 } : { ArrowUp: -1, ArrowDown: 1 })[e.key];
            const size = step ? sizes[name] + step * SIGN[name] * (e.shiftKey ? 50 : 10) : { Home: least, End: most }[e.key];
            if (size === undefined) return;
            e.preventDefault();
            e.stopPropagation();
            change(L.resize(shown, name, Math.max(least, Math.min(most, size))));
        });
    }

    new ResizeObserver(() => { if (!sizing) { endDrag(false); render(); } }).observe(dock);
    let hadJobs = false;
    new MutationObserver(() => {
        if (hadJobs === hasJobs()) return;
        hadJobs = !hadJobs;
        render();
    }).observe($('queueList'), { childList: true });

    /** Bring a panel in front of its tabs, if it is open. */
    function bring(id) { if (L.isOpen(shown, id) && !L.isShown(shown, id)) change(L.show(shown, id)); }

    return { load, render, bring, menu, toggle, choose, isVisible: (id) => panelOf(id).checkVisibility(), get layout() { return shown; }, get isSimple() { return isSimple(shown); } };
})();
