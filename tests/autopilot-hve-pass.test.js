// tests/autopilot-hve-pass.test.js — the MCS High Value Estimate escalation through the follow-up pass
// (controller._followUpPass -> hve-escalation.evaluateHve -> case-store): modes (Approve stages a card
// and sends nothing, Shadow records only, Off does nothing, Auto stays locked), the 4 h internal
// clock and its first-seen key, idempotency, closes, dismiss, dealer-WR cover and a failing evaluator.
// Fake ports, fake reason, temp SQLite, no live calls.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
vi.setConfig({ testTimeout: 30000 });
const F = require('./helpers/autopilot-fakes.cjs');
const HVE = require('../src/autopilot/hve-escalation');
const MIN = 60000;
const H = 60 * MIN;
const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const NOW = at(28, 12);   // Sat 11/28/2026 12:00 local
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';
const WR1 = '11111111-1111-4111-8111-111111111111';
const WR2 = '22222222-2222-4222-8222-222222222222';
const ACTION = 'mcsHveEscalation';

// Off-site primary WR with a submitted estimate (mkRow of tests/autopilot-followup-pass.test.js, estimate pending).
function offsiteRow(unit, extra) {
  return Object.assign({
    equipmentId: unit || 'U100', aaid: 'aaid-1', assetType: 'tractor', workRequestId: WR1, created: iso(at(10, 8)), lifecycleState: 'Unavailable',
    lifecycleReason: 'Offsite Shop Repair', dealerName: 'Example Truck Center', vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', savedPrimaryComponent: 'Engine',
    asistSrUrl: EST_URL, vendorWorkOrderId: '55', offsiteStage: 'approval', offsiteStageSince: iso(NOW - 40 * MIN), estimateStatus: 'submitted',
    estimateSubmittedAt: iso(NOW - 30 * MIN), estimateSubmittedAmount: 45000, estimatePendingCost: '', escalations: '', serviceState: 'Open',
    offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] },
  }, extra || {});
}
// In-house (1P) repair with no off-site signal.
function internalRow(unit, extra) {
  return Object.assign({
    equipmentId: unit || 'U100', aaid: 'aaid-2', assetType: 'tractor', workRequestId: WR1, created: iso(at(10, 8)), lifecycleState: 'Unavailable',
    lifecycleReason: 'Repair', vendor: 'TA', vendorCode: 'TA', level1: 'Brakes', estimateStatus: 'submitted', estimateSubmittedAt: iso(NOW - 3 * H - 59 * MIN),
    estimateSubmittedAmount: 8400, estimatePendingCost: '', escalations: '', serviceState: 'Open',
  }, extra || {});
}
const sec = (id, extra) => Object.assign({
  workRequestId: id, vendor: 'TA', vendorCode: 'TA', serviceState: 'Open', serviceCategory: 'UNPLANNED', level1: 'Brakes', level2: '',
  created: iso(at(10, 9)), completed: '', totalCost: '', escalations: '', _wrType: 'unplanned', _serviceUUID: id,
}, extra || {});
let env;
function setup(o) {
  const x = o || {};
  if (!x.keepDb) F.freshDb('hvepass');
  const clock = x.clock || F.clock(NOW);
  const world = x.world || F.mkWorld({ rows: x.rows || [offsiteRow()], lastOkAt: NOW - H });
  // Other off-site actions off: the unit's other cards are not what these tests look at.
  const autopilot = Object.assign({ followUp: { actions: { offsiteUpdate: { mode: 'off' } } } }, x.autopilot || {});
  env = F.mkEnv(Object.assign({ clock, world, autopilot }, x.mkEnv || {}));
  F.schema.ensureSchema();
  return env;
}
const pass = () => env.ctl.followUpPassOnce({ now: env.clock.now() });
const hveRows = (u) => F.cs.listFollowUps({ unitId: u || 'U100', limit: 50 }).filter((r) => r.action === ACTION);
const oneHve = (u) => { const l = hveRows(u); expect(l.length).toBe(1); return l[0]; };
const setFu = (patch) => { const r = env.ap.setConfig({ followUp: patch }); expect(r.ok).toBe(true); };
const modeFu = (mode) => setFu({ actions: { [ACTION]: { mode } } });
const seenKeys = () => F.engine.prepare("SELECT key, value FROM ap_meta WHERE key LIKE 'fu_hve:%'").all();
beforeEach(() => { vi.restoreAllMocks(); });

