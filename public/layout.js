/**
 * layout.js - Where the panels are, as one plain object. No page code, so it can be tested alone.
 *
 * Layout: { version, places: { left, right, top, bottom, below }, closed: { panel: place it had } }
 * Place:  { panels: [ids], active: id or null, size: pixels or null for the usual size }
 *
 * Panels in one place are tabs. Every known panel is in exactly one place, or closed. A layout
 * says nothing about the screen: fit() works out what is possible in a window. A new panel, such
 * as Properties, only needs an entry in PANELS and an element in the page.
 */
const VideoForgeLayout = (() => {
    const VERSION = 1;
    const GAP = 10;
    const PLACES = ['left', 'right', 'top', 'bottom', 'below'];
    const isSide = (place) => place === 'left' || place === 'right';
    /** Smallest and usual size of a place: the width at the sides, else the height. */
    const USUAL = { left: 248, right: 312, top: 200, bottom: 200, below: 143 };
    const VIEWER = { width: 240, height: 150 };

    /**
     * places: where it may go. home: where it opens the first time. least: its smallest width and height.
     * refusal: what to say for a place where it cannot be.
     */
    const PANELS = {
        media: { name: 'Media', home: 'left', places: ['left', 'right', 'top', 'bottom'], least: { width: 232, height: 190 } },
        effects: { name: 'Effects', home: 'left', places: ['left', 'right', 'top', 'bottom'], least: { width: 232, height: 190 } },
        settings: { name: 'Export settings', home: 'right', places: ['left', 'right', 'top', 'bottom'], least: { width: 300, height: 250 } },
        properties: { name: 'Properties', home: 'right', places: ['left', 'right', 'top', 'bottom'], least: { width: 260, height: 190 } },
        timeline: { name: 'Timeline', home: 'bottom', places: ['top', 'bottom'], least: { width: 520, height: 200 }, refusal: 'The timeline needs width, so it only goes to the top or the bottom.' },
        queue: { name: 'Queue', home: 'below', places: PLACES, least: { width: 260, height: 120 } },
    };
    const IDS = Object.keys(PANELS);
    const BELOW = 'Only the queue goes there.';

    const place = (panels = [], size = null, active = panels[0] ?? null) => ({ panels, active, size });
    const make = (places, closed) => ({ version: VERSION, places: Object.fromEntries(PLACES.map(name => [name, places[name] || place()])), closed });

    const PRESETS = {
        simple: { name: 'Simple', layout: make({ right: place(['settings']), bottom: place(['timeline']), below: place(['queue']) }, { media: 'left', effects: 'left', properties: 'right' }) },
        editing: { name: 'Editing', layout: make({ left: place(['media', 'effects'], 300), right: place(['settings']), bottom: place(['timeline'], 260), below: place(['queue']) }, { properties: 'right' }) },
        big: { name: 'Big timeline', layout: make({ right: place(['media', 'settings']), bottom: place(['timeline'], 430), below: place(['queue']) }, { effects: 'right', properties: 'right' }) },
    };

    // ─── Look things up ─────────────────────────────────────────────
    const placeOf = (layout, id) => PLACES.find(name => layout.places[name].panels.includes(id)) || null;
    const isOpen = (layout, id) => placeOf(layout, id) !== null;
    /** Is it on the screen, and not behind another tab? */
    const isShown = (layout, id) => layout.places[placeOf(layout, id)]?.active === id;
    /** Do they look the same? */
    const isSame = (a, b) => JSON.stringify(a.places) === JSON.stringify(b.places);

    /** Why a panel cannot be in a place, or null. */
    function whyNot(id, name) {
        if (PANELS[id].places.includes(name)) return null;
        return name === 'below' ? BELOW : PANELS[id].refusal || `${PANELS[id].name} cannot go there.`;
    }

    // ─── Change ─────────────────────────────────────────────────────
    const change = (layout, places, closed = layout.closed) => ({ ...layout, places: { ...layout.places, ...places }, closed });

    function without(layout, id) {
        const name = placeOf(layout, id);
        if (!name) return layout;
        const { panels, active, size } = layout.places[name];
        const index = panels.indexOf(id);
        const rest = panels.filter(other => other !== id);
        return change(layout, { [name]: { panels: rest, active: active === id ? rest[Math.min(index, rest.length - 1)] ?? null : active, size: rest.length ? size : null } });
    }

    function close(layout, id) {
        const name = placeOf(layout, id);
        return name ? { ...without(layout, id), closed: { ...layout.closed, [id]: name } } : layout;
    }

    /** Put a panel in a place, in front of the other tabs there. Returns { layout, problem }. */
    function move(layout, id, name) {
        const problem = whyNot(id, name);
        if (problem || placeOf(layout, id) === name) return { layout, problem };
        const { [id]: was, ...closed } = layout.closed;
        const next = without(layout, id);
        const { panels, size } = next.places[name];
        return { layout: change(next, { [name]: { panels: [...panels, id], active: id, size } }, closed), problem: null };
    }

    /** Open it where it was before. */
    const open = (layout, id) => (isOpen(layout, id) ? show(layout, id) : move(layout, id, layout.closed[id] || PANELS[id].home).layout);
    const show = (layout, id) => { const name = placeOf(layout, id); return change(layout, { [name]: { ...layout.places[name], active: id } }); };

    /** Move all tabs of a place. If there are others, both change places. */
    function moveGroup(layout, from, to) {
        const [a, b] = [layout.places[from], layout.places[to]];
        if (from === to || !a.panels.length) return { layout, problem: null };
        const problem = a.panels.map(id => whyNot(id, to)).find(Boolean) || b.panels.map(id => whyNot(id, from)).find(Boolean) || null;
        if (problem) return { layout, problem };
        const sized = (group, was, now) => ({ ...group, size: isSide(was) === isSide(now) ? group.size : null });
        return { layout: change(layout, { [from]: b.panels.length ? sized(b, to, from) : place(), [to]: sized(a, from, to) }), problem: null };
    }

    const resize = (layout, name, size) => change(layout, { [name]: { ...layout.places[name], size: size === null ? null : Math.round(size) } });

    // ─── A window ───────────────────────────────────────────────────
    const leastOf = (name, panels) => Math.max(...panels.map(id => PANELS[id].least[isSide(name) ? 'width' : 'height']));

    /**
     * The size of every place in a window: { left, right, top, bottom, below }, 0 if it is empty, or null if
     * the layout does not fit. used: the places that are there now. The largest places give way first.
     */
    function fit({ places }, { width, height }, used = PLACES.filter(name => places[name].panels.length)) {
        const sizes = Object.fromEntries(PLACES.map(name => [name, 0]));
        const least = {};
        for (const name of used) {
            least[name] = leastOf(name, places[name].panels);
            sizes[name] = Math.max(least[name], places[name].size ?? USUAL[name]);
        }
        const shrink = (names, room) => {
            const over = () => names.reduce((sum, name) => sum + (sizes[name] ? sizes[name] + GAP : 0), 0) - room;
            const spare = (name) => sizes[name] - (least[name] || 0);
            for (const name of [...names].sort((a, b) => spare(b) - spare(a))) if (over() > 0) sizes[name] -= Math.min(spare(name), over());
            return over() <= 0;
        };
        // The right place goes from top to bottom, so the wide panels only get what it leaves
        const across = Math.max(0, ...used.filter(name => !isSide(name)).flatMap(name => places[name].panels).map(id => PANELS[id].least.width));
        const right = shrink(['right'], width - across);
        const wide = shrink(['left', 'right'], width - VIEWER.width);
        const high = shrink(['top', 'bottom', 'below'], height - VIEWER.height);
        return right && wide && high ? sizes : null;
    }

    /** How large a place can be made now. */
    function limits(layout, name, space, used) {
        const sizes = fit(layout, space, used);
        if (!sizes) return null;
        const others = (isSide(name) ? ['left', 'right'] : ['top', 'bottom', 'below']).filter(other => other !== name && sizes[other]);
        const room = isSide(name) ? space.width - VIEWER.width : space.height - VIEWER.height;
        const least = leastOf(name, layout.places[name].panels);
        let most = room - GAP - others.reduce((sum, other) => sum + sizes[other] + GAP, 0);
        if (name === 'right') most = Math.min(most, space.width - GAP - Math.max(0, ...['top', 'bottom', 'below'].filter(other => sizes[other]).flatMap(other => layout.places[other].panels).map(id => PANELS[id].least.width)));
        return { now: sizes[name], least, most: Math.max(least, most) };
    }

    // ─── Read what was saved ────────────────────────────────────────
    const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

    /**
     * A saved layout, or null if it is damaged. Panels that this version does not know are left out, and
     * new ones are closed, so an older or newer version never loses a panel.
     */
    function read(saved) {
        if (!isObject(saved) || saved.version !== VERSION || !isObject(saved.places) || !isObject(saved.closed)) return null;
        const seen = new Set();
        const places = {};
        for (const name of PLACES) {
            const found = saved.places[name];
            if (!isObject(found) || !Array.isArray(found.panels) || !(found.size === null || (Number.isFinite(found.size) && found.size > 0 && found.size < 20000))) return null;
            const panels = found.panels.filter(id => typeof id === 'string' && Object.hasOwn(PANELS, id));
            if (panels.some(id => seen.has(id) || whyNot(id, name)) || new Set(panels).size !== panels.length) return null;
            for (const id of panels) seen.add(id);
            places[name] = place(panels, panels.length ? found.size : null, panels.includes(found.active) ? found.active : panels[0] ?? null);
        }
        const closed = {};
        for (const id of IDS) if (!seen.has(id)) closed[id] = PANELS[id].places.includes(saved.closed[id]) ? saved.closed[id] : PANELS[id].home;
        return make(places, closed);
    }

    return { PLACES, PANELS, IDS, PRESETS, GAP, USUAL, isSide, placeOf, isOpen, isShown, isSame, whyNot, move, open, show, close, moveGroup, resize, fit, limits, read };
})();

if (typeof module !== 'undefined') module.exports = VideoForgeLayout;
