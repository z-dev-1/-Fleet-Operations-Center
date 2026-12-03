// tests/autopilot-hve-escalation.test.js — the PURE evaluator of the MCS High Value Estimate
// escalation (src/autopilot/hve-escalation.js): pending rule (no amount threshold), off-site
// immediate, internal AAP after 4 h, already escalated, dealer-WR cover, tow vs WR primary,
// first-seen clock, fingerprint, purity, and parity with the renderer / write-policy twins.
process.env.TZ = 'America/New_York';
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const HVE = require('../src/autopilot/hve-escalation');
const MIN = 60000;
const H = 60 * MIN;
const NOW = new Date(2026, 10, 28, 12, 0).getTime();
const iso = (ms) => new Date(ms).toISOString();
const EP = 'J:JX';
const WR1 = '11111111-1111-4111-8111-111111111111';
const WR2 = '22222222-2222-4222-8222-222222222222';
const WR3 = '33333333-3333-4333-8333-333333333333';
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';

// Primary WR on an off-site unit (shape of tests/autopilot-followup-pass.test.js mkRow) with a submitted estimate.
function offsiteRow(extra) {
  return Object.assign({
    equipmentId: 'U100', aaid: 'aaid-1', assetType: 'tractor', workRequestId: WR1, created: iso(NOW - 3 * 24 * H), lifecycleState: 'Unavailable',
    lifecycleReason: 'Offsite Shop Repair', dealerName: 'Example Truck Center', vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', asistSrUrl: EST_URL,
    estimateStatus: 'submitted', estimateSubmittedAt: iso(NOW - 30 * MIN), estimateSubmittedAmount: 45000, estimatePendingCost: '', escalations: '',
    level1: 'Engine', serviceState: 'Open',
  }, extra || {});
}
// Primary WR on an in-house (1P) repair.
function internalRow(extra) {
  return Object.assign({
    equipmentId: 'U200', aaid: 'aaid-2', assetType: 'tractor', workRequestId: WR1, created: iso(NOW - 2 * 24 * H), lifecycleState: 'Unavailable',
    lifecycleReason: 'Repair', vendor: 'TA', vendorCode: 'TA', estimateStatus: 'submitted', estimateSubmittedAt: iso(NOW - 5 * H),
    estimateSubmittedAmount: 8400, estimatePendingCost: '', escalations: '', level1: 'Brakes', serviceState: 'Open',
  }, extra || {});
}
// Secondary WR card (shape of aap_api_mapper.toSecondaryWR).
const sec = (id, extra) => Object.assign({
  workRequestId: id, vendor: 'TA', vendorCode: 'TA', serviceState: 'Open', serviceCategory: 'UNPLANNED', level1: 'Brakes', level2: '',
  created: iso(NOW - 2 * 24 * H), completed: '', totalCost: '', escalations: '', _wrType: 'unplanned', _serviceUUID: id,
  _relayUrl: 'https://aap-na.corp.amazon.com/v2/service/' + id,
}, extra || {});
const ev = (row, extra) => HVE.evaluateHve(Object.assign({ row, canonicalUnit: null, decisivCase: null, episodeKey: EP, firstSeen: {}, now: NOW }, extra || {}));
const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const k of Object.keys(o)) deepFreeze(o[k]); } return o; };