describe('modes', () => {
  it('Approve (the default): an off-site pending estimate stages one pending card on the first pass, sends nothing, and the second pass is idempotent', () => {
    setup();
    expect(pass()).toMatchObject({ ok: true });
    const row = oneHve();
    expect(row).toMatchObject({
      status: 'pending', action: ACTION, template: 'MCS_HIGH_VALUE_ESTIMATE', gate: 'HVE_DUE_OFFSITE', escalate: true, staged_at: NOW,
      facts: { unit: 'U100', wrId: WR1, source: 'offsite', amount: 45000 }, ref: { refMode: 'escalation', wrId: WR1, aaid: 'aaid-1' },
    });
    expect(env.world.calls).toEqual({ aapLive: 0, decisivStatus: 0, decisivActivity: 0, slack: 0, aperia: 0 });
    expect(env.reason.calls.length).toBe(0);
    expect(env.notifications).toEqual([]);
    env.clock.advance(5 * MIN);
    pass();
    expect(oneHve()).toMatchObject({ followup_id: row.followup_id, status: 'pending', staged_at: NOW, fingerprint: row.fingerprint });
    expect(env.ctl.followUpGateFor('U100')).toMatchObject({ hve: { gate: 'HVE_DUE_OFFSITE' } });
  });
  it('Shadow: the row is recorded as shadow (no pending card); the global follow-up shadow does the same', () => {
    setup();
    modeFu('shadow');
    pass();
    expect(oneHve().status).toBe('shadow');
    setup();
    setFu({ shadow: true });
    pass();
    expect(oneHve().status).toBe('shadow');
  });
  it('Off: nothing is staged and no first-seen key is written', () => {
    setup({ rows: [internalRow('U100', { estimateStatus: 'approved', estimateSubmittedAt: '', _secondaryWRs: [sec(WR2, { totalCost: '5000' })] })] });
    modeFu('off');
    pass();
    expect(hveRows()).toEqual([]);
    expect(seenKeys()).toEqual([]);
    setup();
    modeFu('off');
    pass();
    expect(hveRows()).toEqual([]);
  });
  it('Auto stays locked: setConfig refuses it with LOCKED_V2 and the action keeps staging cards', () => {
    setup();
    expect(env.ap.setConfig({ followUp: { actions: { [ACTION]: { mode: 'auto' } } } })).toMatchObject({ ok: false, code: 'LOCKED_V2' });
    pass();
    expect(oneHve().status).toBe('pending');
  });
  it('the journey key is the episode key', () => {
    setup({ rows: [offsiteRow('U100', { journey: { id: 'JX', members: [] } })] });
    pass();
    expect(oneHve().episode_key).toBe('J:JX');
  });
});

