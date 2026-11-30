// tests/unit-detail-repair-timeline-dom.test.js — Unit Detail Repair Timeline in place (design §15.2-§15.6,
// §23 fake-DOM bullets, MF-12, §28.5) on the mini-dom with the vi.mock set of
// tests/unit-detail-notes-listener-leak.test.js (plus a modal stub for the Draft correction modal).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const hoisted = vi.hoisted(() => ({ busHandlers: {}, toastShow: null, modalShow: null }));
vi.mock('../renderer/src/js/bridge.js', () => ({ notes: {}, ai: {}, aap: {}, relay: {}, vendor: {}, files: {} }));
vi.mock('../renderer/src/js/bus.js', () => ({ default: {
  on(ev, fn) { (hoisted.busHandlers[ev] = hoisted.busHandlers[ev] || []).push(fn); return () => {}; }, emit() {}, off() {},
} }));
vi.mock('../renderer/src/js/state.js', () => ({ default: { get() {}, set() {}, on() {}, slice() { return {}; } } }));
vi.mock('../renderer/src/js/components/toast.js', () => ({ default: { show: (...a) => hoisted.toastShow && hoisted.toastShow(...a) } }));
vi.mock('../renderer/src/js/components/modal.js', () => ({ default: { show: (...a) => hoisted.modalShow && hoisted.modalShow(...a), close() {} } }));
vi.mock('../renderer/src/js/views/vendor-review-modal.js', () => ({ open() {} }));
vi.mock('../renderer/src/js/views/dealer-wo-modal.js', () => ({ open() {} }));
vi.mock('../renderer/src/js/views/wr-modal.js', () => ({ open() {}, readFileAsAttachment: async () => null }));

