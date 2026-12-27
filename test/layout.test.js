/** The rules of the panels, without a page. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const L = require('../public/layout');

const SMALL = { width: 858, height: 558 }; // the smallest window, without the rail and the top bar
const { simple, editing, big } = Object.fromEntries(Object.entries(L.PRESETS).map(([name, { layout }]) => [name, layout]));

/** Every panel is in one place, or closed. */
function whole(layout) {
    const all = [...L.PLACES.flatMap(name => layout.places[name].panels), ...Object.keys(layout.closed)].sort();
    assert.deepEqual(all, [...L.IDS].sort());
    for (const name of L.PLACES) {
        const { panels, active } = layout.places[name];
        assert.ok(panels.length ? panels.includes(active) : active === null);
        assert.ok(panels.every(id => !L.whyNot(id, name)));
    }
    assert.deepEqual(L.read(JSON.parse(JSON.stringify(layout))), layout);
}

test('the layouts are whole, and all of them fit the smallest window', () => {
    for (const layout of [simple, editing, big]) {
        whole(layout);
        assert.ok(L.fit(layout, SMALL));
        assert.ok(L.fit(layout, { width: 1178, height: 658 }));
    }
    assert.deepEqual(L.fit(simple, { width: 1338, height: 838 }), { left: 0, right: 312, top: 0, bottom: 200, below: 143 });
});

test('panels move, become tabs, close and come back where they were', () => {
    let { layout } = L.move(simple, 'media', 'right');
    assert.deepEqual(layout.places.right, { panels: ['settings', 'media'], active: 'media', size: null });
    assert.deepEqual([L.isShown(layout, 'settings'), L.isOpen(layout, 'settings')], [false, true]);
    layout = L.close(layout, 'media');
    assert.equal(layout.places.right.active, 'settings');
    layout = L.open(layout, 'media');
    assert.equal(L.placeOf(layout, 'media'), 'right');
    whole(layout);
    const refused = L.move(layout, 'timeline', 'left');
    assert.match(refused.problem, /needs width/);
    assert.equal(refused.layout, layout);
    assert.match(L.move(layout, 'media', 'below').problem, /Only the queue/);
});

test('groups change places, and the timeline never lands at a side', () => {
    const { layout } = L.moveGroup(editing, 'left', 'right');
    assert.deepEqual([layout.places.left.panels, layout.places.right.panels, layout.places.right.size], [['settings'], ['media', 'effects'], 300]);
    whole(layout);
    assert.match(L.moveGroup(editing, 'left', 'bottom').problem, /needs width/);
    assert.match(L.moveGroup(editing, 'bottom', 'right').problem, /needs width/);
    const top = L.moveGroup(editing, 'bottom', 'top').layout;
    assert.deepEqual([top.places.bottom.panels, top.places.top.panels, top.places.top.size], [[], ['timeline'], 260]);
    assert.equal(L.moveGroup(editing, 'left', 'top').layout.places.top.size, null); // a width is no height
});

test('any order of changes keeps every panel', () => {
    let layout = simple;
    let seed = 7;
    const pick = (list) => { seed = (seed * 1103515245 + 12345) % 2147483648; return list[seed % list.length]; };
    for (let i = 0; i < 3000; i++) {
        const id = pick(L.IDS);
        layout = pick([
            () => L.move(layout, id, pick(L.PLACES)).layout, () => L.close(layout, id), () => L.open(layout, id),
            () => L.moveGroup(layout, pick(L.PLACES), pick(L.PLACES)).layout, () => L.resize(layout, pick(L.PLACES.filter(name => layout.places[name].panels.length).concat('left')), 50 + (seed % 900)),
        ])();
        for (const name of L.PLACES) if (!layout.places[name].panels.length) layout = L.resize(layout, name, null);
        whole(layout);
        const space = { width: 858 + (seed % 1500), height: 558 + (seed % 900) };
        const sizes = L.fit(layout, space);
        if (!sizes) continue;
        assert.ok(sizes.left + sizes.right <= space.width - 240 && sizes.top + sizes.bottom + sizes.below <= space.height - 150);
    }
});

test('a damaged layout is not used, and one of another version loses no panel', () => {
    const damage = [
        null, [], 'x', {}, { version: 1 }, { ...simple, version: 9 }, { ...simple, places: { ...simple.places, left: undefined } },
        { ...simple, places: { ...simple.places, left: { panels: ['settings'], active: 'settings', size: null } } }, // twice
        { ...simple, places: { ...simple.places, bottom: { panels: [], active: null, size: null }, left: { panels: ['timeline'], active: 'timeline', size: null } } },
        ...[-5, 'wide', NaN, 1e9, undefined].map(size => ({ ...simple, places: { ...simple.places, right: { panels: ['settings'], active: 'settings', size } } })),
    ];
    for (const saved of damage) assert.equal(L.read(saved), null, JSON.stringify(saved));
    const newer = structuredClone(simple);
    newer.places.right.panels.push('markers');
    newer.places.right.active = 'markers';
    assert.ok(L.isSame(L.read(newer), simple));
    const older = structuredClone(simple);
    delete older.closed.media;
    assert.deepEqual(L.read(older).closed, { media: 'left', effects: 'left', properties: 'right' });
});

test('large places give way in a small window, and too much does not fit', () => {
    const wide = L.resize(L.resize(editing, 'left', 2000), 'bottom', 1500);
    const sizes = L.fit(wide, SMALL);
    assert.ok(sizes.left >= 232 && sizes.right >= 300 && sizes.left + sizes.right <= 858 - 240 - 20);
    assert.ok(sizes.bottom >= 200);
    const { now, least, most } = L.limits(wide, 'bottom', SMALL);
    assert.ok(least <= now && now <= most);
    const full = L.move(L.move(editing, 'media', 'top').layout, 'settings', 'top').layout;
    assert.equal(L.fit(full, SMALL), null);
    assert.ok(L.fit(full, { width: 1800, height: 1000 }));
});
