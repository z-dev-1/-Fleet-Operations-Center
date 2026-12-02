// tests/unit-detail-split-followup.test.js — Split View uses the Autopilot's Vendor follow-up
// templates and gates (design §B16): unit-detail.js splitFollowUpText (called from
// _injectAISplitDraft right after the live-refresh gate). window.autopilot / relayWrites / ai are
// fakes; any null result means the old Split View drafts run. Synthetic ids only.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
vi.mock('../renderer/src/js/bridge.js', () => ({ notes: {}, ai: {}, aap: {}, relay: {}, vendor: {}, files: {} }));
vi.mock('../renderer/src/js/bus.js', () => ({ default: { on() {}, emit() {}, off() {} } }));
vi.mock('../renderer/src/js/state.js', () => ({ default: { get() {}, set() {}, on() {} } }));
vi.mock('../renderer/src/js/components/toast.js', () => ({ default: { show() {} } }));
vi.mock('../renderer/src/js/components/modal.js', () => ({ default: { show() {}, close() {}, isOpen: () => false } }));
vi.mock('../renderer/src/js/views/vendor-review-modal.js', () => ({ open() {} }));
vi.mock('../renderer/src/js/views/dealer-wo-modal.js', () => ({ open() {} }));
vi.mock('../renderer/src/js/views/wr-modal.js', () => ({ open() {}, readFileAsAttachment: async () => null }));
const m = await import('../renderer/src/js/views/unit-detail.js');

const WR = '0a1b2c3d-1111-2222-3333-444455556666';
const UNIT = { equipmentId: 'B6202', workRequestId: WR, vendor: 'Example Truck Center' };
const DRAFT = 'OFFSITE - EXAMPLE TRUCK CENTER - B6202 - ENGINE\nSTATUS: REPAIR';
const ITEM = (o) => Object.assign({ followup_id: 'fu_0123456789abcdef', unit_id: 'B6202', status: 'pending', action: 'updateRequest', template: 'STATUS_CHECK',
  asks: [{ key: 'ON_TRACK', text: 'CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR' }], confirmAsks: [], repeat: null, commitment: null, escalate: false,
  facts: { unit: 'B6202', dealerName: 'Example Truck Center', etr: '2026-12-10', stageLabel: 'Repair', caseNo: '1000002', ro: '55', downtimeDays: 6 } }, o);

let ap, ask, draftAction;
function setup({ enabled = true, item, unitsImpl } = {}) {
  ap = {
    status: vi.fn(async () => ({ ok: true, enabled: true, config: { followUp: { enabled } } })),
    units: vi.fn(unitsImpl || (async () => ({ ok: true, total: item ? 1 : 0, items: item ? [item] : [] }))),
  };
  ask = vi.fn(async () => ({ ok: true, text: JSON.stringify({ lastStatus: 'In repair', drop: [], note: '' }) }));
  draftAction = vi.fn(async () => ({ ok: true, draft: DRAFT }));
  globalThis.window = { autopilot: ap, relayWrites: { draftAction }, ai: { ask } };
}
const unitItem = (o) => Object.assign({ unit_id: 'B6202', followUps: [], followUpGate: { gate: 'COMMITMENT_PENDING', relayGate: null, watch: null } }, o);

beforeEach(() => { delete globalThis.window; });