describe('timing', () => {
  it('internal: nothing at 3h59m (gate HVE_WAITING_4H), staged once 4 h have passed, no duplicate across passes', () => {
    setup({ rows: [internalRow()] });
    pass();
    expect(hveRows()).toEqual([]);
    expect(env.ctl.followUpGateFor('U100').hve).toMatchObject({ gate: 'HVE_WAITING_4H', dueAt: NOW + MIN });
    env.clock.advance(2 * MIN);
    pass();
    const row = oneHve();
    expect(row).toMatchObject({ status: 'pending', gate: 'HVE_DUE_INTERNAL_4H', facts: { source: 'internal', anchorFrom: 'estimate', amount: 8400 } });
    for (let i = 0; i < 3; i++) { env.clock.advance(5 * MIN); pass(); }
    expect(oneHve().followup_id).toBe(row.followup_id);
  });
  it('a secondary WR with no submitted time: the first pass stores the first-seen key and stages nothing, +4 h stages once', () => {
    setup({ rows: [internalRow('U100', { estimateStatus: 'approved', estimateSubmittedAt: '', _secondaryWRs: [sec(WR2, { totalCost: '5000' })] })] });
    pass();
    expect(hveRows()).toEqual([]);
    expect(seenKeys()).toEqual([{ key: HVE.hveMetaKey('U100', WR2), value: NOW + '|500000' }]);
    env.clock.advance(3 * H + 55 * MIN);
    pass();
    expect(hveRows()).toEqual([]);
    env.clock.advance(5 * MIN);
    pass();
    const row = oneHve();
    expect(row.facts).toMatchObject({ wrId: WR2, anchorFrom: 'first_seen', anchorAt: NOW });
    env.clock.advance(10 * MIN);
    pass();
    expect(oneHve().followup_id).toBe(row.followup_id);
  });
  it('the key is removed when the WR is no longer pending', () => {
    setup({ rows: [internalRow('U100', { estimateStatus: 'approved', estimateSubmittedAt: '', _secondaryWRs: [sec(WR2, { totalCost: '5000' })] })] });
    pass();
    expect(seenKeys().length).toBe(1);
    env.world.rows[0]._secondaryWRs = [sec(WR2, { totalCost: '' , serviceState: 'Repair in Progress' })];
    env.clock.advance(5 * MIN);
    pass();
    expect(seenKeys()).toEqual([]);
  });
  it('outside business hours an off-site escalation still stages (not hours-gated)', () => {
    setup();
    setFu({ businessHours: { enabled: true, start: 7, end: 18, days: [1, 2, 3, 4, 5] } });   // Saturday
    pass();
    expect(oneHve().status).toBe('pending');
  });
});

describe('closes and re-staging', () => {
  it('the AAP escalation appears on the WR: sent_seen / escalation_on_wr, and a later pass never re-stages it', () => {
    setup();
    pass();
    const row = oneHve();
    env.world.rows[0].escalations = 'MCS_HIGH_VALUE_ESTIMATE';
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(row.followup_id)).toMatchObject({ status: 'sent_seen', close_reason: 'escalation_on_wr' });
    for (let i = 0; i < 3; i++) { env.clock.advance(30 * MIN); pass(); }
    expect(hveRows().map((r) => r.status)).toEqual(['sent_seen']);
    env.world.rows[0].escalations = '';   // the escalation is removed: the same estimate does not stage a second card
    env.clock.advance(30 * MIN);
    pass();
    expect(hveRows().map((r) => r.status)).toEqual(['sent_seen']);
  });
  it('the estimate is approved: closed / NO_PENDING_ESTIMATE', () => {
    setup();
    pass();
    const row = oneHve();
    env.world.rows[0].estimateStatus = 'approved';
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(row.followup_id)).toMatchObject({ status: 'closed', close_reason: 'NO_PENDING_ESTIMATE' });
  });
  it('a new amount closes the old card as changed and stages one new card', () => {
    setup();
    pass();
    const first = oneHve();
    env.world.rows[0].estimateSubmittedAmount = 52000;
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(first.followup_id)).toMatchObject({ status: 'closed', close_reason: 'changed' });
    const open = hveRows().filter((r) => r.status === 'pending');
    expect(open.length).toBe(1);
    expect(open[0].facts.amount).toBe(52000);
  });
  it('a pending card nobody acts on for pendingExpiryHours closes expired', () => {
    setup();
    pass();
    const row = oneHve();
    env.clock.advance(73 * H);
    pass();
    expect(F.cs.followUpById(row.followup_id)).toMatchObject({ status: 'expired', close_reason: 'pending_expiry' });
  });
});

