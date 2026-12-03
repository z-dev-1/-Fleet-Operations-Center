// tests/relay-actions-modal-dom.test.js
// Unit detail → WR-card "⚠ Escalate" / "💬 Add Relay Comment" and header
// "⟳ Change Lifecycle" modals (renderer/src/js/views/relay-actions.js). Runs the
// real module against a recording fake modal.js and fake DOM elements (no jsdom).
// The raw ungated writes (window.aapApi.updateEscalations, window.aap.setLifecycle)
// THROW, so any call to them fails the test: only the gated bridge may write.
import { describe, it, expect, beforeEach, vi } from 'vitest';

const toast = vi.hoisted(() => ({ show: vi.fn() }));
const fakeModal = vi.hoisted(() => {
  const st = { opts: null, panel: null };
  return {
    st,
    show: vi.fn((o) => { st.opts = o; if (o.onMount) o.onMount(st.panel); }),
    close: vi.fn(),
    isOpen: vi.fn(() => false),
  };
});
vi.mock('../renderer/src/js/bridge.js', () => ({ notes: {}, ai: {}, aap: {}, relay: {}, vendor: {}, files: {} }));
vi.mock('../renderer/src/js/bus.js', () => ({ default: { on() {}, emit() {}, off() {} } }));
vi.mock('../renderer/src/js/state.js', () => ({ default: { get() {}, set() {}, on() {} } }));
vi.mock('../renderer/src/js/components/toast.js', () => ({ default: toast }));
vi.mock('../renderer/src/js/views/vendor-review-modal.js', () => ({ open() {} }));
vi.mock('../renderer/src/js/views/dealer-wo-modal.js', () => ({ open() {} }));
vi.mock('../renderer/src/js/views/wr-modal.js', () => ({ open() {}, readFileAsAttachment: async () => null }));
vi.mock('../renderer/src/js/components/modal.js', () => ({ default: fakeModal }));

const { createMiniDocument } = await import('./fixtures/mini-dom.js');
const ra = await import('../renderer/src/js/views/relay-actions.js');
const m = await import('../renderer/src/js/views/unit-detail.js');

const WR = '0a1b2c3d-1111-2222-3333-444455556666';
const WR2 = '9f8e7d6c-1111-2222-3333-444455556666';
const ASSET = 'https://aap-na.corp.amazon.com/v2/asset/AAID1';
const UNIT = { equipmentId: '322168', workRequestId: WR, assetUrl: ASSET, lifecycleState: 'Unavailable', vendor: 'Rush' };
const LIVE = [
  { value: 'FAS', displayText: 'FAS' },
  { value: 'MCS_LEAD', displayText: 'MCS Lead' },
  { value: 'MCS_HIGH_VALUE_ESTIMATE', displayText: 'MCS High Value Estimate' },
  { value: 'TOWING', displayText: 'Towing' },
  { value: 'MCS_CARRIER_UPDATE_REQUEST', displayText: 'Carrier Update Request' },
];
const LABELS = ['FAS', 'MCS Lead', 'MCS High Value Estimate', 'MCS Reactivation', 'TOM Pending Action',
  'Document Request', 'MCS Recovery SIM Post Repair', 'MCS Carrier Update Request'];
const SELECTORS = ['#ra-esc-target', '#ra-esc-hve', '#ra-esc-reactivation-hint', '#ra-esc-amount', '#ra-esc-reason',
  '#ra-esc-draft', '#ra-esc-count', '#ra-stale', '#ra-fills', '#ra-cm-template', '#ra-cm-text', '#ra-cm-draft',
  '#ra-cm-count', '#ra-cm-visibility', '#ra-lc-state', '#ra-lc-reason'];