describe('Offsite pane', () => {
  it('a pending dealer item -> its rendered template with the one-call slot AI', async () => {
    setup({ item: unitItem({ followUps: [ITEM()], followUpGate: { gate: null, relayGate: null } }) });
    const t = await m.splitFollowUpText(UNIT, 'offsite');
    expect(ap.units).toHaveBeenCalledWith({ q: 'B6202', limit: 1 });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toContain('- ON_TRACK: CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR');
    expect(t.split('\n')).toEqual([
      'STATUS CHECK - EXAMPLE TRUCK CENTER - B6202',
      'LAST STATUS: IN REPAIR, ETR 12/10',
      'NEED:', ' 1. CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR',
      'DOWNTIME: 6 DAYS',
      'REF: CASE 1000002 \u00B7 RO 55',
    ]);
    expect(draftAction).not.toHaveBeenCalled();
  });

  it('AI failure -> the deterministic template', async () => {
    setup({ item: unitItem({ followUps: [ITEM()] }) });
    ask.mockImplementation(async () => { throw new Error('down'); });
    const t = await m.splitFollowUpText(UNIT, 'offsite');
    expect(t.split('\n')[1]).toBe('LAST STATUS: REPAIR, ETR 12/10');
  });

  it('gate COMMITMENT_PENDING -> the AUTOPILOT … NO DEALER REQUEST NEEDED NOW line, no AI call', async () => {
    setup({ item: unitItem() });
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe('AUTOPILOT: THE DEALER SAID THEY WOULD UPDATE BY A SET TIME - NO DEALER REQUEST NEEDED NOW');
    expect(ask).not.toHaveBeenCalled();
  });

  it('a pending dealer question, or gate WE_OWE_REPLY / WE_OWE_DECISION -> the DEALER QUESTION PENDING line', async () => {
    setup({ item: unitItem({ followUps: [ITEM({ action: 'dealerQuestion', template: 'JUSTME_QUESTION' })] }) });
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe('DEALER QUESTION PENDING - ANSWER IT YOURSELF (SEE JUST ME)');
    for (const g of ['WE_OWE_REPLY', 'WE_OWE_DECISION']) {
      setup({ item: unitItem({ followUpGate: { gate: g } }) });
      expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe(m.SPLIT_DEALER_QUESTION_TEXT);
    }
  });

  it('FEAT-2: a pending decisionNeeded, or gateDetail decision_needed -> the DECISION NEEDED (INTERNAL) line, not the dealer question line', async () => {
    setup({ item: unitItem({ followUps: [ITEM({ action: 'decisionNeeded', template: 'JUSTME_QUESTION' })], followUpGate: { gate: 'WE_OWE_DECISION' } }) });
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe('DECISION NEEDED (INTERNAL) - NO DM SENT, SEE AUTOPILOT NEEDS YOU');
    setup({ item: unitItem({ followUpGate: { gate: 'WE_OWE_REPLY', gateDetail: 'decision_needed' } }) });
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe(m.SPLIT_DECISION_NEEDED_TEXT);
  });

  it('falls through (null or throw) when: units fails, no exact unit match, no gate, follow-up off, no WR, no autopilot bridge', async () => {
    setup({ unitsImpl: async () => { throw new Error('ipc'); } });
    await expect(m.splitFollowUpText(UNIT, 'offsite')).rejects.toThrow('ipc');
    setup({ unitsImpl: async () => ({ ok: false, code: 'DISABLED' }) });
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe(null);
    setup({ item: unitItem({ unit_id: 'B62020' }) });   // a prefix match is not the unit
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe(null);
    expect(await m.splitFollowUpText(UNIT, 'relay')).toBe(null);
    setup({ item: unitItem({ followUpGate: null }) });
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe(null);
    setup({ enabled: false, item: unitItem() });
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe(null);
    expect(ap.units).not.toHaveBeenCalled();
    setup({ item: unitItem() });
    expect(await m.splitFollowUpText({ equipmentId: 'B6202' }, 'offsite')).toBe(null);
    globalThis.window = {};
    expect(await m.splitFollowUpText(UNIT, 'offsite')).toBe(null);
  });

  it('status() is read on every open (two opens -> two calls)', async () => {
    setup({ item: unitItem() });
    await m.splitFollowUpText(UNIT, 'offsite');
    await m.splitFollowUpText(UNIT, 'relay');
    expect(ap.status).toHaveBeenCalledTimes(2);
  });
});

describe('Relay pane', () => {
  it('relayGate RELAY_CURRENT / NO_NEW_OFFSITE_FACTS -> the AUTOPILOT duplicate-risk line above the Offsite Update draft', async () => {
    for (const rg of ['RELAY_CURRENT', 'NO_NEW_OFFSITE_FACTS']) {
      setup({ item: unitItem({ followUpGate: { gate: 'DEALER_FRESH', relayGate: rg } }) });
      expect(await m.splitFollowUpText(UNIT, 'relay')).toBe('AUTOPILOT: RELAY ALREADY HAS THE LATEST OFF-SITE FACTS\n' + DRAFT);
    }
    expect(draftAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'comment', template: 'offsite-update', workRequestId: WR, userInputs: {} }));
    expect(draftAction.mock.calls[0][0].unit.equipmentId).toBe('B6202');
  });

  it('a pending offsiteUpdate item, or no gate -> the draft only; a failed draft falls through', async () => {
    setup({ item: unitItem({ followUps: [ITEM({ action: 'offsiteUpdate', template: 'OFFSITE_UPDATE' })], followUpGate: { gate: null, relayGate: 'RELAY_CURRENT' } }) });
    expect(await m.splitFollowUpText(UNIT, 'relay')).toBe(DRAFT);
    setup({ item: unitItem({ followUpGate: null }) });
    expect(await m.splitFollowUpText(UNIT, 'relay')).toBe(DRAFT);
    setup({ item: unitItem() });
    draftAction.mockImplementation(async () => ({ ok: false, code: 'busy' }));
    expect(await m.splitFollowUpText(UNIT, 'relay')).toBe(null);
  });
});

describe('wiring (static)', () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  it('_injectAISplitDraft calls splitFollowUpText after the refresh gate and before the reconcile draft, inside a try', () => {
    const src = fs.readFileSync(path.join(ROOT, 'renderer', 'src', 'js', 'views', 'unit-detail.js'), 'utf8');
    const fn = src.slice(src.indexOf('async function _injectAISplitDraft'));
    const gate = fn.indexOf('window.__splitRefresh');
    const call = fn.indexOf('await splitFollowUpText(unit, side)');
    const rec = fn.indexOf('window.relayReconcile.draftForSplit');
    expect(gate).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(gate);
    expect(rec).toBeGreaterThan(call);
    expect(fn.slice(call - 200, call)).toContain('try {');
  });
});
