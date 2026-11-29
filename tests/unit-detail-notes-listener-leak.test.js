// tests/unit-detail-notes-listener-leak.test.js — perf A2 renderer leak.
// renderRepairPane subscribes to window.fleet.onNotesUpdated for the live
// timeline refresh. Repeated renders and unit switches must leave exactly ONE
// notes:updated listener, the callback must still refresh the CURRENT unit's
// timeline, and closing the panel (ui:unit-deselect) removes the listener.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const busHandlers = vi.hoisted(() => ({}));
vi.mock('../renderer/src/js/bridge.js', () => ({ notes: {}, ai: {}, aap: {}, relay: {}, vendor: {}, files: {} }));
vi.mock('../renderer/src/js/bus.js', () => ({ default: {
  on(ev, fn) { (busHandlers[ev] = busHandlers[ev] || []).push(fn); return () => {}; }, emit() {}, off() {},
} }));
vi.mock('../renderer/src/js/state.js', () => ({ default: { get() {}, set() {}, on() {}, slice() { return {}; } } }));
vi.mock('../renderer/src/js/components/toast.js', () => ({ default: { show() {} } }));
vi.mock('../renderer/src/js/views/vendor-review-modal.js', () => ({ open() {} }));
vi.mock('../renderer/src/js/views/dealer-wo-modal.js', () => ({ open() {} }));
vi.mock('../renderer/src/js/views/wr-modal.js', () => ({ open() {}, readFileAsAttachment: async () => null }));

const m = await import('../renderer/src/js/views/unit-detail.js');
const { createMiniDocument } = await import('./fixtures/mini-dom.js');

// Fake preload bridge: same contract as preload.js on() (returns an off-fn).
function fakeFleet() {
  const set = new Set();
  return {
    listeners: set,
    onNotesUpdated(cb) { set.add(cb); return () => set.delete(cb); },
    fire(data) { [...set].forEach((cb) => cb(data)); },
  };
}

const unit = (id) => ({ equipmentId: id, relaySynced: true, workRequestId: 'svc-' + id, vendor: 'Amerit',
  _secondaryWRs: [], _plannedWRData: null });

describe('unit-detail notes:updated listener (A2 leak)', () => {
  let prevWin, prevDoc, fleet, doc;
  beforeEach(() => {
    vi.useFakeTimers();
    prevWin = globalThis.window; prevDoc = globalThis.document;
    fleet = fakeFleet();
    doc = createMiniDocument();
    globalThis.document = doc;
    globalThis.window = { fleet };
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    globalThis.window = prevWin; globalThis.document = prevDoc;
  });

  function mount(h) {
    doc.body.innerHTML = '<div class="dp-section-count">0 events</div><div class="dp-orcha-timeline"></div>' + h;
  }

  it('20 re-renders of one unit leave exactly one listener', () => {
    for (let i = 0; i < 20; i++) m.renderRepairPane(unit('A1'));
    expect(fleet.listeners.size).toBe(1);
  });

  it('switching units leaves one listener, bound to the current unit, and it still refreshes the timeline', () => {
    m.renderRepairPane(unit('A1'));
    m.renderRepairPane(unit('A1'));
    mount(m.renderRepairPane(unit('B2')));
    expect(fleet.listeners.size).toBe(1);

    // Old unit's update: nothing listens for A1 any more, timeline untouched.
    fleet.fire({ unitId: 'A1', timeline: '11/18 - old unit entry' });
    expect(doc.querySelector('.dp-orcha-timeline').innerHTML).toBe('');

    // Current unit's update refreshes the timeline and the count.
    fleet.fire({ unitId: 'B2', timeline: '11/18 - vendor called back\n11/19 - parts ordered' });
    const tl = doc.querySelector('.dp-orcha-timeline');
    expect(tl.querySelectorAll('.dp-tl3-item').length).toBe(2);
    expect(tl.innerHTML).toContain('vendor called back');
    expect(tl.innerHTML).toContain('parts ordered');
    expect(doc.querySelector('.dp-section-count').textContent).toBe('2 events');
  });

  it('ui:unit-deselect (panel closed) removes the listener; the next render subscribes again', () => {
    const host = doc.createElement('div');
    m.init(host);
    m.renderRepairPane(unit('C3'));
    expect(fleet.listeners.size).toBe(1);
    (busHandlers['ui:unit-deselect'] || []).forEach((fn) => fn());
    expect(fleet.listeners.size).toBe(0);
    mount(m.renderRepairPane(unit('C3')));
    expect(fleet.listeners.size).toBe(1);
    fleet.fire({ unitId: 'C3', timeline: '11/20 - ready for pickup' });
    expect(doc.querySelector('.dp-orcha-timeline').innerHTML).toContain('ready for pickup');
  });
});
