// tests/contact-book-dealers-dom.test.js: Contact Book Dealers tab (DESIGN 11.1, 16). Repo fake DOM (no jsdom,
// it does not parse HTML), so the pure logic strings are asserted and the single delegated listener is driven with
// stub targets, as tests/autopilot-view-redesign-dom.test.js does. Injected fake dealer client; no network.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createExtDom, ExtElement } from './fixtures/zoom/fake-dom-ext.js';

const L = await import('../renderer/src/js/components/contact-book-dealers-logic.js');
const V = await import('../renderer/src/js/components/contact-book-dealers.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

const XSS = '<img src=x onerror=alert(1)>"\'&';
function card(over) {
  return Object.assign({
    key: 'k1', name: 'Bergey Truck Center', address: '1 Main St', city: 'Allentown', state: 'PA', geo: [40.6, -75.4], phone: '(610) 555-0100',
    hours: 'M-F 7a-5p', unitTypes: ['tractor'], tags: ['cng'], miles: 4.2, openUnits: 1, full: false, prefLabel: 'PREF #1', integrated: true,
    routeText: 'Reach integrated', phones: [{ tel: '+16105550100', label: 'Main' }], network: 'volvo', networkMatch: true, isNearest: true,
    flag: { on: true, st: 'normal', stars: 4, note: '' }, excludedWhy: null,
  }, over || {});
}
function makeApi(over) {
  const c1 = card();
  const c2 = card({ key: 'k2', name: 'Full Dealer', miles: 9.8, openUnits: 4, full: true, isNearest: false, prefLabel: '', networkMatch: false, flag: { on: true, st: 'last', stars: null, note: '' } });
  const c3 = card({ key: 'k3', name: XSS, miles: 12, isNearest: false, prefLabel: '', excludedWhy: 'Marked Do not use', flag: { on: true, st: 'dnu', stars: null, note: XSS } });
  const api = {
    status: vi.fn(async () => ({ ok: true, dealersUpdated: '2026-05-01', countsUpdated: '2026-05-02', countsAvailable: true, fetchedAt: new Date().toISOString(), offline: false })),
    units: vi.fn(async () => ({ ok: true, units: [{ id: 'B13014', site: 'ABE40', make: 'VOLVO', type: 'tractor', fuel: { value: 'cng', source: 'AAP' } }, { id: 'B2', site: 'BUF', make: 'MACK', type: 'trailer', fuel: { value: 'unknown', source: '' } }] })),
    sites: vi.fn(async () => ({ ok: true, sites: [{ code: 'ABE40' }, { code: 'BUF' }] })),
    getFlags: vi.fn(async () => ({ ok: true, flags: { k3: { st: 'dnu', on: true } } })),
    search: vi.fn(async () => ({ ok: true, meta: { ok: true }, origin: { kind: 'gps', label: 'GPS', geo: [40.6, -75.4], how: 'gps' }, onsite: [], dealers: [c1, c2, c3] })),
    pickForUnit: vi.fn(async () => ({ ok: true, status: 'picked', dealer: { key: 'k1', name: 'Bergey Truck Center' }, reason: 'Closest with room', notes: [],
      result: { steps: ['VOLVO tractor \u00b7 \u26fd CNG unit \u2192 only CNG dealers', 'Skipped Full Dealer (9.8 mi): 4 open units, full at 4'], skipped: [] } })),
    ticketPreview: vi.fn(async () => ({ ok: true, head: 'DEALER WO REQUEST', text: 't', fallbackText: 'f', transient: true, stale: false, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '*Unit* B13014 ' + XSS } }] })),
    setFlag: vi.fn(async (o) => ({ ok: true, flag: Object.assign({ on: true, st: 'normal', stars: null, note: '' }, o) })),
    setPick: vi.fn(async () => ({ ok: true })), clearPick: vi.fn(async () => ({ ok: true })), recomputePick: vi.fn(async () => ({ ok: true })),
    refresh: vi.fn(async () => ({ ok: true })),
  };
  return Object.assign(api, over || {});
}
async function mount(o) {
  const x = o || {};
  const { document } = createExtDom();
  const root = new ExtElement('cbd-root', 'div', null);
  const api = x.api || makeApi();
  const bus = { emit: vi.fn() };
  const toast = { show: vi.fn() };
  const view = V.createDealersView(root, { api, loadLeaflet: x.loadLeaflet || (async () => undefined), mapEl: x.mapEl, bus, toast, copy: vi.fn(async () => {}) });
  await view.activate();
  return { view, root, api, bus, toast, document };
}
// A stub click target: closest('[data-action]') finds it, closest('.cbd-card') finds the supplied card element.
function target(ds, cardEl) {
  const t = { dataset: ds, value: ds.value || '', closest(sel) { if (sel === '[data-action]') return ds.action ? t : null; if (sel === '.cbd-card') return cardEl || null; return null; } };
  return t;
}
const cardEl = (key, name, on, stars) => ({ dataset: { key, name, on: String(on), stars: String(stars) } });
const click = async (root, t) => { root.dispatch('click', { target: t }); await flush(); };
const change = async (root, t) => { root.dispatch('change', { target: t }); await flush(); };