function el() {
  return {
    value: '', hidden: true, disabled: false, textContent: '', attrs: {}, listeners: {},
    addEventListener(ev, fn) { (this.listeners[ev] = this.listeners[ev] || []).push(fn); },
    fire(ev) { return Promise.all((this.listeners[ev] || []).map((f) => f({ target: this }))); },
    getAttribute(k) { return this.attrs[k] == null ? null : this.attrs[k]; },
    focus: vi.fn(),
  };
}
function mkPanel(removeVals) {
  const map = {};
  SELECTORS.forEach((s) => { map[s] = el(); });
  map['#ra-esc-amount'].value = '0';
  map['#ra-cm-visibility'].value = 'vendor';   // the body's selected option
  const chips = (removeVals || []).map((v) => { const b = el(); b.attrs['data-ra-remove'] = v; return b; });
  return { map, chips, querySelector: (s) => map[s] || null, querySelectorAll: (s) => (s === '[data-ra-remove]' ? chips : []) };
}
const q = (s) => fakeModal.st.panel.map[s];
const action = (label) => fakeModal.st.opts.actions.find((a) => a.label === label);
const optionTexts = (html) => [...html.matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((x) => x[1]);
const type = (s, v) => { q(s).value = v; return q(s).fire('input'); };
const choose = (s, v) => { q(s).value = v; return q(s).fire('change'); };

let deps;
beforeEach(() => {
  toast.show.mockClear();
  fakeModal.show.mockClear();
  fakeModal.close.mockClear();
  fakeModal.st.opts = null;
  globalThis.window = {
    aapApi: {
      escalationOptions: vi.fn(async () => ({ ok: true, enabled: true, options: LIVE, current: [] })),
      updateEscalations: vi.fn(() => { throw new Error('RAW WRITE'); }),
    },
    aap: { setLifecycle: vi.fn(() => { throw new Error('RAW WRITE'); }) },
    relayWrites: {
      escalate: vi.fn(async () => ({ ok: true, outcome: 'sent' })),
      addComment: vi.fn(async () => ({ ok: true, outcome: 'sent' })),
      changeLifecycle: vi.fn(async () => ({ ok: true, outcome: 'sent', result: { success: true } })),
      draftAction: vi.fn(async () => ({ ok: true, draft: 'OFFSITE EST SUBMITTED - <FILL: vendor>', placeholders: ['vendor'],
        freshness: { warnings: ['Offsite notes are 72 h old (scraped 11/16 08:00) \u2014 may be stale'], stale: true } })),
      draftComment: vi.fn(async () => ({ ok: true, draft: 'vendor says parts eta friday, see https://x.example/Path' })),
      lifecycleOptions: vi.fn(async () => ({ ok: true, states: ['ACTIVE', 'UNAVAILABLE', 'ORDERED', 'END_OF_LIFE'],
        reasons: ['HEALTHY', 'OFFSITE_SHOP_REPAIR', 'PARTS_DELAY'] })),
    },
  };
  deps = { modal: fakeModal, bridge: window.relayWrites, aapApi: window.aapApi, toast,
    confirm: vi.fn(() => true), verifyLifecycle: vi.fn(async () => true) };
});

async function openEsc(current) {
  window.aapApi.escalationOptions.mockImplementation(async () => ({ ok: true, enabled: true, options: LIVE, current: current || [] }));
  fakeModal.st.panel = mkPanel(current);
  await ra.openEscalationModal(UNIT, WR, deps);
}

describe('escalation modal', () => {
  it('lists the 8 RG targets in order, never towing, with the towing note, HVE amount 0 + hint and no threshold', async () => {
    await openEsc();
    expect(window.aapApi.escalationOptions).toHaveBeenCalledWith({ aaid: 'AAID1', workRequestId: WR });
    const o = fakeModal.st.opts;
    expect(o.title).toBe('Escalate WR 0a1b2c3d');
    const texts = optionTexts(o.body);
    expect(texts[0]).toBe('');
    expect(texts.slice(1).map((t) => t.replace(' (not offered for this fleet)', ''))).toEqual(LABELS);
    expect(texts.some((t) => /tow/i.test(t))).toBe(false);
    expect(o.body).not.toContain('TOWING');
    expect(o.body).toContain('Document Request (not offered for this fleet)');
    expect(o.body).toMatch(/<option value="DOCUMENT_REQUEST" disabled>/);
    expect(o.body).toContain(ra.TOWING_NOTE);
    expect(o.body).toContain('id="ra-esc-amount" type="number" min="0" step="0.01" value="0"');
    expect(o.body).toContain('confirm threshold with MCS lead');
    expect(o.body).toContain('maxlength="2000"');
    expect(o.body).toContain('You approve the exact text before anything is sent.');
    for (const n of ['2500', '2,500', '1000', '1,000']) expect(o.body).not.toContain(n);
    expect(o.actions.map((a) => a.label)).toEqual(['Cancel', 'Submit escalation']);
  });

  it('resolveTargetOptions maps live values (towing filtered) and isTowingOption catches value or text', () => {
    const r = ra.resolveTargetOptions(LIVE);
    expect(r.map((x) => x.key)).toEqual(ra.RG_TARGETS.map((t) => t.key));
    expect(r.find((x) => x.key === 'MCS_CARRIER_UPDATE_REQUEST').value).toBe('MCS_CARRIER_UPDATE_REQUEST');
    expect(r.find((x) => x.key === 'MCS_REACTIVATION')).toMatchObject({ value: null, disabled: true });
    expect(r.some((x) => x.value === 'TOWING')).toBe(false);
    expect(ra.isTowingOption({ value: 'X', displayText: 'Tow request' })).toBe(true);
    expect(ra.isTowingOption({ value: 'FAS', displayText: 'FAS' })).toBe(false);
  });

  it('HVE target shows the amount field; Draft calls draftAction and shows freshness warnings + fills', async () => {
    await openEsc();
    await choose('#ra-esc-target', 'MCS_HIGH_VALUE_ESTIMATE');
    expect(q('#ra-esc-hve').hidden).toBe(false);
    await choose('#ra-esc-target', 'MCS_REACTIVATION');
    expect(q('#ra-esc-hve').hidden).toBe(true);
    expect(q('#ra-esc-reactivation-hint').hidden).toBe(false);
    // The first HVE pick auto-drafted; the not-offered Reactivation pick did not.
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
    const arg = window.relayWrites.draftAction.mock.calls[0][0];
    expect(arg).toMatchObject({ kind: 'escalation', target: 'MCS_HIGH_VALUE_ESTIMATE', workRequestId: WR, userInputs: { estAmount: 0 } });
    expect(arg.unit.equipmentId).toBe('322168');
    expect(q('#ra-esc-reason').value).toBe('OFFSITE EST SUBMITTED - <FILL: vendor>');
    expect(q('#ra-stale').textContent).toContain('\u26A0 Offsite notes are 72 h old');
    expect(q('#ra-fills').textContent).toContain('Fill before sending: <FILL: vendor>');
    expect(window.relayWrites.escalate).not.toHaveBeenCalled();
  });

  it('HVE amount field: pre-filled from the unit estimate; only a typed amount is sent to the drafter', async () => {
    fakeModal.st.panel = mkPanel();
    await ra.openEscalationModal(Object.assign({}, UNIT, { estimatePendingCost: '$4,850.50' }), WR, deps);
    expect(fakeModal.st.opts.body).toContain('id="ra-esc-amount" type="number" min="0" step="0.01" value="4850.5"');
    q('#ra-esc-amount').value = '4850.5';
    await choose('#ra-esc-target', 'MCS_HIGH_VALUE_ESTIMATE');
    expect(window.relayWrites.draftAction.mock.calls[0][0].userInputs).toEqual({ estAmount: 0 });
    await type('#ra-esc-amount', '3000');
    deps.confirm.mockReturnValue(true);
    await q('#ra-esc-draft').fire('click');
    expect(window.relayWrites.draftAction.mock.calls[1][0].userInputs).toEqual({ estAmount: 3000 });
    // Planned/secondary WR: its totalCost is the pending estimate; no estimate -> field stays 0.
    fakeModal.st.panel = mkPanel();
    await ra.openEscalationModal(Object.assign({}, UNIT, { _secondaryWRs: [{ workRequestId: WR2, totalCost: 1200 }] }), WR2, deps);
    expect(fakeModal.st.opts.body).toContain('value="1200"');
    expect(ra.unitEstAmount({})).toBe(0);
    expect(ra.unitEstAmount({ estimatePendingCost: 'n/a' })).toBe(0);
  });

  it('Submit closes the modal BEFORE bridge.escalate with add:[liveValue]; raw updateEscalations never called', async () => {
    await openEsc();
    await choose('#ra-esc-target', 'MCS_HIGH_VALUE_ESTIMATE');
    await q('#ra-esc-draft').fire('click');
    await action('Submit escalation').onClick();
    expect(fakeModal.close).toHaveBeenCalledTimes(1);
    expect(window.relayWrites.escalate).toHaveBeenCalledTimes(1);
    expect(fakeModal.close.mock.invocationCallOrder[0]).toBeLessThan(window.relayWrites.escalate.mock.invocationCallOrder[0]);
    expect(window.relayWrites.escalate).toHaveBeenCalledWith({ workRequestId: WR, aaid: 'AAID1', add: ['MCS_HIGH_VALUE_ESTIMATE'],
      remove: [], comment: 'OFFSITE EST SUBMITTED - <FILL: vendor>', unit: '322168', aiDrafted: true });
    expect(window.aapApi.updateEscalations).not.toHaveBeenCalled();
    expect(toast.show.mock.calls.at(-1)[0]).toBe('success');
  });

  it('refuses a disabled target, an empty reason and an already-applied team', async () => {
    await openEsc(['FAS']);
    await choose('#ra-esc-target', 'DOCUMENT_REQUEST');
    await type('#ra-esc-reason', 'NEED DOCS');
    await action('Submit escalation').onClick();
    await choose('#ra-esc-target', 'MCS_LEAD');
    await type('#ra-esc-reason', '   ');
    await action('Submit escalation').onClick();
    await choose('#ra-esc-target', 'FAS');
    await type('#ra-esc-reason', 'PUSH VENDOR');
    await action('Submit escalation').onClick();
    expect(window.relayWrites.escalate).not.toHaveBeenCalled();
    expect(fakeModal.close).not.toHaveBeenCalled();
  });

  it('Remove chip de-escalates via bridge.escalate with remove:[value], add:[]', async () => {
    await openEsc(['FAS']);
    expect(fakeModal.st.opts.body).toContain('data-ra-remove="FAS"');
    await fakeModal.st.panel.chips[0].fire('click');
    expect(fakeModal.close.mock.invocationCallOrder[0]).toBeLessThan(window.relayWrites.escalate.mock.invocationCallOrder[0]);
    expect(window.relayWrites.escalate).toHaveBeenCalledWith({ workRequestId: WR, aaid: 'AAID1', add: [], remove: ['FAS'],
      comment: '', unit: '322168', aiDrafted: false });
    expect(window.aapApi.updateEscalations).not.toHaveBeenCalled();
  });

  it('Carrier Update Request removal needs a typed comment', async () => {
    await openEsc(['MCS_CARRIER_UPDATE_REQUEST']);
    await fakeModal.st.panel.chips[0].fire('click');
    expect(window.relayWrites.escalate).not.toHaveBeenCalled();
    expect(q('#ra-esc-reason').focus).toHaveBeenCalled();
    await type('#ra-esc-reason', 'CARRIER UPDATED');
    await fakeModal.st.panel.chips[0].fire('click');
    expect(window.relayWrites.escalate).toHaveBeenCalledWith(expect.objectContaining({
      add: [], remove: ['MCS_CARRIER_UPDATE_REQUEST'], comment: 'CARRIER UPDATED' }));
  });

  it('opts.initialTarget pre-selects HVE when offered, shows the amount row, and drafts/sends nothing on its own', async () => {
    fakeModal.st.panel = mkPanel();
    await ra.openEscalationModal(UNIT, WR, deps, { initialTarget: 'MCS_HIGH_VALUE_ESTIMATE' });
    expect(q('#ra-esc-target').value).toBe('MCS_HIGH_VALUE_ESTIMATE');
    expect(q('#ra-esc-hve').hidden).toBe(false);
    expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    expect(window.relayWrites.escalate).not.toHaveBeenCalled();
    expect(fakeModal.close).not.toHaveBeenCalled();
    await type('#ra-esc-reason', 'OFFSITE EST SUBMITTED - PLEASE REVIEW');
    await action('Submit escalation').onClick();
    expect(window.relayWrites.escalate).toHaveBeenCalledTimes(1);
    expect(window.relayWrites.escalate.mock.calls[0][0]).toMatchObject({ workRequestId: WR, add: ['MCS_HIGH_VALUE_ESTIMATE'], remove: [] });
    expect(window.aapApi.updateEscalations).not.toHaveBeenCalled();
  });

  it('opts.initialTarget is ignored when AAP does not offer that target', async () => {
    window.aapApi.escalationOptions.mockImplementation(async () => ({ ok: true, enabled: true,
      options: LIVE.filter((o) => o.value !== 'MCS_HIGH_VALUE_ESTIMATE'), current: [] }));
    fakeModal.st.panel = mkPanel();
    await ra.openEscalationModal(UNIT, WR, deps, { initialTarget: 'MCS_HIGH_VALUE_ESTIMATE' });
    expect(q('#ra-esc-target').value).toBe('');
    expect(q('#ra-esc-hve').hidden).toBe(true);
  });

  describe('MCS HVE card hooks: opts.autoDraft and opts.onSent', () => {
    const settle = () => new Promise((r) => setImmediate(r));
    async function openHve(opts) {
      fakeModal.st.panel = mkPanel();
      await ra.openEscalationModal(UNIT, WR, deps, Object.assign({ initialTarget: 'MCS_HIGH_VALUE_ESTIMATE' }, opts || {}));
      await settle();
    }
    it('initialTarget + autoDraft drafts exactly once for MCS_HIGH_VALUE_ESTIMATE and never sends', async () => {
      await openHve({ autoDraft: true });
      expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
      expect(window.relayWrites.draftAction.mock.calls[0][0]).toMatchObject({ kind: 'escalation', target: 'MCS_HIGH_VALUE_ESTIMATE', workRequestId: WR });
      expect(q('#ra-esc-reason').value).toContain('OFFSITE EST SUBMITTED');
      expect(window.relayWrites.escalate).not.toHaveBeenCalled();
      expect(fakeModal.close).not.toHaveBeenCalled();
    });
    it('without autoDraft nothing is drafted (the Pending Estimates overlay path is unchanged)', async () => {
      await openHve();
      expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    });
    it('autoDraft does nothing when the target is not offered', async () => {
      window.aapApi.escalationOptions.mockImplementation(async () => ({ ok: true, enabled: true, options: LIVE.filter((o) => o.value !== 'MCS_HIGH_VALUE_ESTIMATE'), current: [] }));
      await openHve({ autoDraft: true });
      expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    });
    it('onSent fires once, only after the submitted escalation was sent', async () => {
      const onSent = vi.fn();
      await openHve({ autoDraft: true, onSent });
      expect(onSent).not.toHaveBeenCalled();
      await action('Submit escalation').onClick();
      expect(window.relayWrites.escalate).toHaveBeenCalledTimes(1);
      expect(onSent).toHaveBeenCalledTimes(1);
      expect(onSent.mock.calls[0][0]).toMatchObject({ ok: true, outcome: 'sent' });
    });
    it.each([
      [{ ok: true, outcome: 'pending-approval' }], [{ ok: true, outcome: 'skipped-not-approved' }], [{ ok: false, outcome: 'failed', error: 'x' }], [null],
    ])('onSent does not fire for %j', async (result) => {
      window.relayWrites.escalate.mockImplementation(async () => result);
      const onSent = vi.fn();
      await openHve({ autoDraft: true, onSent });
      await action('Submit escalation').onClick();
      expect(window.relayWrites.escalate).toHaveBeenCalledTimes(1);
      expect(onSent).not.toHaveBeenCalled();
    });
    it('onSent does not fire when the bridge throws, and a throwing onSent does not change the result toast', async () => {
      window.relayWrites.escalate.mockImplementation(async () => { throw new Error('boom'); });
      const onSent = vi.fn();
      await openHve({ autoDraft: true, onSent });
      await action('Submit escalation').onClick();
      expect(onSent).not.toHaveBeenCalled();
      window.relayWrites.escalate.mockImplementation(async () => ({ ok: true, outcome: 'sent' }));
      toast.show.mockClear();
      await openHve({ autoDraft: true, onSent: () => { throw new Error('cb'); } });
      await action('Submit escalation').onClick();
      expect(toast.show).toHaveBeenCalledWith('success', 'Escalation sent.');
    });
    it('a removal never fires onSent', async () => {
      const onSent = vi.fn();
      window.aapApi.escalationOptions.mockImplementation(async () => ({ ok: true, enabled: true, options: LIVE, current: ['FAS'] }));
      fakeModal.st.panel = mkPanel(['FAS']);
      await ra.openEscalationModal(UNIT, WR, deps, { onSent });
      await fakeModal.st.panel.chips[0].fire('click');
      expect(window.relayWrites.escalate).toHaveBeenCalledTimes(1);
      expect(onSent).not.toHaveBeenCalled();
    });
  });
  it('not enabled for the user → an explanation modal with only Close', async () => {
    window.aapApi.escalationOptions.mockImplementation(async () => ({ ok: true, enabled: false, options: [], current: [] }));
    fakeModal.st.panel = mkPanel();
    await ra.openEscalationModal(UNIT, WR, deps);
    expect(fakeModal.st.opts.body).toContain('not enabled for your AAP user');
    expect(fakeModal.st.opts.actions.map((a) => a.label)).toEqual(['Close']);
  });
});

describe('comment modal opts (Autopilot Vendor follow-up)', () => {
  const settle = () => new Promise((r) => setImmediate(r));
  async function openWith(opts) {
    fakeModal.st.panel = mkPanel();
    await ra.openCommentModal(UNIT, WR, deps, opts);
    await settle();
  }
  it('initialTemplate offsite-update + autoDraft pre-selects the template and auto-drafts once, no prompt, no write', async () => {
    await openWith({ initialTemplate: 'offsite-update', autoDraft: true, followUp: { followupId: 'fu_0123456789abcdef' } });
    expect(q('#ra-cm-template').value).toBe('offsite-update');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
    expect(window.relayWrites.draftAction.mock.calls[0][0]).toMatchObject({ kind: 'comment', template: 'offsite-update', workRequestId: WR, userInputs: {} });
    expect(q('#ra-cm-text').value).toBe('OFFSITE EST SUBMITTED - <FILL: vendor>');
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(window.relayWrites.addComment).not.toHaveBeenCalled();
    // Re-selecting the same template does not draft again.
    await choose('#ra-cm-template', 'offsite-update');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
  });
  it('repair timeline §16: followUp.arrivedAt adds the UNIT ARRIVED line after the first line of the Offsite Update draft', async () => {
    const ARR = new Date(2026, 10, 27, 14, 5).getTime();
    window.relayWrites.draftAction.mockImplementationOnce(async () => ({ ok: true, draft: 'OFFSITE - V - U - C\nRO#: 1\nNOTES: X', placeholders: [] }));
    await openWith({ initialTemplate: 'offsite-update', autoDraft: true, followUp: { followupId: 'fu_0123456789abcdef', arrivedAt: ARR } });
    expect(window.relayWrites.draftAction.mock.calls[0][0]).toMatchObject({ kind: 'comment', template: 'offsite-update', userInputs: {} });
    expect(q('#ra-cm-text').value).toBe('OFFSITE - V - U - C\nUNIT ARRIVED 11/27 2:05 PM PER GPS\nRO#: 1\nNOTES: X');
    expect(window.relayWrites.addComment).not.toHaveBeenCalled();
  });
  it('initialTemplate update-request pre-selects it; without autoDraft nothing is drafted on open', async () => {
    await openWith({ initialTemplate: 'update-request', autoDraft: true });
    expect(window.relayWrites.draftAction.mock.calls[0][0].template).toBe('update-request');
    window.relayWrites.draftAction.mockClear();
    await openWith({ initialTemplate: 'update-request' });
    expect(q('#ra-cm-template').value).toBe('update-request');
    expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
  });
  it('initialText pre-fills the textarea and makes no draftAction call (even with initialTemplate + autoDraft)', async () => {
    const t = 'UPDATE REQUEST - EXAMPLE - 322168\nNEED:\n 1. ETR';
    await openWith({ initialText: '  ' + t + '  ', initialTemplate: 'offsite-update', autoDraft: true });
    expect(q('#ra-cm-text').value).toBe(t);
    expect(q('#ra-cm-count').textContent).toBe(t.length + '/' + ra.ESC_MAX);
    expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    expect(window.relayWrites.draftComment).not.toHaveBeenCalled();
    await action('Submit comment').onClick();
    expect(window.relayWrites.addComment).toHaveBeenCalledWith(WR, t, '322168', { visibility: 'vendor' });
  });
  it('FEAT-1: an Autopilot updateRequestRelay open ({ initialText } only, select left alone) posts vendor-visible', async () => {
    // renderer autopilot.js openFollowUp opens updateRequestRelay with { initialText } and no visibility option;
    // the modal's select defaults to Vendor, so the write-gate internal default is never reached.
    const t = 'STATUS CHECK - AMERIT - 521008\nNEED:\n 1. CURRENT STATUS';
    await openWith({ initialText: t });
    await action('Submit comment').onClick();
    expect(window.relayWrites.addComment).toHaveBeenCalledWith(WR, t, '322168', { visibility: 'vendor' });
  });
  it('invalid opts are ignored and no opts leave the modal unchanged (no draft on open)', async () => {
    for (const o of [undefined, {}, { initialTemplate: 'free-form', autoDraft: true }, { initialText: '   ' }, { initialText: 'x'.repeat(ra.ESC_MAX + 1) }, 'x']) {
      window.relayWrites.draftAction.mockClear();
      await openWith(o);
      expect(q('#ra-cm-template').value).toBe('');
      expect(q('#ra-cm-text').value).toBe('');
      expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    }
  });
});

describe('comment modal', () => {
  async function openCm() {
    fakeModal.st.panel = mkPanel();
    await ra.openCommentModal(UNIT, WR, deps);
  }
  it('offers the 3 templates; Offsite Update draft uses draftAction; submit posts via bridge.addComment only', async () => {
    await openCm();
    expect(fakeModal.st.opts.title).toBe('Add Relay comment \u2014 WR 0a1b2c3d');
    expect(optionTexts(fakeModal.st.opts.body)).toEqual(['Offsite Update', 'Update Request', 'Free-form', 'Internal only', 'Vendor', 'Vendor + Carrier']);
    window.relayWrites.draftAction.mockImplementation(async () => ({ ok: true, draft: 'OFFSITE - RUSH - 322168 - <FILL: component>',
      placeholders: ['component'], freshness: { warnings: [] } }));
    await choose('#ra-cm-template', 'offsite-update');
    await q('#ra-cm-draft').fire('click');
    expect(window.relayWrites.draftAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'comment', template: 'offsite-update',
      workRequestId: WR, userInputs: {} }));
    expect(q('#ra-cm-text').value).toBe('OFFSITE - RUSH - 322168 - <FILL: component>');
    await action('Submit comment').onClick();
    expect(fakeModal.close.mock.invocationCallOrder[0]).toBeLessThan(window.relayWrites.addComment.mock.invocationCallOrder[0]);
    expect(window.relayWrites.addComment).toHaveBeenCalledWith(WR, 'OFFSITE - RUSH - 322168 - <FILL: component>', '322168', { aiDrafted: true, visibility: 'vendor' });
    expect(window.relayWrites.escalate).not.toHaveBeenCalled();
    expect(window.aapApi.updateEscalations).not.toHaveBeenCalled();
  });
  it('Update Request draft passes its template; a typed comment posts without the AI flag', async () => {
    await openCm();
    await choose('#ra-cm-template', 'update-request');
    await q('#ra-cm-draft').fire('click');
    expect(window.relayWrites.draftAction.mock.calls[0][0].template).toBe('update-request');
    await openCm();
    await type('#ra-cm-text', 'parts eta 11/20');
    await action('Submit comment').onClick();
    expect(window.relayWrites.addComment).toHaveBeenCalledWith(WR, 'parts eta 11/20', '322168', { visibility: 'vendor' });
  });
  it('Free-form draft reuses draftComment, caps it (keeping URLs) and shows a local freshness warning', async () => {
    await openCm();
    await choose('#ra-cm-template', 'free-form');
    await q('#ra-cm-draft').fire('click');
    expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    expect(window.relayWrites.draftComment).toHaveBeenCalledWith(WR, expect.objectContaining({ equipmentId: '322168' }));
    expect(q('#ra-cm-text').value).toBe('VENDOR SAYS PARTS ETA FRIDAY, SEE https://x.example/Path');
    expect(q('#ra-stale').textContent).toContain('freshness unknown');
  });
  it('localFreshnessWarnings warns when no Relay conversation is loaded (B5)', () => {
    const now = Date.parse('2026-11-19T12:00:00Z');
    const fresh = new Date(now - 3600000).toISOString();
    expect(ra.localFreshnessWarnings({ asistScrapedAt: fresh, scrapedAt: fresh, fullConversation: '' }, now)).toEqual(['No Relay conversation loaded']);
    expect(ra.localFreshnessWarnings({ asistScrapedAt: fresh, scrapedAt: fresh, fullConversation: 'Conversation\n11/19 - x' }, now)).toEqual([]);
  });
  it('a secondary-card draft sends the clicked WR; free-form freshness uses that WR entry', async () => {
    const SEC = '0a1b2c3d-1111-2222-3333-777777777777';
    const u = Object.assign({}, UNIT, { fullConversation: 'Conversation\n11/19 - primary', scrapedAt: new Date().toISOString(),
      _secondaryWRs: [{ workRequestId: SEC, vendor: 'Volvo', fullConversation: '' }] });
    fakeModal.st.panel = mkPanel();
    await ra.openCommentModal(u, SEC, deps);
    await choose('#ra-cm-template', 'offsite-update');
    await q('#ra-cm-draft').fire('click');
    expect(window.relayWrites.draftAction).toHaveBeenCalledWith(expect.objectContaining({ workRequestId: SEC, unit: expect.objectContaining({ equipmentId: '322168' }) }));
    await choose('#ra-cm-template', 'free-form');
    await type('#ra-cm-text', '');
    await q('#ra-cm-draft').fire('click');
    expect(window.relayWrites.draftComment).toHaveBeenCalledWith(SEC, expect.objectContaining({ equipmentId: '322168' }));
    expect(q('#ra-stale').textContent).toContain('No Relay conversation loaded');
    expect(ra.wrUnitOf(u, SEC)).toMatchObject({ workRequestId: SEC, vendor: 'Volvo' });
    expect(ra.wrUnitOf(u, UNIT.workRequestId)).toBe(u);
  });
  it('Visible to: renders Vendor selected by default; the chosen value reaches bridge.addComment', async () => {
    await openCm();
    const body = fakeModal.st.opts.body;
    expect(body).toContain('<select id="ra-cm-visibility"');
    expect(body).toContain('<option value="vendor" selected>Vendor</option>');
    expect(body).toContain('<option value="internal">Internal only</option>');
    expect(body).toContain('<option value="vendor_carrier">Vendor + Carrier</option>');
    expect((body.match(/ selected>/g) || []).length).toBe(1);
    expect(ra.COMMENT_VISIBILITY_DEFAULT).toBe('vendor');
    for (const v of ['internal', 'vendor_carrier', 'vendor']) {
      window.relayWrites.addComment.mockClear();
      await openCm();
      await type('#ra-cm-text', 'parts eta 11/20');
      await choose('#ra-cm-visibility', v);
      await action('Submit comment').onClick();
      expect(window.relayWrites.addComment).toHaveBeenCalledWith(WR, 'parts eta 11/20', '322168', { visibility: v });
    }
    // An unknown value in the control is sent as Vendor, never Carrier.
    window.relayWrites.addComment.mockClear();
    await openCm();
    await type('#ra-cm-text', 'x');
    q('#ra-cm-visibility').value = 'CARRIER';
    await action('Submit comment').onClick();
    expect(window.relayWrites.addComment.mock.calls[0][3]).toEqual({ visibility: 'vendor' });
    expect(toast.show.mock.calls.at(-1)[1]).toContain('visible to: Vendor');
  });
  it('Visible to: renders Vendor selected by default; the chosen value reaches bridge.addComment', async () => {
    await openCm();
    const body = fakeModal.st.opts.body;
    expect(body).toContain('<select id="ra-cm-visibility"');
    expect(body).toContain('<option value="vendor" selected>Vendor</option>');
    expect(body).toContain('<option value="internal">Internal only</option>');
    expect(body).toContain('<option value="vendor_carrier">Vendor + Carrier</option>');
    expect((body.match(/ selected>/g) || []).length).toBe(1);
    expect(ra.COMMENT_VISIBILITY_DEFAULT).toBe('vendor');
    for (const v of ['internal', 'vendor_carrier', 'vendor']) {
      window.relayWrites.addComment.mockClear();
      await openCm();
      await type('#ra-cm-text', 'parts eta 11/20');
      await choose('#ra-cm-visibility', v);
      await action('Submit comment').onClick();
      expect(window.relayWrites.addComment).toHaveBeenCalledWith(WR, 'parts eta 11/20', '322168', { visibility: v });
    }
    // An unknown value in the control is sent as Vendor, never Carrier.
    window.relayWrites.addComment.mockClear();
    await openCm();
    await type('#ra-cm-text', 'x');
    q('#ra-cm-visibility').value = 'CARRIER';
    await action('Submit comment').onClick();
    expect(window.relayWrites.addComment.mock.calls[0][3]).toEqual({ visibility: 'vendor' });
    expect(toast.show.mock.calls.at(-1)[1]).toContain('visible to: Vendor');
  });
  it('empty text is refused', async () => {
    await openCm();
    await action('Submit comment').onClick();
    expect(window.relayWrites.addComment).not.toHaveBeenCalled();
    expect(fakeModal.close).not.toHaveBeenCalled();
  });
});