describe('off-site estimate: due immediately, whatever the amount', () => {
  it('stages on first detection with the facts the card and DM use', () => {
    const r = ev(offsiteRow());
    expect(r.gate).toBe('HVE_DUE_OFFSITE');
    expect(r.item).toMatchObject({
      action: 'mcsHveEscalation', template: 'MCS_HIGH_VALUE_ESTIMATE', asks: [], confirmAsks: [], escalate: true, escalateReason: 'offsite_pending',
      ref: { refMode: 'escalation', wrId: WR1, aaid: 'aaid-1' }, gate: 'HVE_DUE_OFFSITE',
      facts: { unit: 'U100', wrId: WR1, source: 'offsite', amount: 45000, anchorAt: NOW - 30 * MIN, anchorFrom: 'estimate', vendor: 'Example Truck Center', refUrl: EST_URL },
    });
    expect(r.item.why[0]).toMatch(/off-site/);
    expect(r.seenWanted).toEqual([]);
  });
  it('amount is irrelevant: "", "0", unknown and $45,000 give the same outcome', () => {
    const outs = ['', '0', '$45,000', null].map((c) => ev(offsiteRow({ estimatePendingCost: c, estimateSubmittedAmount: c === '$45,000' ? 45000 : null })));
    for (const o of outs) expect(o).toMatchObject({ gate: 'HVE_DUE_OFFSITE', item: { action: 'mcsHveEscalation' } });
    expect(outs[0].item.facts.amount).toBeNull();
    expect(outs[2].item.facts.amount).toBe(45000);
  });
  it('a status-only pending estimate (AAP "Estimate Pending Approval", no cost) is pending', () => {
    const r = ev(offsiteRow({ estimateStatus: '', estimateSubmittedAt: '', estimateSubmittedAmount: null, serviceState: 'Estimate Pending Approval' }));
    expect(r.gate).toBe('HVE_DUE_OFFSITE');
    expect(r.item.facts.anchorFrom).toBe('first_seen');
    expect(r.seenWanted).toEqual([{ wrId: WR1, sig: 'na', ms: NOW }]);
  });
  it('an approved estimate is not pending', () => {
    expect(ev(offsiteRow({ estimateStatus: 'approved' })).gate).toBe('NO_PENDING_ESTIMATE');
  });
  it('a dealer-kind secondary WR with a pending cost is off-site', () => {
    const row = internalRow({ estimateStatus: '', estimateSubmittedAt: '', _secondaryWRs: [sec(WR2, { vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', totalCost: '9000' })] });
    const r = ev(row);
    expect(r.gate).toBe('HVE_DUE_OFFSITE');
    expect(r.item.facts).toMatchObject({ wrId: WR2, source: 'offsite' });
  });
});

describe('internal AAP estimate: due 4 h after submission', () => {
  const at = (ago) => internalRow({ estimateSubmittedAt: iso(NOW - ago) });
  it('3h59m59s: waiting, dueAt is anchor + 4h', () => {
    const r = ev(at(4 * H - 1000));
    expect(r).toMatchObject({ item: null, gate: 'HVE_WAITING_4H', dueAt: NOW - (4 * H - 1000) + 4 * H });
  });
  it('exactly 4h is due (inclusive) and 4h01m is due', () => {
    for (const ago of [4 * H, 4 * H + MIN]) {
      const r = ev(at(ago));
      expect(r.gate).toBe('HVE_DUE_INTERNAL_4H');
      expect(r.item).toMatchObject({ escalateReason: 'internal_pending_4h', facts: { source: 'internal', anchorFrom: 'estimate', amount: 8400, anchorAt: NOW - ago } });
      expect(r.item.facts.dueAt).toBe(NOW - ago + 4 * H);
    }
  });
  it('the delay is injectable', () => {
    expect(ev(at(2 * H), { delayMs: H }).gate).toBe('HVE_DUE_INTERNAL_4H');
    expect(ev(at(2 * H)).gate).toBe('HVE_WAITING_4H');
  });
  it('a secondary WR with no submitted time uses the first-seen clock', () => {
    const row = internalRow({ estimateStatus: '', estimateSubmittedAt: '', _secondaryWRs: [sec(WR2, { totalCost: '8400' })] });
    const first = ev(row);
    expect(first).toMatchObject({ item: null, gate: 'HVE_WAITING_4H', dueAt: NOW + 4 * H });
    expect(first.seenWanted).toEqual([{ wrId: WR2, sig: '840000', ms: NOW }]);
    const key = HVE.formatFirstSeen(NOW - 3 * H, 840000);
    expect(ev(row, { firstSeen: { [WR2]: key } }).gate).toBe('HVE_WAITING_4H');
    const due = ev(row, { firstSeen: { [WR2]: HVE.formatFirstSeen(NOW - 4 * H, 840000) } });
    expect(due.gate).toBe('HVE_DUE_INTERNAL_4H');
    expect(due.item.facts).toMatchObject({ wrId: WR2, anchorFrom: 'first_seen', anchorAt: NOW - 4 * H });
    expect(due.seenWanted).toEqual([]);
  });
  it('a changed amount restarts the first-seen clock', () => {
    const row = internalRow({ estimateStatus: '', estimateSubmittedAt: '', _secondaryWRs: [sec(WR2, { totalCost: '9000' })] });
    const r = ev(row, { firstSeen: { [WR2]: HVE.formatFirstSeen(NOW - 9 * H, 840000) } });
    expect(r.gate).toBe('HVE_WAITING_4H');
    expect(r.seenWanted).toEqual([{ wrId: WR2, sig: '900000', ms: NOW }]);
  });
  it('a future anchor (clock skew) counts as now', () => {
    const r = ev(internalRow({ estimateSubmittedAt: iso(NOW + 2 * H) }));
    expect(r).toMatchObject({ item: null, gate: 'HVE_WAITING_4H', dueAt: NOW + 4 * H });
  });
  it('off-site beats internal when both are due', () => {
    const row = internalRow({ _secondaryWRs: [sec(WR2, { vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', totalCost: '5000' })] });
    const r = ev(row, { firstSeen: { [WR2]: HVE.formatFirstSeen(NOW - H, 500000) } });
    expect(r.item.facts).toMatchObject({ wrId: WR2, source: 'offsite' });
  });
});

describe('already escalated', () => {
  it.each(['MCS_HIGH_VALUE_ESTIMATE', 'mcs high value estimate', 'MCS High Value Estimate', 'TOM_PENDING_ACTION; MCS_HVE', 'HIGH_VALUE_ESTIMATE', 'MCS_LEAD, mcs-hve'])
    ('"%s" on the primary WR is already escalated', (esc) => {
      const r = ev(offsiteRow({ escalations: esc }));
      expect(r).toMatchObject({ item: null, gate: 'ALREADY_ESCALATED' });
    });
  it('a non-matching escalation does not count', () => {
    expect(ev(offsiteRow({ escalations: 'MCS_LEAD' })).gate).toBe('HVE_DUE_OFFSITE');
  });
  it('a secondary WR carries its own escalations', () => {
    const row = internalRow({ estimateStatus: '', estimateSubmittedAt: '', _secondaryWRs: [sec(WR2, { totalCost: '100', escalations: 'MCS_HIGH_VALUE_ESTIMATE' })] });
    expect(ev(row, { firstSeen: { [WR2]: HVE.formatFirstSeen(NOW - 9 * H, 10000) } }).gate).toBe('ALREADY_ESCALATED');
  });
  it('an array of escalations works too', () => {
    expect(HVE.isHveEscalated(['A', 'MCS_HVE'])).toBe(true);
    expect(HVE.isHveEscalated(null)).toBe(false);
  });
});

describe('dealer WR on the unit: one escalation at a time', () => {
  it('a pending 1P estimate is covered by a pending dealer WR: only the dealer WR escalates', () => {
    const row = internalRow({ estimateSubmittedAt: iso(NOW - 6 * H), _secondaryWRs: [sec(WR2, { vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', totalCost: '12000' })] });
    const r = ev(row, { firstSeen: { [WR2]: HVE.formatFirstSeen(NOW - H, 1200000) } });
    expect(r.gate).toBe('HVE_DUE_OFFSITE');
    expect(r.item.facts.wrId).toBe(WR2);
  });
  it('the 1P estimate is not escalated once the dealer WR carries the escalation', () => {
    const row = internalRow({ estimateSubmittedAt: iso(NOW - 6 * H), _secondaryWRs: [sec(WR2, { vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', totalCost: '12000', escalations: 'MCS_HIGH_VALUE_ESTIMATE' })] });
    expect(ev(row)).toMatchObject({ item: null, gate: 'DEALER_WR_COVERS' });
  });
  it('an open dealer WR that already carries the escalation but is no longer pending still covers the 1P estimate', () => {
    const row = internalRow({ estimateSubmittedAt: iso(NOW - 6 * H), _secondaryWRs: [sec(WR2, { vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', serviceState: 'Repair in Progress', escalations: 'MCS_HVE' })] });
    expect(ev(row).gate).toBe('DEALER_WR_COVERS');
  });
  it('an open dealer WR that is not pending does not suppress the 1P estimate', () => {
    const row = internalRow({ estimateSubmittedAt: iso(NOW - 6 * H), _secondaryWRs: [sec(WR2, { vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', serviceState: 'Repair in Progress' })] });
    const r = ev(row);
    expect(r.gate).toBe('HVE_DUE_INTERNAL_4H');
    expect(r.item.facts.wrId).toBe(WR1);
  });
  it('a closed or cancelled dealer WR neither covers nor is pending', () => {
    const row = internalRow({
      estimateSubmittedAt: iso(NOW - 6 * H),
      _secondaryWRs: [sec(WR2, { vendorCode: 'VOLVO', totalCost: '9000', completed: iso(NOW - H) }), sec(WR3, { vendorCode: 'VOLVO', totalCost: '9000', serviceState: 'Cancelled' })],
    });
    expect(ev(row)).toMatchObject({ gate: 'HVE_DUE_INTERNAL_4H', item: { facts: { wrId: WR1 } } });
  });
});

describe('tow secondary vs WR primary', () => {
  const tow = (extra) => sec(WR2, Object.assign({ vendor: 'FLEETNET', vendorCode: 'FLEETNET', level1: 'Tow', totalCost: '650' }, extra || {}));
  it('a tow WR with a pending cost is internal and waits 4 h from first seen', () => {
    const row = internalRow({ estimateStatus: 'approved', estimateSubmittedAt: '', _secondaryWRs: [tow()] });
    expect(ev(row).gate).toBe('HVE_WAITING_4H');
    const r = ev(row, { firstSeen: { [WR2]: HVE.formatFirstSeen(NOW - 5 * H, 65000) } });
    expect(r.item.facts).toMatchObject({ wrId: WR2, source: 'internal' });
  });
  it('when both the WR primary and the tow are due, the earlier anchor wins (deterministic)', () => {
    const row = internalRow({ estimateSubmittedAt: iso(NOW - 9 * H), _secondaryWRs: [tow()] });
    const fs = { [WR2]: HVE.formatFirstSeen(NOW - 5 * H, 65000) };
    expect(ev(row, { firstSeen: fs }).item.facts.wrId).toBe(WR1);
    expect(ev(row, { firstSeen: fs }).item.why.join(' ')).toContain(WR2);
  });
  it('sourceOf classifies by WR', () => {
    expect(HVE.sourceOf(internalRow(), tow(), false, null)).toBe('internal');
    expect(HVE.sourceOf(offsiteRow(), offsiteRow(), true, null)).toBe('offsite');
    expect(HVE.sourceOf(internalRow(), internalRow(), true, null)).toBe('internal');
    // the off-site URL belongs to another WR: the primary is not the off-site WR
    expect(HVE.sourceOf(offsiteRow({ vendorCode: 'TA', vendor: 'TA', _offsiteWrId: WR2 }), offsiteRow(), true, null)).toBe('internal');
    expect(HVE.sourceOf(offsiteRow({ vendorCode: 'TA', _offsiteWrId: WR2 }), sec(WR2), false, null)).toBe('offsite');
  });
});

describe('closed or cancelled WRs are ignored', () => {
  it('a completed or cancelled primary is not pending', () => {
    expect(ev(offsiteRow({ completed: iso(NOW - H) })).gate).toBe('NO_PENDING_ESTIMATE');
    expect(ev(offsiteRow({ serviceState: 'Cancelled' })).gate).toBe('NO_PENDING_ESTIMATE');
  });
  it('a duplicate WR id is walked once', () => {
    const row = offsiteRow({ _secondaryWRs: [sec(WR1, { totalCost: '5' })] });
    expect(ev(row).pendingWrIds).toEqual([WR1]);
  });
});

describe('fingerprint', () => {
  it('is stable across passes and equal across a source flip', () => {
    const a = ev(offsiteRow()).item.fingerprint;
    expect(ev(offsiteRow()).item.fingerprint).toBe(a);
    expect(ev(offsiteRow({ lifecycleReason: 'Repair', asistSrUrl: '', vendor: 'TA', vendorCode: 'TA' })).item).toBeNull();   // internal and waiting: no card
    const internalFlip = ev(offsiteRow({ lifecycleReason: 'Repair', asistSrUrl: '', vendor: 'TA', vendorCode: 'TA', estimateSubmittedAt: offsiteRow().estimateSubmittedAt }), { delayMs: 0 });
    expect(internalFlip.item.facts.source).toBe('internal');
    expect(internalFlip.item.fingerprint).toBe(a);
  });
  it('changes with the amount, the submitted time, the WR and the episode', () => {
    const a = ev(offsiteRow()).item.fingerprint;
    expect(ev(offsiteRow({ estimateSubmittedAmount: 46000 })).item.fingerprint).not.toBe(a);
    expect(ev(offsiteRow({ estimateSubmittedAt: iso(NOW - 10 * MIN) })).item.fingerprint).not.toBe(a);
    expect(ev(offsiteRow({ workRequestId: WR3 })).item.fingerprint).not.toBe(a);
    expect(ev(offsiteRow(), { episodeKey: 'J:OTHER' }).item.fingerprint).not.toBe(a);
  });
  it('is stable on the first-seen path from pass 1 (now) to pass 2 (stored)', () => {
    const row = offsiteRow({ estimateStatus: '', estimateSubmittedAt: '', estimateSubmittedAmount: null, serviceState: 'Estimate Pending Approval' });
    const p1 = ev(row);
    const stored = { [WR1]: HVE.formatFirstSeen(p1.seenWanted[0].ms, null) };
    const p2 = ev(row, { now: NOW + 5 * MIN, firstSeen: stored });
    expect(p2.item.fingerprint).toBe(p1.item.fingerprint);
    expect(p2.seenWanted).toEqual([]);
  });
});

describe('null, empty and garbage input', () => {
  it.each([undefined, null, {}, { row: null, now: NOW }, { row: {}, now: NOW }, { row: 'x', now: NOW }, { row: [], now: NOW }, { row: offsiteRow() }, { row: offsiteRow(), now: 'x' }])
    ('%j does not throw and stages nothing', (input) => {
      const r = HVE.evaluateHve(input);
      expect(r.item).toBeNull();
      expect(r.gate).toBe('NO_PENDING_ESTIMATE');
      expect(r.seenWanted).toEqual([]);
    });
  it('junk secondary entries and a primary without a WR id are tolerated', () => {
    expect(ev(offsiteRow({ _secondaryWRs: [null, 5, 'x', [], {}], _plannedWRData: 'nope' })).gate).toBe('HVE_DUE_OFFSITE');
    expect(ev(offsiteRow({ workRequestId: '' })).gate).toBe('NO_PENDING_ESTIMATE');
    expect(ev(offsiteRow({ _secondaryWRs: 'x' })).gate).toBe('HVE_DUE_OFFSITE');
  });
  it('candidateWrIds lists only the open WRs', () => {
    const row = offsiteRow({ _secondaryWRs: [sec(WR2), sec(WR3, { completed: iso(NOW) })] });
    expect(HVE.candidateWrIds(row)).toEqual([WR1, WR2]);
    expect(HVE.candidateWrIds(null)).toEqual([]);
  });
  it('first-seen helpers round-trip and reject garbage', () => {
    expect(HVE.parseFirstSeen(HVE.formatFirstSeen(1234, 5600))).toEqual({ ms: 1234, sig: '5600' });
    expect(HVE.parseFirstSeen(HVE.formatFirstSeen(1234, null))).toEqual({ ms: 1234, sig: 'na' });
    for (const bad of [null, '', 'abc', '12|x', '|na']) expect(HVE.parseFirstSeen(bad)).toBeNull();
    const k = HVE.hveMetaKey('U'.repeat(40), WR1);
    expect(k).toMatch(/^fu_hve:[0-9a-f]{24}$/);
    expect(k.length).toBeLessThanOrEqual(80);
    expect(HVE.hveMetaKey('U1', WR1)).not.toBe(HVE.hveMetaKey('U1', WR2));
  });
});

describe('purity', () => {
  it('does not mutate deep-frozen input and never reads the clock', () => {
    const spy = vi.spyOn(Date, 'now');
    const row = deepFreeze(offsiteRow({ _secondaryWRs: [sec(WR2, { totalCost: '10' })] }));
    const input = deepFreeze({ row, canonicalUnit: deepFreeze({ location: 'offsite' }), decisivCase: null, episodeKey: EP, firstSeen: {}, now: NOW });
    expect(() => HVE.evaluateHve(input)).not.toThrow();
    expect(HVE.evaluateHve(input).item.facts.wrId).toBe(WR1);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('the module requires only autopilot siblings and crypto', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'autopilot', 'hve-escalation.js'), 'utf8');
    const reqs = [...src.matchAll(/require\(\s*(['"])([^'"]+)\1\s*\)/g)].map((m) => m[2]);
    expect(reqs.sort()).toEqual(['./offsite-followup', './offsite-truth', './wr-kind', 'crypto']);
    expect(src).not.toMatch(/Date\.now|setTimeout|new Date\(\)/);
  });
});

describe('parity with the renderer and write-policy twins', () => {
  const entries = [
    [{ estimateStatus: 'submitted' }, { primary: true }], [{ estimateStatus: 'submitted' }, { primary: false }], [{ estimateStatus: 'approved' }, { primary: true }],
    [{ serviceState: 'Estimate Pending Approval' }, { primary: true }], [{ serviceState: 'ESTIMATE_PENDING_APPROVAL' }, { primary: false }],
    [{ estimatePendingCost: '0' }, { primary: true }], [{ estimatePendingCost: '$1,250.50' }, { primary: true }], [{ estimatePendingCost: 12 }, { primary: false }],
    [{ totalCost: '8400' }, { primary: false }], [{ totalCost: '0' }, { primary: false }], [{ totalCost: '8400' }, { primary: true }],
    [{ estimatePendingCost: '5' }, { primary: false }], [{}, { primary: true }], [null, {}], [undefined, undefined], [{ totalCost: 'abc' }, { primary: false }],
  ];
  it('pendingSignal matches pending-estimates-logic.js on a fixture table', async () => {
    const R = await import('../renderer/src/js/views/pending-estimates-logic.js');
    for (const [e, o] of entries) expect(HVE.pendingSignal(e, o)).toEqual(R.pendingSignal(e, o));
  });
  it('the already-escalated aliases equal the RG_TARGETS entry and the write-policy key', async () => {
    const RA = await import('../renderer/src/js/views/relay-actions.js');
    const t = RA.RG_TARGETS.find((x) => x.key === 'MCS_HIGH_VALUE_ESTIMATE');
    const norm = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    expect([t.key].concat(t.aliases, [t.label]).map(norm).filter((v, i, a) => a.indexOf(v) === i).sort()).toEqual(HVE.HVE_ALIASES.slice().sort());
    const policy = require('../src/writes/relay-action-policy');
    expect(policy.ESCALATION_TARGETS.some((x) => x.key === HVE.TEMPLATE)).toBe(true);
  });
});