describe('dismiss', () => {
  it('writes no ledger row, holds on the same estimate, and a newer submission stages again', () => {
    setup();
    pass();
    const row = oneHve();
    expect(env.ap.review('unit:U100', 'dismiss-followup:mcsHveEscalation', 'handled by phone')).toMatchObject({ ok: true, followupId: row.followup_id, status: 'dismissed' });
    expect(F.cs.ledgerFor('U100', row.episode_key).filter((l) => l.source === 'autopilot')).toEqual([]);
    env.clock.advance(30 * MIN);
    pass();
    expect(hveRows().map((r) => r.status)).toEqual(['dismissed']);
    env.world.rows[0].estimateSubmittedAt = iso(env.clock.now() - MIN);
    pass();
    expect(hveRows().map((r) => r.status).sort()).toEqual(['dismissed', 'pending']);
  });
});

describe('one escalation per unit', () => {
  it('a pending 1P estimate and a pending dealer WR: only the dealer WR gets a card', () => {
    setup({ rows: [internalRow('U100', { estimateSubmittedAt: iso(NOW - 6 * H), _secondaryWRs: [sec(WR2, { vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', totalCost: '12000' })] })] });
    pass();
    expect(oneHve().facts).toMatchObject({ wrId: WR2, source: 'offsite' });
    env.clock.advance(5 * H);
    pass();
    expect(oneHve().facts.wrId).toBe(WR2);
  });
  it('the 1P card staged earlier closes DEALER_WR_COVERS once the dealer WR carries the escalation', () => {
    setup({ rows: [internalRow('U100', { estimateSubmittedAt: iso(NOW - 6 * H) })] });
    pass();
    const row = oneHve();
    env.world.rows[0]._secondaryWRs = [sec(WR2, { vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', serviceState: 'Repair in Progress', escalations: 'MCS_HVE' })];
    env.clock.advance(5 * MIN);
    pass();
    expect(F.cs.followUpById(row.followup_id)).toMatchObject({ status: 'closed', close_reason: 'DEALER_WR_COVERS' });
    expect(hveRows().filter((r) => r.status === 'pending')).toEqual([]);
  });
});

describe('failure isolation', () => {
  const etr = { source: 'decisiv', side: 'dealer', via: 'note', kind: 'etcMention', etcKind: 'repairCompletion', value: '2026-11-26', at: iso(at(24, 9)) };
  const brokenStore = (state) => new Proxy(F.cs, {
    get(t, p) {
      if (p === 'metaGet') return (k) => { if (state.fail && String(k).startsWith('fu_hve:')) { state.threw++; throw new Error('boom'); } return t.metaGet(k); };
      return t[p];
    },
  });
  it('a failing first-seen read does not skip the unit\'s other follow-up items', () => {
    const mk = () => offsiteRow('U100', { estimateStatus: 'approved', estimateSubmittedAt: '', offsiteStage: 'repair', offsiteStageSince: iso(at(24, 9)), offsiteFacts: { facts: [etr], events: [] } });
    const run = (fail) => {
      F.freshDb('hvepass');
      const state = { fail, threw: 0 };
      setup({ keepDb: true, mkEnv: { caseStore: brokenStore(state) }, rows: [mk()] });
      pass();
      return { actions: F.cs.listFollowUps({ unitId: 'U100', limit: 50 }).map((r) => r.action).sort(), threw: state.threw };
    };
    const ok = run(false);
    expect(ok.actions).toContain('updateRequest');
    const failed = run(true);
    expect(failed.threw).toBeGreaterThan(0);
    expect(failed.actions).toEqual(ok.actions);
  });
  it('a failing evaluation keeps an open HVE card as it is', () => {
    F.freshDb('hvepass');
    const state = { fail: false, threw: 0 };
    setup({ keepDb: true, mkEnv: { caseStore: brokenStore(state) } });
    pass();
    const row = oneHve();
    state.fail = true;
    env.world.rows[0].estimateStatus = 'approved';
    env.clock.advance(5 * MIN);
    pass();
    expect(state.threw).toBeGreaterThan(0);
    expect(F.cs.followUpById(row.followup_id).status).toBe('pending');
  });
});