describe('auto-draft on select (drafts only, never sends)', () => {
  async function openCm() {
    fakeModal.st.panel = mkPanel();
    await ra.openCommentModal(UNIT, WR, deps);
  }
  // Every write path throws: a selection that reached any of them would fail the test.
  function armWriteTraps() {
    const boom = () => { throw new Error('WRITE ON SELECT'); };
    window.relayWrites.escalate.mockImplementation(boom);
    window.relayWrites.addComment.mockImplementation(boom);
    window.relayWrites.changeLifecycle.mockImplementation(boom);
  }
  function expectNoWrites() {
    expect(window.relayWrites.escalate).not.toHaveBeenCalled();
    expect(window.relayWrites.addComment).not.toHaveBeenCalled();
    expect(window.relayWrites.changeLifecycle).not.toHaveBeenCalled();
    expect(window.aapApi.updateEscalations).not.toHaveBeenCalled();
    expect(window.aap.setLifecycle).not.toHaveBeenCalled();
    expect(fakeModal.close).not.toHaveBeenCalled();
  }

  it('(a) picking an escalation target with an empty reason auto-drafts it, no prompt, no write', async () => {
    armWriteTraps();
    await openEsc();
    await choose('#ra-esc-target', 'FAS');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
    expect(window.relayWrites.draftAction.mock.calls[0][0]).toMatchObject({ kind: 'escalation', target: 'FAS', workRequestId: WR });
    expect(q('#ra-esc-reason').value).toBe('OFFSITE EST SUBMITTED - <FILL: vendor>');
    expect(q('#ra-fills').textContent).toContain('<FILL: vendor>');
    expect(deps.confirm).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('(a) re-picking another target replaces an untouched AI draft without a prompt', async () => {
    await openEsc();
    await choose('#ra-esc-target', 'FAS');
    window.relayWrites.draftAction.mockImplementation(async () => ({ ok: true, draft: 'MCS LEAD PLEASE REVIEW', placeholders: [], freshness: { warnings: [] } }));
    await choose('#ra-esc-target', 'MCS_LEAD');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(2);
    expect(window.relayWrites.draftAction.mock.calls[1][0].target).toBe('MCS_LEAD');
    expect(q('#ra-esc-reason').value).toBe('MCS LEAD PLEASE REVIEW');
    expect(deps.confirm).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('(b) picking Update Request / Offsite Update auto-drafts the comment; Free-form does not', async () => {
    armWriteTraps();
    await openCm();
    await choose('#ra-cm-template', 'update-request');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
    expect(window.relayWrites.draftAction.mock.calls[0][0]).toMatchObject({ kind: 'comment', template: 'update-request', workRequestId: WR, userInputs: {} });
    expect(q('#ra-cm-text').value).toBe('OFFSITE EST SUBMITTED - <FILL: vendor>');
    await choose('#ra-cm-template', 'offsite-update');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(2);
    expect(window.relayWrites.draftAction.mock.calls[1][0].template).toBe('offsite-update');
    await choose('#ra-cm-template', 'free-form');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(2);
    expect(window.relayWrites.draftComment).not.toHaveBeenCalled();
    expect(deps.confirm).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it('(c) typed reason text is never silently replaced: the confirm fires and "no" keeps the text', async () => {
    deps.confirm = vi.fn(() => false);
    await openEsc();
    await choose('#ra-esc-target', 'FAS');
    await type('#ra-esc-reason', 'MY OWN REASON');
    await choose('#ra-esc-target', 'MCS_LEAD');
    expect(deps.confirm).toHaveBeenCalledWith('Replace the reason text with an AI draft?');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
    expect(q('#ra-esc-reason').value).toBe('MY OWN REASON');
    deps.confirm.mockReturnValue(true);
    await choose('#ra-esc-target', 'MCS_HIGH_VALUE_ESTIMATE');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(2);
    expect(q('#ra-esc-reason').value).toBe('OFFSITE EST SUBMITTED - <FILL: vendor>');
    expectNoWrites();
  });

  it('(c) typed comment text is never silently replaced on a template change', async () => {
    deps.confirm = vi.fn(() => false);
    await openCm();
    await type('#ra-cm-text', 'parts eta 11/20');
    await choose('#ra-cm-template', 'update-request');
    expect(deps.confirm).toHaveBeenCalledWith('Replace the comment text with an AI draft?');
    expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    expect(q('#ra-cm-text').value).toBe('parts eta 11/20');
    expectNoWrites();
  });

  it('(d) re-selecting the identical target/template does not re-draft', async () => {
    await openEsc();
    await choose('#ra-esc-target', 'FAS');
    await choose('#ra-esc-target', 'FAS');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
    window.relayWrites.draftAction.mockClear();
    await openCm();
    await choose('#ra-cm-template', 'offsite-update'); // already the selected default
    expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    await choose('#ra-cm-template', 'update-request');
    await choose('#ra-cm-template', 'update-request');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
  });

  it('(e) no auto-draft fires while a draft is in flight', async () => {
    let release;
    window.relayWrites.draftAction.mockImplementation(() => new Promise((res) => { release = () => res({ ok: true, draft: 'FIRST', placeholders: [] }); }));
    await openEsc();
    const first = choose('#ra-esc-target', 'FAS');
    await choose('#ra-esc-target', 'MCS_LEAD');
    await q('#ra-esc-draft').fire('click');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(q('#ra-esc-reason').value).toBe('FIRST');
    window.relayWrites.draftAction.mockClear();
    await openCm();
    const cmFirst = choose('#ra-cm-template', 'update-request');
    await choose('#ra-cm-template', 'offsite-update');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(1);
    release();
    await cmFirst;
    expect(q('#ra-cm-text').value).toBe('FIRST');
    expectNoWrites();
  });

  it('(c) text typed while an auto-draft is in flight is kept unless the confirm says replace', async () => {
    let release;
    window.relayWrites.draftAction.mockImplementation(() => new Promise((res) => { release = () => res({ ok: true, draft: 'AI TEXT', placeholders: [] }); }));
    deps.confirm = vi.fn(() => false);
    await openEsc();
    const esc = choose('#ra-esc-target', 'FAS');
    await type('#ra-esc-reason', 'TYPED DURING DRAFT');
    release();
    await esc;
    expect(deps.confirm).toHaveBeenCalledWith('Replace the reason text with an AI draft?');
    expect(q('#ra-esc-reason').value).toBe('TYPED DURING DRAFT');
    expect(toast.show.mock.calls.at(-1)[1]).toContain('kept your text');
    deps.confirm.mockReturnValue(true);
    window.relayWrites.draftAction.mockClear();
    await openCm();
    const cm = choose('#ra-cm-template', 'update-request');
    await type('#ra-cm-text', 'typed during draft');
    deps.confirm.mockReturnValue(false);
    release();
    await cm;
    expect(deps.confirm).toHaveBeenCalledWith('Replace the comment text with an AI draft?');
    expect(q('#ra-cm-text').value).toBe('typed during draft');
    deps.confirm.mockReturnValue(true);
    const cm2 = choose('#ra-cm-template', 'offsite-update');
    await type('#ra-cm-text', 'more typing');
    release();
    await cm2;
    expect(q('#ra-cm-text').value).toBe('AI TEXT');
    expectNoWrites();
  });

  it('(f) selection never writes; only Submit sends, via the gated bridge, after the modal closes', async () => {
    armWriteTraps();
    await openEsc();
    await choose('#ra-esc-target', 'MCS_HIGH_VALUE_ESTIMATE');
    await choose('#ra-esc-target', 'FAS');
    expectNoWrites();
    window.relayWrites.escalate.mockImplementation(async () => ({ ok: true, outcome: 'sent' }));
    await action('Submit escalation').onClick();
    expect(window.relayWrites.escalate).toHaveBeenCalledTimes(1);
    expect(window.relayWrites.escalate.mock.calls[0][0]).toMatchObject({ add: ['FAS'], comment: 'OFFSITE EST SUBMITTED - <FILL: vendor>', aiDrafted: true });
    expect(fakeModal.close.mock.invocationCallOrder[0]).toBeLessThan(window.relayWrites.escalate.mock.invocationCallOrder[0]);
    expect(window.aapApi.updateEscalations).not.toHaveBeenCalled();

    armWriteTraps();
    fakeModal.close.mockClear();
    window.relayWrites.escalate.mockClear();
    await openCm();
    await choose('#ra-cm-template', 'update-request');
    await choose('#ra-cm-template', 'free-form');
    await choose('#ra-cm-template', 'offsite-update');
    expectNoWrites();
    window.relayWrites.addComment.mockImplementation(async () => ({ ok: true, outcome: 'sent' }));
    await action('Submit comment').onClick();
    expect(window.relayWrites.addComment).toHaveBeenCalledWith(WR, 'OFFSITE EST SUBMITTED - <FILL: vendor>', '322168', { aiDrafted: true, visibility: 'vendor' });
    expect(fakeModal.close.mock.invocationCallOrder[0]).toBeLessThan(window.relayWrites.addComment.mock.invocationCallOrder[0]);
  });

  it('(g) the manual Draft with AI button still re-drafts (with the replace confirm) in both modals', async () => {
    await openEsc();
    await choose('#ra-esc-target', 'FAS');
    await q('#ra-esc-draft').fire('click');
    expect(deps.confirm).toHaveBeenCalledWith('Replace the reason text with an AI draft?');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(2);
    expect(window.relayWrites.draftAction.mock.calls[1][0]).toMatchObject({ kind: 'escalation', target: 'FAS' });
    await openCm();
    await q('#ra-cm-draft').fire('click');
    expect(window.relayWrites.draftAction).toHaveBeenCalledTimes(3);
    expect(window.relayWrites.draftAction.mock.calls[2][0]).toMatchObject({ kind: 'comment', template: 'offsite-update' });
    await choose('#ra-cm-template', 'free-form');
    await type('#ra-cm-text', '');
    await q('#ra-cm-draft').fire('click');
    expect(window.relayWrites.draftComment).toHaveBeenCalledTimes(1);
    expectNoWrites();
  });
});

describe('lifecycle modal', () => {
  async function openLc() {
    fakeModal.st.panel = mkPanel();
    await ra.openLifecycleModal(UNIT, deps);
  }
  it('lists states from lifecycleOptions (no END_OF_LIFE) and shows the current state', async () => {
    await openLc();
    const b = fakeModal.st.opts.body;
    expect(fakeModal.st.opts.title).toBe('Change lifecycle \u2014 322168');
    expect(b).toContain('Current: <b>Unavailable</b>');
    expect(b).not.toMatch(/end.of.life/i);
    expect(b).toContain('<option value="Unavailable" selected>');
    expect(b).toContain('You will confirm, then approve, before AAP changes.');
  });
  it('confirm → false sends nothing; the modal stays open', async () => {
    deps.confirm = vi.fn(() => false);
    await openLc();
    await choose('#ra-lc-state', 'Active');
    await action('Change lifecycle').onClick();
    expect(deps.confirm).toHaveBeenCalledWith('Change 322168 Unavailable \u2192 Active in AAP?');
    expect(window.relayWrites.changeLifecycle).not.toHaveBeenCalled();
    expect(fakeModal.close).not.toHaveBeenCalled();
  });
  it('confirm → true calls changeLifecycle(confirmed:true) after close, never raw setLifecycle, then verifies', async () => {
    await openLc();
    await choose('#ra-lc-state', 'Active');
    expect(q('#ra-lc-reason').value).toBe('HEALTHY');
    await action('Change lifecycle').onClick();
    expect(ra.lifecycleConfirmText('322168', 'Unavailable', 'Active')).toBe('Change 322168 Unavailable \u2192 Active in AAP?');
    expect(deps.confirm).toHaveBeenCalledWith('Change 322168 Unavailable \u2192 Active in AAP?');
    expect(window.relayWrites.changeLifecycle).toHaveBeenCalledWith({ equipmentId: '322168', assetUrl: ASSET, state: 'Active',
      reason: 'HEALTHY', fromState: 'Unavailable', confirmed: true });
    expect(fakeModal.close.mock.invocationCallOrder[0]).toBeLessThan(window.relayWrites.changeLifecycle.mock.invocationCallOrder[0]);
    expect(window.aap.setLifecycle).not.toHaveBeenCalled();
    expect(deps.verifyLifecycle).toHaveBeenCalledWith(UNIT, 'Active', 'HEALTHY');
    expect(toast.show.mock.calls.at(-1)[1]).toContain('confirmed live in AAP');
  });
  it('the unchanged current state is refused', async () => {
    await openLc();
    await choose('#ra-lc-state', 'Unavailable');
    await action('Change lifecycle').onClick();
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(window.relayWrites.changeLifecycle).not.toHaveBeenCalled();
  });
});

describe('card and header buttons', () => {
  it('wrCardActionRowHtml: a row for an open UUID WR, empty for closed or non-UUID', () => {
    const h = ra.wrCardActionRowHtml({ workRequestId: WR, serviceState: 'Work In Progress' });
    expect(h).toContain('class="dp-ra-row"');
    expect(h).toContain('data-ra-escalate="' + WR + '"');
    expect(h).toContain('data-ra-comment="' + WR + '"');
    expect(h).toContain('dp-escalate__btn dp-ra-btn');
    expect(ra.wrCardActionRowHtml({ workRequestId: WR, completed: '2026-11-01' })).toBe('');
    expect(ra.wrCardActionRowHtml({ workRequestId: WR, serviceState: 'Closed' })).toBe('');
    expect(ra.wrCardActionRowHtml({ workRequestId: WR, serviceState: 'Cancelled' })).toBe('');
    expect(ra.wrCardActionRowHtml({ workRequestId: 'svc-m1-u' })).toBe('');
    expect(ra.wrCardActionRowHtml(null)).toBe('');
  });

  it('renderRepairPane / plannedWrCardHtml / secondaryWrCardsHtml carry the row for open UUID WRs', () => {
    vi.useFakeTimers(); // renderRepairPane schedules DOM wiring; never run it here
    try {
      const planned = { workRequestId: '', _serviceUUID: WR2, vendor: 'Amerit', serviceState: 'Open' };
      const u = { equipmentId: '322168', workRequestId: WR, vendor: 'Rush', relaySynced: true, serviceState: 'Work In Progress',
        lifecycleReason: 'PM Failed', _plannedWRData: planned, _secondaryWRs: [] };
      expect(m.renderRepairPane(u)).toContain('data-ra-escalate="' + WR + '"');
      expect(m.plannedWrCardHtml(u)).toContain('data-ra-escalate="' + WR2 + '"');
      const s = { equipmentId: '322168', lifecycleReason: 'Offsite Shop Repair',
        _secondaryWRs: [{ workRequestId: WR2, serviceState: 'Open' }, { workRequestId: 'svc-x', serviceState: 'Open' },
          { workRequestId: '11111111-2222-3333-4444-555555555555', serviceState: 'Closed' }] };
      const sh = m.secondaryWrCardsHtml(s);
      expect(sh).toContain('data-ra-comment="' + WR2 + '"');
      expect(sh.split('data-ra-escalate=').length - 1).toBe(1);
      const closed = Object.assign({}, u, { completed: '2026-11-01', _plannedWRData: null });
      expect(m.renderRepairPane(closed)).not.toContain('data-ra-escalate=');
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('headerLifecycleButtonHtml is a ⟳ icon launcher, present only with an assetUrl', () => {
    const h = ra.headerLifecycleButtonHtml(UNIT);
    expect(h).toContain('id="dp-lc-change"');
    expect(h).toContain('class="dp-launcher"');
    expect(h).toContain('title="Change Lifecycle"');
    expect(h).toMatch(/>\u27F3<\/button>$/);
    expect(h).not.toContain('dp-launcher--lc');
    expect(ra.headerLifecycleButtonHtml({ equipmentId: 'X' })).toBe('');
  });

  it('renderHeader puts the ⟳ Change Lifecycle icon inside the launcher cluster; clicking it opens the lifecycle modal', async () => {
    const u = Object.assign({}, UNIT, { serviceUrl: 'https://relay.amazon.com/x/' + WR });
    const h = m.renderHeader(u);
    const cluster = /<div class="dp-header__launchers">([\s\S]*?)<\/div>/.exec(h);
    expect(cluster).not.toBeNull();
    expect(cluster[1]).toContain('id="dp-lc-change"');
    expect(cluster[1]).toContain('data-aap-url=');
    expect(h.split('id="dp-lc-change"').length - 1).toBe(1);
    expect(h.indexOf('id="dp-lc-change"')).toBeGreaterThan(h.indexOf('class="dp-header__launchers"'));
    expect(h).not.toContain('\u27F3 Change Lifecycle');
    expect(m.renderHeader({ equipmentId: 'X' })).not.toContain('dp-lc-change');
    const lc = el();
    const root = { querySelectorAll: () => [], querySelector: (s) => (s === '#dp-lc-change' ? lc : null) };
    fakeModal.st.panel = mkPanel();
    ra.wireRelayActions(root, u, deps);
    await lc.fire('click');
    expect(window.relayWrites.lifecycleOptions).toHaveBeenCalledTimes(1);
    expect(fakeModal.st.opts.title).toBe('Change lifecycle \u2014 322168');
    expect(fakeModal.st.opts.actions.map((a) => a.label)).toEqual(['Cancel', 'Change lifecycle']);
  });

  it('Repair tab no longer renders the old Escalation card or Add-comment box; WR-card buttons still render', () => {
    vi.useFakeTimers();
    try {
      const u = { equipmentId: '322168', workRequestId: WR, assetUrl: ASSET, vendor: 'Rush', relaySynced: true,
        serviceState: 'Work In Progress', repairTimeline: '11/18 vendor update', _secondaryWRs: [] };
      const h = m.renderRepairPane(u);
      for (const gone of ['dp-escalate-wrap', 'dp-relay-comment-', 'Add comment to Relay', 'Send to Relay',
        '>Escalation</div>', 'dp-escalate-team', 'dp-escalate-send']) expect(h).not.toContain(gone);
      expect(h).toContain('data-ra-escalate="' + WR + '"');
      expect(h).toContain('data-ra-comment="' + WR + '"');
      expect(h).toContain('\u26A0 Escalate');
      expect(h).toContain('\uD83D\uDCAC Add Relay Comment');
      for (const sym of ['escalationAaid', 'relayCommentTarget', 'relayCommentComposeHtml', 'wireRelayComment',
        'buildEscalationPayload', 'validateEscalationDraft']) expect(m[sym]).toBeUndefined();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('wireRelayActions opens the matching modal from each button', async () => {
    const esc = el(); esc.attrs['data-ra-escalate'] = WR;
    const cm = el(); cm.attrs['data-ra-comment'] = WR;
    const lc = el();
    const root = {
      querySelectorAll: (s) => (s === '[data-ra-escalate]' ? [esc] : s === '[data-ra-comment]' ? [cm] : []),
      querySelector: (s) => (s === '#dp-lc-change' ? lc : null),
    };
    fakeModal.st.panel = mkPanel();
    ra.wireRelayActions(root, UNIT, deps);
    await esc.fire('click');
    expect(fakeModal.st.opts.title).toBe('Escalate WR 0a1b2c3d');
    await cm.fire('click');
    expect(fakeModal.st.opts.title).toBe('Add Relay comment \u2014 WR 0a1b2c3d');
    await lc.fire('click');
    expect(fakeModal.st.opts.title).toBe('Change lifecycle \u2014 322168');
  });

  it('pure helpers: stateLabel, draft-unit whitelist, toCapsKeepFills, outcomeMessage', () => {
    expect(ra.stateLabel('UNAVAILABLE')).toBe('Unavailable');
    expect(ra.stateLabel('ORDERED')).toBe('Ordered');
    const du = ra.relayActionDraftUnit({ equipmentId: '1', estimatePendingCost: 4850, assetUrl: 'x', _plannedWRData: {} });
    expect(du).toEqual({ equipmentId: '1', estimatePendingCost: '4850' });
    expect(ra.toCapsKeepFills('est <FILL: est amount> at https://a.b/Xy')).toBe('EST <FILL: est amount> AT https://a.b/Xy');
    expect(ra.outcomeMessage({ outcome: 'sent' }, 'Escalation').level).toBe('success');
    expect(ra.outcomeMessage({ outcome: 'pending-approval' }).level).toBe('info');
    expect(ra.outcomeMessage({ outcome: 'skipped-not-approved' }).text).toBe('Not sent.');
    expect(ra.outcomeMessage({ outcome: 'send-failed', error: 'x' }, 'Escalation').text).toBe('Escalation failed: x');
  });
});

describe('universal Vendor WO in the drafter modals', () => {
  const DEC = 'https://volvopg.asist.decisiv.net/fleet/estimates/21383146';
  const UNIT_DEC = Object.assign({}, UNIT, { offsiteShopEventUrl: DEC });
  // Real parsed panel: the body HTML goes into a mini-dom element before onMount.
  function mountMini() {
    fakeModal.show.mockImplementationOnce((o) => {
      fakeModal.st.opts = o;
      const p = createMiniDocument().createElement('div');
      p.innerHTML = o.body;
      fakeModal.st.panel = p;
      if (o.onMount) o.onMount(p);
    });
  }
  beforeEach(() => {
    window.aap.openUrl = vi.fn(async () => ({ ok: true }));
    window.files = { openExternal: vi.fn() };
  });

  it('escalation and comment bodies carry the linked Vendor WO chip (estimate id), none without one', async () => {
    fakeModal.st.panel = mkPanel();
    await ra.openEscalationModal(UNIT_DEC, WR, deps);
    expect(fakeModal.st.opts.body).toContain('class="ra-vendor-wo"');
    expect(fakeModal.st.opts.body).toContain('data-id-link="' + DEC + '" data-id-link-field="vendor-wo"');
    expect(fakeModal.st.opts.body).toContain('<span class="dp-wo-field__v">21383146</span>');
    fakeModal.st.panel = mkPanel();
    await ra.openCommentModal(UNIT_DEC, WR, deps);
    expect(fakeModal.st.opts.body).toContain('data-id-link="' + DEC + '" data-id-link-field="vendor-wo"');
    expect(ra.commentModalBody()).not.toContain('ra-vendor-wo');
    expect(ra.escalationModalBody({})).not.toContain('ra-vendor-wo');
    expect(ra.commentModalBody({ vendorWo: { id: 'RO-1', url: '' } })).toContain('<span class="dp-wo-field"><span class="dp-wo-field__k">Vendor WO</span><span class="dp-wo-field__v">RO-1</span></span>');
  });

  for (const which of ['escalation', 'comment']) {
    it(which + ' modal: clicking the chip opens the case in-app (aap.openUrl, zoom), never openExternal, never a write', async () => {
      mountMini();
      if (which === 'escalation') await ra.openEscalationModal(UNIT_DEC, WR, deps);
      else await ra.openCommentModal(UNIT_DEC, WR, deps);
      const chip = fakeModal.st.panel.querySelector('[data-id-link-field="vendor-wo"]');
      expect(chip).toBeTruthy();
      chip.click();
      await Promise.resolve();
      expect(window.aap.openUrl).toHaveBeenCalledTimes(1);
      expect(window.aap.openUrl).toHaveBeenCalledWith(DEC, { zoom: true });
      expect(window.files.openExternal).not.toHaveBeenCalled();
      expect(window.relayWrites.escalate).not.toHaveBeenCalled();
      expect(window.relayWrites.addComment).not.toHaveBeenCalled();
      expect(window.relayWrites.draftAction).not.toHaveBeenCalled();
    });
  }
});