const m = await import('../renderer/src/js/views/unit-detail.js');
const { createMiniDocument } = await import('./fixtures/mini-dom.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const AT = new Date(2026, 10, 29, 15, 0).getTime();
const HOUR = 3600000;
const FULL_DEALER = 'M & K Truck Centers - Dunmore, PA (Volvo)';
let seq = 0;
const nextId = () => 'U' + (++seq);

function ev(i, over) {
  return Object.assign({ id: 'rt_' + i, kind: 'dealer_replied', at: AT - i * HOUR, atPrecision: 'minute', source: 'decisiv', sourceLabel: 'Decisiv',
    verification: 'Reported', owner: 'dealer', ownerLabel: FULL_DEALER, actorSide: 'dealer', headline: 'Dealer replied ' + i,
    context: '', span: null, evidence: { confirmations: [], text: 'evidence text ' + i, channel: 'decisiv' }, readOnly: false }, over || {});
}
function payload(unitId, events, over) {
  return Object.assign({ ok: true, available: true, rev: 1, unitId, episode: { episodeId: unitId + ':202611260000', openedAt: AT - 3 * 24 * HOUR, closedAt: null, readOnly: false },
    status: { topLine: '3 days OOS \u00b7 Repair \u00b7 ETR Unknown', next: 'Unknown', situation: { text: 'Dealer working on it.' }, weOwe: [],
      lines: { header: 'Waiting on: M&K Dunmore since 11/27 \u00b7 We owe: nothing open', lastOurs: 'Last by us: Follow-up sent 11/29 (Decisiv)' }, location: null },
    events: events.slice(0, 5), total: events.length, legacyLines: [], reason: null }, over || {});
}
// rtGet over a list of all events; opts.offset/limit slice it (like view.get).
function server(unitId, all, over) {
  const s = { all, over: over || {} };
  s.get = vi.fn(async (_id, o) => {
    const off = (o && o.offset) || 0;
    const lim = (o && o.limit) || (off ? 20 : 5);
    return Object.assign(payload(unitId, s.all, s.over), { events: s.all.slice(off, off + lim) });
  });
  return s;
}
function fakeFleet(extra) {
  const set = new Set();
  return Object.assign({
    listeners: set,
    onNotesUpdated(cb) { set.add(cb); return () => set.delete(cb); },
    fire(data) { [...set].forEach((cb) => cb(data)); },
    addTimeline: vi.fn(async () => ({ ok: true })),
    rtNoteManual: vi.fn(async () => ({ ok: true })),
    hideTimeline: vi.fn(async () => ({ ok: true })),
    editTimeline: vi.fn(async () => ({ ok: true })),
    rtHideEvent: vi.fn(async () => ({ ok: true })),
    rtEditEvent: vi.fn(async (_u, _e, t) => ({ ok: true, headline: t })),
  }, extra || {});
}
const unitOf = (id, over) => Object.assign({ equipmentId: id, relaySynced: true, workRequestId: 'svc-' + id, vendor: 'Volvo (ASIST)', lifecycleState: 'Unavailable',
  dealerName: FULL_DEALER, savedOffsiteUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/20945735', _secondaryWRs: [], _plannedWRData: null }, over || {});

describe('unit-detail Repair Timeline (structured + legacy modes)', () => {
  let prevWin, prevDoc, doc, fleet, toasts;
  beforeEach(() => {
    vi.useFakeTimers();
    prevWin = globalThis.window; prevDoc = globalThis.document;
    doc = createMiniDocument();
    globalThis.document = doc;
    toasts = [];
    hoisted.toastShow = (...a) => toasts.push(a);
    hoisted.modalShow = null;
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    globalThis.window = prevWin; globalThis.document = prevDoc;
  });
  function useFleet(f) { fleet = f; globalThis.window = { fleet: f, confirm: () => true }; return f; }
  async function mount(unit) {
    doc.body.innerHTML = m.renderRepairPane(unit);
    await vi.advanceTimersByTimeAsync(250);
  }
  const items = () => doc.querySelectorAll('.dp-rt-list .dp-tl3-item');
  const count = () => doc.querySelector('.dp-section-count').textContent;

  it('stays in the Repair pane with the same title, + button, input row and .dp-orcha-timeline; no new tab', async () => {
    const id = nextId();
    useFleet(fakeFleet({ rtGet: server(id, [ev(1)]).get }));
    await mount(unitOf(id));
    const pane = doc.querySelector('#dp-pane-repair');
    expect(pane).toBeTruthy();
    expect(pane.querySelector('.dp-section-title').textContent).toBeDefined();
    expect(pane.textContent).toContain('Repair Timeline');
    expect(pane.querySelector('#dp-tl-add')).toBeTruthy();
    expect(pane.querySelector('#dp-tl-input-row')).toBeTruthy();
    expect(pane.querySelectorAll('.dp-orcha-timeline').length).toBe(1);
    const src = fs.readFileSync(path.join(ROOT, 'renderer/src/js/views/unit-detail.js'), 'utf8');
    const tabs = src.slice(src.indexOf('function renderTabs('), src.indexOf('function renderTabs(') + 1500);
    expect([...tabs.matchAll(/\{id:'(\w+)'/g)].map((x) => x[1])).toEqual(['repair', 'intel', 'actions', 'history']);
  });

  it('newest 5 events, Show more appends 20, expand shows evidence; no event filter', async () => {
    const id = nextId();
    const all = Array.from({ length: 30 }, (_x, i) => ev(i + 1));
    const s = server(id, all);
    useFleet(fakeFleet({ rtGet: s.get }));
    await mount(unitOf(id));
    expect(items().length).toBe(5);
    expect(items()[0].getAttribute('data-ev')).toBe('rt_1');
    expect(count()).toBe('30 events');
    expect(doc.querySelector('.dp-rt-filter')).toBeNull();
    const more = doc.querySelector('.dp-rt-more');
    expect(more.textContent).toBe('Show more (25)');
    more.click();
    await vi.advanceTimersByTimeAsync(10);
    expect(s.get).toHaveBeenLastCalledWith(id, { offset: 5, limit: 20 });
    expect(items().length).toBe(25);
    expect(doc.querySelector('.dp-rt-more').textContent).toBe('Show more (5)');
    const it3 = items()[2];
    expect(it3.querySelector('.dp-rt-ev__more').hidden).toBe(true);
    it3.querySelector('.dp-rt-details-btn').click();
    expect(it3.querySelector('.dp-rt-ev__more').hidden).toBe(false);
    expect(it3.querySelector('.dp-rt-ev__more').textContent).toContain('evidence text 3');
  });

  it('never keeps more than 200 events in the DOM', async () => {
    const id = nextId();
    const s = server(id, Array.from({ length: 260 }, (_x, i) => ev(i + 1)));
    useFleet(fakeFleet({ rtGet: s.get }));
    await mount(unitOf(id));
    for (let i = 0; i < 12; i++) {
      const b = doc.querySelector('.dp-rt-more');
      if (!b || b.disabled) break;
      b.click();
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(items().length).toBe(200);
    expect(doc.querySelector('.dp-rt-more').textContent).toBe('Open History for older entries');
  });

  it('Reason → Status → Work Done in one block; first open shows (work request), the payload upgrades it to (dealer)', async () => {
    const id = nextId();
    let release;
    const gate = new Promise((r) => { release = r; });
    useFleet(fakeFleet({ rtGet: vi.fn(async () => { await gate; return payload(id, [ev(1)], { reason: 'Cab harness replacement' }); }) }));
    await mount(unitOf(id, { issueDetails: 'Cab lights flicker and unit will not start', correction: 'L1: Replace with new; L2: Replaced cab harness' }));
    expect(doc.querySelector('.dp-wo-cause-block .dp-wo-reason').textContent).toBe('Reason: Cab lights flicker and unit will not start (work request)');
    release();
    await vi.advanceTimersByTimeAsync(10);
    const blocks = doc.querySelectorAll('.dp-wo-cause-block');
    expect(blocks.length).toBe(1);
    expect(blocks[0].querySelector('.dp-wo-reason').textContent).toBe('Reason: Cab harness replacement (dealer)');
    expect(blocks[0].querySelectorAll('.dp-wo-cause__label').map((n) => n.textContent)).toEqual(['Reason:', 'Status:', 'Work Done:']);
  });

  it('review #5 (320170): the "Ready for pickup" pill is hidden while the completion rule says not complete; shown with a credible completion', async () => {
    const tag = () => doc.querySelector('.dp-wo-card .dp-ai-tag--status');
    const st320170 = { topLine: '3 days OOS \u00b7 Awaiting tow / at yard \u00b7 ETR Unknown', next: 'correct AAP status', situation: { text: 'Repair stage: Awaiting tow / at yard.' },
      weOwe: [{ key: 'correct', text: 'correct AAP status' }], towPending: true, completion: null,
      lines: { header: 'Waiting on: Uptime Center (tow assignment) since 11/26 \u00b7 We owe: correct AAP status', lastOurs: '' }, location: null };
    const u = (id) => unitOf(id, { savedRepairStatus: 'Ready for pickup', savedPrimaryComponent: 'CHASSIS' });
    const id = nextId();
    let release;
    const gate = new Promise((r) => { release = r; });
    useFleet(fakeFleet({ rtGet: vi.fn(async () => { await gate; return payload(id, [ev(1)], { status: st320170 }); }) }));
    await mount(u(id));
    expect(tag().hidden).toBe(false);                     // cold open, no payload yet: today's card
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(tag().hidden).toBe(true);
    expect(doc.querySelector('.dp-wo-card .dp-ai-tag--component').hidden).toBe(false);
    expect(doc.querySelector('.dp-wo-cause-block').textContent).toContain('Awaiting tow / at yard');
    // a cached payload paints synchronously with the pill already hidden
    doc.body.innerHTML = m.renderRepairPane(u(id));
    expect(tag().hidden).toBe(true);
    // credible completion (321908-shaped): the pill stays
    const id2 = nextId();
    useFleet(fakeFleet({ rtGet: server(id2, [ev(1)], { status: Object.assign({}, st320170, { towPending: false, completion: { at: AT, source: 'decisiv' } }) }).get }));
    await mount(u(id2));
    expect(tag().hidden).toBe(false);
    // a non-completion status is never hidden
    const id3 = nextId();
    useFleet(fakeFleet({ rtGet: server(id3, [ev(1)], { status: st320170 }).get }));
    await mount(unitOf(id3, { savedRepairStatus: 'Repair in progress' }));
    expect(tag().hidden).toBe(false);
  });

  it('"Reason: Unknown" instead of a missing line', async () => {
    const id = nextId();
    useFleet(fakeFleet());
    await mount(unitOf(id, { cause: 'L1: Damage; L2: Damage' }));
    expect(doc.querySelector('.dp-wo-cause-block .dp-wo-reason').textContent).toBe('Reason: Unknown');
  });

  it('a failed addTimeline leaves no item, keeps the input and shows a toast', async () => {
    const id = nextId();
    const f = useFleet(fakeFleet({ rtGet: server(id, [ev(1)]).get, addTimeline: vi.fn(async () => ({ ok: false, error: 'disk full' })) }));
    await mount(unitOf(id));
    const before = doc.querySelectorAll('.dp-tl3-item').length;
    doc.querySelector('#dp-tl-input').value = 'called dealer, no answer';
    doc.querySelector('#dp-tl-submit').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(doc.querySelectorAll('.dp-tl3-item').length).toBe(before);
    expect(doc.querySelector('#dp-tl-input').value).toBe('called dealer, no answer');
    expect(f.rtNoteManual).not.toHaveBeenCalled();
    expect(toasts.some((t) => /Not saved: disk full/.test(t[1]))).toBe(true);
  });

  it('a failed hide restores the item (structured event and legacy line)', async () => {
    const id = nextId();
    useFleet(fakeFleet({ rtGet: server(id, [ev(1), ev(2)]).get, rtHideEvent: vi.fn(async () => ({ ok: false, code: 'DB_ERROR' })) }));
    await mount(unitOf(id));
    items()[0].querySelector('.dp-tl3-hide-btn').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(items().length).toBe(2);
    expect(items()[0].hidden).toBe(false);
    expect(toasts.some((t) => /Not hidden/.test(t[1]))).toBe(true);

    const id2 = nextId();
    useFleet(fakeFleet({ hideTimeline: vi.fn(async () => { throw new Error('ipc down'); }) }));
    await mount(unitOf(id2, { repairTimeline: '11/20 - dealer called back' }));
    const leg = doc.querySelector('.dp-orcha-timeline .dp-tl3-item');
    leg.querySelector('.dp-tl3-hide-btn').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(doc.querySelectorAll('.dp-orcha-timeline .dp-tl3-item').length).toBe(1);
    expect(doc.querySelector('.dp-orcha-timeline .dp-tl3-item').hidden).toBe(false);
  });

  it('an rt push with the same id order patches only the changed items', async () => {
    const id = nextId();
    const s = server(id, [ev(1), ev(2), ev(3)]);
    const f = useFleet(fakeFleet({ rtGet: s.get }));
    await mount(unitOf(id));
    const second = items()[1];
    s.all = [ev(1, { headline: 'Dealer replied 1 (edited)' }), ev(2), ev(3)];
    s.over = { rev: 2 };
    f.fire({ unitId: id, rt: { rev: 2 } });
    await vi.advanceTimersByTimeAsync(350);
    expect(items()[0].querySelector('.dp-rt-ev__head').textContent).toBe('Dealer replied 1 (edited)');
    expect(items()[1]).toBe(second);
    // A push with an older or equal rev is ignored.
    const calls = s.get.mock.calls.length;
    f.fire({ unitId: id, rt: { rev: 2 } });
    await vi.advanceTimersByTimeAsync(350);
    expect(s.get.mock.calls.length).toBe(calls);
  });

  it('an rt push with an inserted event replaces the list and shows the new event first', async () => {
    const id = nextId();
    const s = server(id, [ev(1), ev(2)]);
    const f = useFleet(fakeFleet({ rtGet: s.get }));
    await mount(unitOf(id));
    s.all = [ev(0, { headline: 'ETR revised \u2192 11/30' }), ev(1), ev(2)];
    s.over = { rev: 3 };
    f.fire({ unitId: id, rt: { rev: 3 } });
    await vi.advanceTimersByTimeAsync(350);
    expect(items().map((n) => n.getAttribute('data-ev'))).toEqual(['rt_0', 'rt_1', 'rt_2']);
    expect(count()).toBe('3 events');
  });

  it('structured mode: a legacy {unitId, timeline} push after an add triggers one rtGet and the manual entry shows once', async () => {
    const id = nextId();
    const s = server(id, [ev(1), ev(2)]);
    const f = useFleet(fakeFleet({ rtGet: s.get }));
    await mount(unitOf(id));
    const calls = s.get.mock.calls.length;
    doc.querySelector('#dp-tl-input').value = 'dealer lost power, check back Monday';
    doc.querySelector('#dp-tl-submit').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.addTimeline).toHaveBeenCalledTimes(1);
    const entry = f.addTimeline.mock.calls[0][1];
    expect(f.rtNoteManual).toHaveBeenCalledWith(id, entry);
    expect(items()[0].querySelector('.dp-rt-ev__meta').textContent).toBe('Manual \u00b7 Amazon');
    s.all = [ev(-1, { id: 'rt_man', kind: 'manual', source: 'manual', sourceLabel: 'Manual \u00b7 Amazon', verification: 'Manual', headline: 'dealer lost power, check back Monday', entry }), ev(1), ev(2)];
    s.over = { rev: 2 };
    f.fire({ unitId: id, timeline: entry + '\n11/28 - some AI line' });
    f.fire({ unitId: id, timeline: entry + '\n11/28 - some AI line' });
    await vi.advanceTimersByTimeAsync(350);
    expect(s.get.mock.calls.length).toBe(calls + 1);
    const hits = items().filter((n) => n.textContent.includes('dealer lost power, check back Monday'));
    expect(hits.length).toBe(1);
    expect(hits[0].getAttribute('data-ev')).toBe('rt_man');
    expect(doc.querySelector('[data-rt-local]')).toBeNull();
  });

  it('manual events carry data-entry and structured events do not; ✕ on each goes to its own IPC', async () => {
    const id = nextId();
    const raw = '11/27 - dealer lost power';
    const man = ev(1, { id: 'rt_m', kind: 'manual', source: 'manual', sourceLabel: 'Manual \u00b7 Amazon', verification: 'Manual', headline: 'dealer lost power', entry: raw });
    const s = server(id, [man, ev(2)]);
    const f = useFleet(fakeFleet({ rtGet: s.get }));
    await mount(unitOf(id));
    expect(decodeURIComponent(items()[0].getAttribute('data-entry'))).toBe(raw);
    expect(items()[1].hasAttribute('data-entry')).toBe(false);

    items()[0].querySelector('.dp-tl3-hide-btn').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.hideTimeline).toHaveBeenCalledWith(id, raw);
    expect(f.rtHideEvent).not.toHaveBeenCalled();
    expect(items().length).toBe(1);
    // After the rt push the hidden manual event stays gone.
    s.all = [ev(2)];
    s.over = { rev: 2 };
    f.fire({ unitId: id, rt: { rev: 2 } });
    await vi.advanceTimersByTimeAsync(350);
    expect(items().map((n) => n.getAttribute('data-ev'))).toEqual(['rt_2']);

    items()[0].querySelector('.dp-tl3-hide-btn').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.rtHideEvent).toHaveBeenCalledWith(id, 'rt_2');
    expect(f.hideTimeline).toHaveBeenCalledTimes(1);
  });

  it('editing a manual event: only the new text shows after the refetch; a 300-character structured edit is kept (2-line clamp in CSS)', async () => {
    const id = nextId();
    const raw = '11/27 - old text';
    const man = ev(1, { id: 'rt_m', kind: 'manual', source: 'manual', sourceLabel: 'Manual \u00b7 Amazon', verification: 'Manual', headline: 'old text', entry: raw });
    const s = server(id, [man, ev(2)]);
    const f = useFleet(fakeFleet({ rtGet: s.get }));
    await mount(unitOf(id));
    items()[0].querySelector('.dp-tl3-edit-btn').click();
    const inp = items()[0].querySelector('.dp-tl3-edit-input');
    expect(inp.value).toBe('old text');
    inp.value = 'new text';
    items()[0].querySelector('.dp-tl3-edit-save').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.editTimeline).toHaveBeenCalledWith(id, raw, 'new text');
    expect(f.rtEditEvent).not.toHaveBeenCalled();
    s.all = [ev(0, { id: 'rt_m2', kind: 'manual', source: 'manual', sourceLabel: 'Manual \u00b7 Amazon', verification: 'Manual', headline: 'new text', entry: '11/27 - new text' }), ev(2)];
    s.over = { rev: 2 };
    f.fire({ unitId: id, timeline: '11/27 - new text' });
    await vi.advanceTimersByTimeAsync(350);
    const text = doc.querySelector('.dp-rt-list').textContent;
    expect(text).toContain('new text');
    expect(text).not.toContain('old text');

    const long = 'y'.repeat(300);
    const structured = items().find((n) => n.getAttribute('data-ev') === 'rt_2');
    structured.querySelector('.dp-tl3-edit-btn').click();
    structured.querySelector('.dp-tl3-edit-input').value = long;
    structured.querySelector('.dp-tl3-edit-save').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(f.rtEditEvent).toHaveBeenCalledWith(id, 'rt_2', long);
    expect(structured.querySelector('.dp-rt-ev__head').textContent).toBe(long);
    const css = fs.readFileSync(path.join(ROOT, 'renderer/src/css/fleet.css'), 'utf8');
    expect(/\.dp-rt-ev__head\s*\{[^}]*-webkit-line-clamp:\s*2/.test(css)).toBe(true);
  });

  it('20 re-renders keep exactly one notes:updated listener', async () => {
    const id = nextId();
    const f = useFleet(fakeFleet({ rtGet: server(id, [ev(1)]).get }));
    for (let i = 0; i < 20; i++) m.renderRepairPane(unitOf(id));
    await vi.advanceTimersByTimeAsync(250);
    expect(f.listeners.size).toBe(1);
  });

  it('MF-12: a closed-episode payload renders manual events without ✏ / ✕', async () => {
    const id = nextId();
    const man = ev(1, { kind: 'manual', source: 'manual', verification: 'Manual', entry: '11/20 - x note', readOnly: true });
    const s = server(id, [man, ev(2, { readOnly: true })], { episode: { episodeId: id + ':x', closedAt: AT, readOnly: true } });
    useFleet(fakeFleet({ rtGet: s.get }));
    await mount(unitOf(id));
    expect(items().length).toBe(2);
    expect(doc.querySelector('.dp-rt-list .dp-tl3-edit-btn')).toBeNull();
    expect(doc.querySelector('.dp-rt-list .dp-tl3-hide-btn')).toBeNull();
  });

  it('§28.5: the WR card keeps the full vendor / dealer names, event lines use the short name', async () => {
    const id = nextId();
    useFleet(fakeFleet({ rtGet: server(id, [ev(1)]).get }));
    await mount(unitOf(id));
    expect(doc.querySelector('.dp-wo-card__vendor').textContent).toBe('Volvo (ASIST)');
    expect(doc.querySelector('.dp-offsite-card__dealer').textContent).toBe(FULL_DEALER);
    const meta = items()[0].querySelector('.dp-rt-ev__meta').textContent;
    expect(meta).toContain('Waiting on M&K Dunmore');
    expect(meta).not.toContain('Truck Centers');
  });

  it('Draft correction opens the Add Relay Comment modal pre-filled, Internal only; nothing is posted', async () => {
    const id = nextId();
    const s = server(id, [ev(1)]);
    s.over = { status: { topLine: '3 days OOS \u00b7 Awaiting tow / at yard \u00b7 ETR Unknown', next: 'Unknown', weOwe: [{ key: 'correct', text: 'correct AAP status' }],
      lines: { header: 'Waiting on: Uptime Center (tow assignment) since 11/26 \u00b7 We owe: correct AAP status' } } };
    const f = useFleet(fakeFleet({ rtGet: s.get }));
    globalThis.window.relayWrites = { addComment: vi.fn(async () => ({ ok: true })) };
    let shown = null;
    hoisted.modalShow = (cfg) => { shown = cfg; const p = doc.createElement('div'); p.innerHTML = cfg.body; doc.body.appendChild(p); if (cfg.onMount) cfg.onMount(p); };
    await mount(unitOf(id, { geofence: 'ABE40' }));
    doc.querySelector('[data-rt-draft-correction]').click();
    await vi.advanceTimersByTimeAsync(10);
    expect(shown && shown.title).toContain('Add Relay comment');
    expect(doc.querySelector('#ra-cm-text').value).toBe('Correction: unit ' + id + ' has not been repaired. It is still at ABE40 awaiting tow to M&K Dunmore (no dealer check-in recorded).');
    expect(doc.querySelector('#ra-cm-visibility').value).toBe('internal');
    expect(globalThis.window.relayWrites.addComment).not.toHaveBeenCalled();
    expect(f.addTimeline).not.toHaveBeenCalled();
  });

  describe('legacy mode', () => {
    it('no rtGet: today\'s markup, the "requested … update … vendor" line is visible', async () => {
      const id = nextId();
      useFleet(fakeFleet());
      await mount(unitOf(id, { repairTimeline: '11/18 - Requested an update from the vendor\n11/19 - parts ordered' }));
      const its = doc.querySelectorAll('.dp-orcha-timeline .dp-tl3-item.dp-tl3-dot--ai');
      expect(its.length).toBe(2);
      expect(doc.querySelector('.dp-rt-list')).toBeNull();
      expect(its[0].textContent).toContain('Requested an update from the vendor');
      expect(count()).toBe('2 events');
    });

    it('legacy live push redacts a personal name in the display and keeps the raw line in data-entry', async () => {
      const id = nextId();
      const f = useFleet(fakeFleet());
      await mount(unitOf(id));
      f.fire({ unitId: id, timeline: '11/20 - John Smith - confirmed parts arrival' });
      const it2 = doc.querySelector('.dp-orcha-timeline .dp-tl3-item');
      expect(it2.textContent).not.toContain('John Smith');
      expect(it2.querySelector('.dp-tl3-text').textContent).toBe('confirmed parts arrival');
      expect(decodeURIComponent(it2.getAttribute('data-entry'))).toBe('11/20 - John Smith - confirmed parts arrival');
    });

    it('legacy fallback when rtGet throws, returns available:false, or episode:null (Active unit)', async () => {
      const cases = [
        vi.fn(async () => { throw new Error('no handler'); }),
        vi.fn(async () => ({ ok: true, available: false })),
        vi.fn(async (u) => ({ ok: true, available: true, rev: 0, unitId: u, episode: null, status: null, events: [], total: 0, legacyLines: [], reason: null })),
      ];
      for (const rtGet of cases) {
        const id = nextId();
        const f = useFleet(fakeFleet({ rtGet }));
        await mount(unitOf(id, { repairTimeline: '11/18 - dealer called\n11/19 - parts ordered' }));
        expect(rtGet).toHaveBeenCalled();
        expect(doc.querySelector('.dp-rt-list')).toBeNull();
        expect(doc.querySelectorAll('.dp-orcha-timeline .dp-tl3-dot--ai').length).toBe(2);
        // The live push now renders synchronously through the legacy builder.
        f.fire({ unitId: id, timeline: '11/20 - ready for pickup' });
        expect(doc.querySelector('.dp-orcha-timeline').textContent).toContain('ready for pickup');
      }
    });
  });

  describe('History tab Timeline (N) toggle', () => {
    const ymd = (ms) => { const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
    it('matches an rt_episode by downDate (±1 day) and shows it read-only, newest 5 + Show more', async () => {
      const id = nextId();
      const opened = new Date(2026, 9, 1, 9).getTime();
      const epId = id + ':202610010900';
      const all = Array.from({ length: 8 }, (_x, i) => ev(i + 1, { readOnly: true }));
      const rtGet = vi.fn(async (_u, o) => ({ ok: true, available: true, rev: 1, unitId: id, episode: { episodeId: epId, closedAt: opened + 5 * 86400000, readOnly: true },
        events: all.slice((o && o.offset) || 0, ((o && o.offset) || 0) + ((o && o.limit) || 5)), total: all.length, legacyLines: [] }));
      useFleet(fakeFleet({
        rtGet, rtEpisodes: vi.fn(async () => ({ ok: true, episodes: [{ episodeId: epId, openedAt: opened, closedAt: opened + 5 * 86400000, count: 8 }] })),
        breakdownHistory: vi.fn(async () => ({ breakdowns: [{ downDate: ymd(opened + 86400000 * 0.5), backDate: ymd(opened + 5 * 86400000), days: 5, rootCause: 'Harness' }], summary: '' })),
      }));
      doc.body.innerHTML = m.renderHistoryPane(unitOf(id));
      m._wireHistoryPane(unitOf(id));
      await vi.advanceTimersByTimeAsync(10);
      const tog = doc.querySelector('[data-bd-tl]');
      expect(tog.textContent).toBe('Timeline (8)');
      tog.click();
      await vi.advanceTimersByTimeAsync(10);
      expect(rtGet).toHaveBeenCalledWith(id, { episodeId: epId });
      const box = doc.querySelector('.dp-bd-timeline');
      expect(box.hidden).toBe(false);
      expect(box.querySelectorAll('.dp-tl3-item').length).toBe(5);
      expect(box.querySelector('.dp-tl3-edit-btn')).toBeNull();
      expect(box.querySelector('.dp-tl3-hide-btn')).toBeNull();
      box.querySelector('[data-hist-more]').click();
      await vi.advanceTimersByTimeAsync(10);
      expect(rtGet).toHaveBeenLastCalledWith(id, { episodeId: epId, offset: 5, limit: 20 });
      expect(box.querySelectorAll('.dp-tl3-item').length).toBe(8);
      expect(box.querySelector('[data-hist-more]')).toBeNull();
    });

    it('with no rt_episode, uses the timelineArchive entry closed within ±2 days of backDate as "Orcha (archived)"', async () => {
      const id = nextId();
      const back = new Date(2026, 8, 10, 12).getTime();
      useFleet(fakeFleet({
        rtGet: vi.fn(), rtEpisodes: vi.fn(async () => ({ ok: true, episodes: [] })),
        breakdownHistory: vi.fn(async () => ({ breakdowns: [{ downDate: ymd(back - 20 * 86400000), backDate: ymd(back), days: 20 }], summary: '' })),
      }));
      globalThis.window.notes = { getUnit: vi.fn(async () => ({ timelineArchive: [{ closedAt: new Date(back + 86400000).toISOString(), timeline: '09/07 - Attempted to contact dealer\n09/09 - Dealer confirmed repairs complete' }] })) };
      doc.body.innerHTML = m.renderHistoryPane(unitOf(id));
      m._wireHistoryPane(unitOf(id));
      await vi.advanceTimersByTimeAsync(10);
      const tog = doc.querySelector('[data-bd-tl]');
      expect(tog.textContent).toBe('Timeline (2)');
      tog.click();
      await vi.advanceTimersByTimeAsync(10);
      const its = doc.querySelectorAll('.dp-bd-timeline .dp-tl3-item');
      expect(its.length).toBe(2);
      expect(its[0].textContent).toContain('Dealer confirmed repairs complete');
      expect(its[0].querySelector('.dp-rt-ev__meta').textContent).toBe('Orcha (archived)');
      expect(window.fleet.rtGet).not.toHaveBeenCalled();
    });
  });
});