describe('Dealers tab logic (pure)', () => {
  it('escapes untrusted strings everywhere (name, note, reason, ticket)', () => {
    const html = L.cardHtml(card({ name: XSS, flag: { on: true, st: 'normal', stars: null, note: XSS }, excludedWhy: XSS, address: XSS }), {});
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
    expect(L.pickBoxHtml({ ok: true, status: 'picked', dealer: { name: XSS }, reason: XSS, notes: [XSS], result: { steps: [XSS] } }, { unitId: XSS })).not.toContain('<img');
    expect(L.ticketPreviewHtml({ ok: true, head: XSS, transient: false, blocks: [{ type: 'section', text: { text: XSS } }] })).not.toContain('<img');
    expect(L.leftRailHtml(L.defaultState(), [{ id: XSS, fuel: {} }], [{ code: XSS }], XSS)).not.toContain('<img');
    expect(L.resultsHtml({ ok: true, onsite: [XSS], origin: { label: XSS }, dealers: [] }, {})).not.toContain('<img');
  });
  it('badges: NEAREST, PREF, FULL, network, AUTOPILOT PICK, YOUR PICK, LAST RESORT, DO NOT USE, OFF, stars', () => {
    const c = card({ full: true, flag: { on: false, st: 'dnu', stars: 3, note: '' } });
    const t = L.badgesOf(c, { autoPickKey: 'k1', overrideKey: 'k1' }).map((b) => b.text);
    expect(t).toEqual(expect.arrayContaining(['NEAREST', 'PREF #1', 'FULL', 'VOLVO NETWORK', '\ud83e\udd16 AUTOPILOT PICK', 'YOUR PICK', 'DO NOT USE', 'OFF', '\u2605\u2605\u2605']));
    expect(L.badgesOf(card({ flag: { on: true, st: 'last' } }), {}).map((b) => b.text)).toContain('LAST RESORT');
  });
  it('buildQuery per mode and clamps the radius', () => {
    const s = L.defaultState();
    expect(L.buildQuery(s)).toBeNull();
    s.unitId = 'B13014'; s.radiusMi = 999; s.cng = true;
    const q = L.buildQuery(s);
    expect(q.mode).toBe('unit'); expect(q.unitId).toBe('B13014'); expect(q.filters.radiusMi).toBe(150); expect(q.filters.cng).toBe(true);
    s.mode = 'site'; expect(L.buildQuery(s)).toBeNull(); s.siteCode = 'ABE40'; expect(L.buildQuery(s).siteCode).toBe('ABE40');
    s.mode = 'address'; s.address = '  '; expect(L.buildQuery(s)).toBeNull();
  });
  it('live line shows counts, and offline copy in amber text', () => {
    expect(L.liveLine({ ok: true, offline: true, fetchedAt: '2026-05-01T00:00:00Z' }).text).toContain('offline copy from 2026-05-01');
    expect(L.liveLine({ ok: true, offline: false, dealersUpdated: 'A', countsUpdated: 'B', countsAvailable: true }).text).toContain('dealers updated A');
  });
  it('site hint: locator green, fallback amber, no address with Edit', () => {
    expect(L.siteHintHtml({ how: 'locator' })).toContain('ok');
    expect(L.siteHintHtml({ how: 'address' })).toContain('warn');
    expect(L.siteHintHtml({ how: 'none' })).toContain('No address yet');
    expect(L.siteHintHtml({ how: 'none' })).toContain('edit-site');
  });
  it('on-site banner and at most 40 map pins', () => {
    expect(L.resultsHtml({ ok: true, onsite: ['Amerit'], origin: {}, dealers: [] }, {})).toContain('On-site vendor: Amerit');
    const many = Array.from({ length: 60 }, (_, i) => card({ key: 'k' + i }));
    expect(L.mapPins(many, {}).length).toBe(40);
    expect(L.mapPins([card({ key: 'a' }), card({ key: 'b', full: true }), card({ key: 'c', excludedWhy: 'x' })], { autoPickKey: 'a' }).map((p) => p.kind)).toEqual(['autopick', 'full', 'off']);
  });
  it('flag summary and fuel hints in the unit picker', () => {
    expect(L.flagSummaryText({})).toBe('No dealer flags yet');
    const rail = L.leftRailHtml(L.defaultState(), [{ id: 'U1', make: 'VOLVO', type: 'tractor', site: 'ABE40', fuel: { value: 'cng', source: 'AAP' } }, { id: 'U2', fuel: { value: 'diesel', source: 'VIN' } }, { id: 'U3', fuel: { value: 'unknown' } }], [], '');
    expect(rail).toContain('\u26fd CNG \u00b7 from AAP'); expect(rail).toContain('Diesel \u00b7 from VIN'); expect(rail).toContain('fuel unknown');
  });
});

describe('Dealers tab view (delegated listener)', () => {
  it('registers exactly one click and one change listener on the root', async () => {
    const { root } = await mount();
    expect(root.listeners.click.length).toBe(1);
    expect(root.listeners.change.length).toBe(1);
  });
  it('unit mode: pick box with steps and reason, cards with badges, Preview/Recompute only per rules', async () => {
    const { root, view, api } = await mount();
    await change(root, Object.assign(target({ action: 'unit-select' }), { value: 'B13014' }));
    expect(api.search).toHaveBeenCalledTimes(1);
    expect(api.search.mock.calls[0][0]).toMatchObject({ mode: 'unit', unitId: 'B13014' });
    expect(api.pickForUnit).toHaveBeenCalledWith('B13014');
    const html = root.innerHTML;
    expect(html).toContain('Autopilot pick for B13014 \u2192 Bergey Truck Center');
    expect(html).toContain('only CNG dealers');
    expect(html).toContain('Skipped Full Dealer (9.8 mi): 4 open units, full at 4');
    expect(html).toContain('Reason (shown here and on the Approve card; not sent in the DM): Closest with room');
    expect(html).toContain('Preview the Slack ticket');
    expect(html).not.toContain('Recompute');
    expect(html).toContain('AUTOPILOT PICK'); expect(html).toContain('FULL'); expect(html).toContain('LAST RESORT'); expect(html).toContain('DO NOT USE');
    expect(html).toContain('Marked Do not use');
    expect(html).not.toContain('<img src=x');
    expect(view.data.result.dealers.length).toBe(3);
  });
  it('flag controls call dealers:set-flag with the right payload', async () => {
    const { root, api } = await mount();
    await click(root, target({ action: 'mode', mode: 'site' }));
    await change(root, Object.assign(target({ action: 'site-select' }), { value: 'ABE40' }));
    await click(root, target({ action: 'flag-on' }, cardEl('k1', 'Bergey Truck Center', true, 4)));
    expect(api.setFlag).toHaveBeenLastCalledWith({ name: 'Bergey Truck Center', on: false });
    await click(root, target({ action: 'flag-st', st: 'dnu' }, cardEl('k1', 'Bergey Truck Center', true, 4)));
    expect(api.setFlag).toHaveBeenLastCalledWith({ name: 'Bergey Truck Center', st: 'dnu' });
    await click(root, target({ action: 'flag-stars', stars: '5' }, cardEl('k1', 'Bergey Truck Center', true, 4)));
    expect(api.setFlag).toHaveBeenLastCalledWith({ name: 'Bergey Truck Center', stars: 5 });
    await click(root, target({ action: 'flag-stars', stars: '4' }, cardEl('k1', 'Bergey Truck Center', true, 4)));
    expect(api.setFlag).toHaveBeenLastCalledWith({ name: 'Bergey Truck Center', stars: null });
    await change(root, Object.assign(target({ action: 'flag-note' }, cardEl('k1', 'Bergey Truck Center', true, 4)), { value: 'x'.repeat(300) }));
    expect(api.setFlag.mock.calls.at(-1)[0].note.length).toBe(200);
  });
  it('a failed flag save shows a message and does not throw', async () => {
    const api = makeApi({ setFlag: vi.fn(async () => ({ ok: false, code: 'DEALER_NOT_LISTED' })) });
    const { root, toast } = await mount({ api });
    await click(root, target({ action: 'flag-on' }, cardEl('k1', 'Gone', true, 0)));
    expect(toast.show).toHaveBeenCalled();
  });
  it('Make my pick toggles the override through set-pick / clear-pick', async () => {
    const { root, api, view } = await mount();
    await change(root, Object.assign(target({ action: 'unit-select' }), { value: 'B13014' }));
    await click(root, target({ action: 'make-pick' }, cardEl('k2', 'Full Dealer', true, 0)));
    expect(api.setPick).toHaveBeenCalledWith('B13014', 'Full Dealer');
    expect(root.innerHTML).toContain('YOUR PICK');
    await click(root, target({ action: 'make-pick' }, cardEl('k2', 'Full Dealer', true, 0)));
    expect(api.clearPick).toHaveBeenCalledWith('B13014');
    expect(view.data.overrideKey).toBe('');
  });
  it('Preview the Slack ticket renders main\'s blocks, labels a transient preview and never sends', async () => {
    const { root, api } = await mount();
    await change(root, Object.assign(target({ action: 'unit-select' }), { value: 'B13014' }));
    await click(root, target({ action: 'ticket-preview' }));
    expect(api.ticketPreview).toHaveBeenCalledWith({ unitId: 'B13014' });
    expect(root.innerHTML).toContain('Preview only: not staged, nothing will be sent');
    expect(root.innerHTML).toContain('DEALER WO REQUEST');
    expect(root.innerHTML).toContain('*Unit* B13014 &lt;img');
    expect(Object.keys(api).some((k) => /send/i.test(k))).toBe(false);
    await click(root, target({ action: 'ticket-close' }));
    expect(root.innerHTML).not.toContain('Preview only');
  });
  it('map fallback when Leaflet (L) is undefined; the rest still renders', async () => {
    const el = new ExtElement('cbd-map', 'div', null);
    const { root } = await mount({ loadLeaflet: async () => undefined, mapEl: () => el });
    await change(root, Object.assign(target({ action: 'unit-select' }), { value: 'B13014' }));
    await flush();
    expect(el.innerHTML).toContain('The map needs an internet connection');
    expect(root.innerHTML).toContain('Bergey Truck Center');
  });
  it('no-address site hint and Use for tow emits the bus event', async () => {
    const api = makeApi({ search: vi.fn(async () => ({ ok: true, meta: { ok: true }, origin: { kind: 'none', label: '', geo: null, how: 'none' }, onsite: ['Amerit'], dealers: [] })) });
    const { root, bus } = await mount({ api });
    await click(root, target({ action: 'mode', mode: 'site' }));
    await change(root, Object.assign(target({ action: 'site-select' }), { value: 'BUF' }));
    expect(root.innerHTML).toContain('No address yet');
    expect(root.innerHTML).toContain('On-site vendor: Amerit');
    const m = await mount();
    await change(m.root, Object.assign(target({ action: 'unit-select' }), { value: 'B13014' }));
    await click(m.root, target({ action: 'use-tow' }, cardEl('k1', 'Bergey Truck Center', true, 4)));
    expect(m.bus.emit).toHaveBeenCalledWith('contacts:use-address', expect.objectContaining({ name: 'Bergey Truck Center', street: '1 Main St' }));
    expect(bus.emit).not.toHaveBeenCalledWith('contacts:use-address', expect.anything());
  });
  it('filters re-query: chips, network, show, radius, unit type', async () => {
    const { root, api } = await mount();
    await change(root, Object.assign(target({ action: 'unit-select' }), { value: 'B13014' }));
    await click(root, target({ action: 'toggle', key: 'cng' }));
    await click(root, target({ action: 'network', key: 'volvo' }));
    await click(root, target({ action: 'show', show: 'all' }));
    await change(root, Object.assign(target({ action: 'radius' }), { value: '90' }));
    await click(root, target({ action: 'unit-type', type: 'trailer' }));
    const q = api.search.mock.calls.at(-1)[0];
    expect(q.unitType).toBe('trailer');
    expect(q.filters).toMatchObject({ cng: true, networks: ['volvo'], show: 'all', radiusMi: 90 });
  });
  it('Refresh forces a locator refresh and offline shows the amber copy line', async () => {
    const api = makeApi({ status: vi.fn(async () => ({ ok: true, offline: true, fetchedAt: '2026-05-01T00:00:00Z' })) });
    const { root } = await mount({ api });
    expect(root.innerHTML).toContain('offline copy from 2026-05-01');
    await click(root, target({ action: 'refresh' }));
    expect(api.refresh).toHaveBeenCalledWith(true);
  });
});

describe('Leaflet is vendored, not loaded from a CDN', () => {
  it('has the library files and no CDN reference in the view', () => {
    for (const f of ['leaflet-src.esm.js', 'leaflet.css', 'LICENSE', 'images/marker-icon.png']) {
      expect(fs.existsSync(path.join(ROOT, 'renderer/src/vendor/leaflet', f))).toBe(true);
    }
    const src = fs.readFileSync(path.join(ROOT, 'renderer/src/js/components/contact-book-dealers.js'), 'utf8');
    expect(src).not.toMatch(/unpkg|cdnjs|jsdelivr/);
    expect(src).toContain('vendor/leaflet');
    expect(fs.readFileSync(path.join(ROOT, 'renderer/src/vendor/leaflet/leaflet-src.esm.js'), 'utf8')).toContain('1.9.4');
  });
});
