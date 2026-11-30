// tests/canonical-runner.test.js
//
// Canonical pass in API mode (src/orcha/canonical_runner.js) + the Decisiv
// case-stage override in canonical_state (2026-10-28).
//  - the API stage decides READY (Ready -> ready_for_pickup; other stages veto
//    a ready that only came from note wording)
//  - deep-scan's stage/notes get saved onto the stored fleet rows
//  - first run after a gap is a QUIET BASELINE (no carrier notices)
//  - a normal run with a fresh ready transition queues the notice
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const canonical = require('../src/orcha/canonical_state');
const runner = require('../src/orcha/canonical_runner');

const SINCE = '2026-10-29T09:00:00-04:00';

describe('canonical: Decisiv API stage decides Ready', () => {
  it('API stage Ready -> ready_for_pickup, even with no "ready" wording', () => {
    expect(canonical._stageOverride({ offsiteStage: 'ready', offsiteStageSince: SINCE }, 'in_repair')).toBe('ready_for_pickup');
    const rec = canonical.computeCanonical({ equipmentId: 'U1', lifecycleState: 'Unavailable', issueSummary: 'turbo replacement', offsiteStage: 'ready', offsiteStageSince: SINCE });
    expect(rec.status).toBe('ready_for_pickup');
  });
  it('a stale "ready" in the notes is vetoed while the dealer case is still in repair', () => {
    const rec = canonical.computeCanonical({ equipmentId: 'U2', lifecycleState: 'Unavailable', issueSummary: 'unit will be ready for pickup Friday',
      offsiteStage: 'repair', offsiteStageDetail: 'Road Test', offsiteStageSince: SINCE });
    expect(rec.status).toBe('in_repair');
    expect(canonical._stageOverride({ offsiteStage: 'repair', offsiteStageDetail: 'Hold (parts)', offsiteStageSince: SINCE }, 'ready_for_pickup')).toBe('awaiting_parts');
    expect(canonical._stageOverride({ offsiteStage: 'approval', offsiteStageDetail: 'Hold (auth)', offsiteStageSince: SINCE }, 'ready_for_pickup')).toBe('awaiting_estimate_approval');
  });
  it('non-ready stages do NOT change other statuses', () => {
    expect(canonical._stageOverride({ offsiteStage: 'repair', offsiteStageSince: SINCE }, 'awaiting_parts')).toBe('awaiting_parts');
  });
  it('a screen-read stage (no offsiteStageSince) changes nothing', () => {
    expect(canonical._stageOverride({ offsiteStage: 'ready' }, 'in_repair')).toBe('in_repair');
    expect(canonical._stageOverride({ offsiteStage: 'repair' }, 'ready_for_pickup')).toBe('ready_for_pickup');
  });
});

describe('overlayDeepScanFields', () => {
  it('copies stage + notes onto stored rows for the same WR only (newer read)', () => {
    const live = [{ equipmentId: 'A', _offsiteWrId: 'w1' }, { equipmentId: 'B', _offsiteWrId: 'w2', offsiteStage: '' }];
    const scanned = [{ equipmentId: 'A', _offsiteWrId: 'w1', offsiteStage: 'ready', offsiteStageSince: SINCE, _stageReadAt: '2026-10-29T04:00:00Z',
      asistNotes: 'Asset ready', asistScrapedAt: '2026-10-29T04:00:00Z' },
    { equipmentId: 'B', _offsiteWrId: 'OLD', offsiteStage: 'ready', offsiteStageSince: SINCE, _stageReadAt: '2026-10-29T04:00:00Z' }];
    expect(runner.overlayDeepScanFields(live, scanned)).toBe(1);
    expect(live[0]).toMatchObject({ offsiteStage: 'ready', offsiteStageSince: SINCE, asistNotes: 'Asset ready' });
    expect(live[1].offsiteStage).toBe(''); // offsite moved to another WR -> not resurrected
  });

  it('REGRESSION 322504: a stale deep-scan copy never overwrites a newer stage read', () => {
    // stage refresh saved "no status" at 04:02; deep-scan (rows loaded earlier) finished at 04:05
    const live = [{ equipmentId: '322504', _offsiteWrId: 'w', offsiteStage: '', offsiteStageDetail: 'No status set by the dealer yet', offsiteStageSince: '', _stageReadAt: '2026-10-29T04:02:55Z' }];
    const stale = [{ equipmentId: '322504', _offsiteWrId: 'w', offsiteStage: 'ready', offsiteStageDetail: '', offsiteStageSince: '' }];
    expect(runner.overlayDeepScanFields(live, stale)).toBe(0);
    expect(live[0]).toMatchObject({ offsiteStage: '', offsiteStageDetail: 'No status set by the dealer yet' });
  });

  it('a newer deep-scan read (incl. "no status") does replace an older one', () => {
    const live = [{ equipmentId: 'X', _offsiteWrId: 'w', offsiteStage: 'ready', _stageReadAt: '2026-10-29T03:00:00Z' }];
    const fresh = [{ equipmentId: 'X', _offsiteWrId: 'w', offsiteStage: '', offsiteStageDetail: 'No status set by the dealer yet', offsiteStageSince: '', _stageReadAt: '2026-10-29T04:00:00Z' }];
    expect(runner.overlayDeepScanFields(live, fresh)).toBe(1);
    expect(live[0].offsiteStage).toBe('');
  });
});

function fakeStore(initial) {
  const data = JSON.parse(JSON.stringify(initial));
  return { data, load: (k, d) => (k in data ? data[k] : d), save: (k, v) => { data[k] = v; } };
}
function fakeNotify() {
  const calls = [];
  return { calls, _isFreshReady: (rec) => !!(rec && rec.status === 'ready_for_pickup' && rec.previousStatus && rec.previousStatus !== 'ready_for_pickup'),
    enqueue: (fn) => Promise.resolve().then(fn), notifyReadyUnits: vi.fn(async (units) => { calls.push(Object.keys(units)); return {}; }) };
}
const NOW = Date.parse('2026-10-29T14:00:00Z');
const ROWS = [{ equipmentId: 'U1', lifecycleState: 'Unavailable', issueSummary: 'turbo replacement', offsiteStage: 'ready', offsiteStageSince: SINCE }];

describe('runCanonicalPass', () => {
  it('first run after the 10-16 gap = quiet baseline: saves state, sends nothing', () => {
    const store = fakeStore({ fleetData: { rows: ROWS }, canonicalState: { updatedAt: '2026-10-16T22:43:56.839Z', units: { U1: { equipmentId: 'U1', status: 'in_repair' } } } });
    const rn = fakeNotify();
    const res = runner.runCanonicalPass({ deps: { store, readyNotify: rn, notifyDeps: {}, now: () => NOW, log: { info() {}, warn() {} } } });
    expect(res.baseline).toBe(true);
    expect(res.notifyQueued).toBe(false);
    expect(rn.notifyReadyUnits).not.toHaveBeenCalled();
    expect(store.data.canonicalState.updatedAt).toBe(new Date(NOW).toISOString());
    expect(store.data.canonicalState.units.U1.status).toBe('ready_for_pickup');
    expect(store.data.fleetData.rows[0].canonicalStatus || store.data.fleetData.rows[0]).toBeTruthy();
  });

  it('REGRESSION (B12343): fresh file timestamp but a 10-16 unit record -> baselined, NO notice', () => {
    const store = fakeStore({ fleetData: { rows: ROWS }, canonicalState: {
      updatedAt: new Date(NOW - 10 * 60000).toISOString(),   // bumped by a single-unit refresh
      units: { U1: { equipmentId: 'U1', status: 'in_repair', updatedAt: '2026-10-16T22:43:56.769Z' } } } });
    const rn = fakeNotify();
    const res = runner.runCanonicalPass({ deps: { store, readyNotify: rn, notifyDeps: {}, now: () => NOW, log: { info() {}, warn() {} } } });
    expect(res.baseline).toBe(false);
    expect(res.baselinedUnits).toBe(1);
    expect(res.notifyQueued).toBe(false);
    expect(rn.notifyReadyUnits).not.toHaveBeenCalled();
  });

  it('a unit with no prior record at all is baselined too (never a "transition")', () => {
    const store = fakeStore({ fleetData: { rows: ROWS }, canonicalState: { updatedAt: new Date(NOW - 60000).toISOString(), units: {} } });
    const rn = fakeNotify();
    const res = runner.runCanonicalPass({ deps: { store, readyNotify: rn, notifyDeps: {}, now: () => NOW, log: { info() {}, warn() {} } } });
    expect(res.notifyQueued).toBe(false);
  });

  it('normal run: a fresh transition to Ready queues the carrier notice', async () => {
    const store = fakeStore({ fleetData: { rows: ROWS }, canonicalState: { updatedAt: new Date(NOW - 20 * 60000).toISOString(),
      units: { U1: { equipmentId: 'U1', status: 'in_repair', updatedAt: new Date(NOW - 20 * 60000).toISOString() } } } });
    const rn = fakeNotify();
    const res = runner.runCanonicalPass({ deps: { store, readyNotify: rn, notifyDeps: {}, now: () => NOW, log: { info() {}, warn() {} } } });
    expect(res.baseline).toBe(false);
    expect(res.notifyQueued).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(rn.calls).toEqual([['U1']]);
  });

  it('a unit already Ready last run does not notify again', () => {
    const store = fakeStore({ fleetData: { rows: ROWS }, canonicalState: { updatedAt: new Date(NOW - 20 * 60000).toISOString(), units: { U1: { equipmentId: 'U1', status: 'ready_for_pickup' } } } });
    const rn = fakeNotify();
    const res = runner.runCanonicalPass({ deps: { store, readyNotify: rn, notifyDeps: {}, now: () => NOW, log: { info() {}, warn() {} } } });
    expect(res.notifyQueued).toBe(false);
  });

  it('saves the deep-scan stage so the pass sees it, then mirrors + pushes', () => {
    const store = fakeStore({ fleetData: { rows: [{ equipmentId: 'U1', lifecycleState: 'Unavailable', _offsiteWrId: 'w1' }] }, canonicalState: { updatedAt: new Date(NOW - 60000).toISOString(), units: {} } });
    const pushed = [];
    const res = runner.runCanonicalPass({
      scannedRows: [{ equipmentId: 'U1', _offsiteWrId: 'w1', offsiteStage: 'repair', offsiteStageDetail: 'Road Test', offsiteStageSince: SINCE, _stageReadAt: '2026-10-29T13:59:00Z' }],
      pushData: (p) => pushed.push(p),
      deps: { store, readyNotify: fakeNotify(), notifyDeps: {}, now: () => NOW, log: { info() {}, warn() {} } },
    });
    expect(res.overlaid).toBe(1);
    expect(store.data.fleetData.rows[0]).toMatchObject({ offsiteStage: 'repair', offsiteStageDetail: 'Road Test' });
    expect(pushed.length).toBe(1);
  });
});

// ── offsite follow-up F2: Decisiv case cache join (design §B17) ──────────────
describe('_joinDecisivCase', () => {
  const J_NOW = Date.parse('2026-11-28T15:00:00Z');
  const URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/20945735';
  const rec = (o = {}) => Object.assign({ ok: true, scrapedAt: '2026-11-27T15:00:00Z', dealerCity: 'Dunmore', dealerState: 'PA', roNumber: 'RO-5512' }, o);
  const row = (o = {}) => Object.assign({ equipmentId: 'U1', workRequestId: 'w1', _offsiteWrId: 'w1', offsiteShopEventUrl: URL }, o);

  it('copies dealerCity / dealerState / roNumber -> decisivRoNumber for the own estimate id', () => {
    const rows = [row()];
    expect(runner._joinDecisivCase(rows, { 20945735: rec() }, J_NOW)).toBe(1);
    expect(rows[0]).toMatchObject({ dealerCity: 'Dunmore', dealerState: 'PA', decisivRoNumber: 'RO-5512' });
  });
  it('URL order asistSrUrl -> offsiteShopEventUrl -> savedOffsiteUrl; any Decisiv host; non-Decisiv URLs skipped', () => {
    const rows = [row({ asistSrUrl: 'https://pssmfleet.decisiv.net/fleet/estimates/111', offsiteShopEventUrl: URL }),
      row({ offsiteShopEventUrl: 'https://dtna.my.site.com/Servicetracker/s/case/500ABCDEFGHIJKLMNO', savedOffsiteUrl: URL })];
    runner._joinDecisivCase(rows, { 111: rec({ dealerCity: 'Erie' }), 20945735: rec() }, J_NOW);
    expect(rows[0].dealerCity).toBe('Erie');
    expect(rows[1].dealerCity).toBe('Dunmore');
  });
  it('requires ok !== false, scrapedAt within 7 days and the offsite owned by the current WR', () => {
    const cases = [
      [row(), rec({ ok: false })],
      [row(), rec({ scrapedAt: '2026-11-20T14:00:00Z' })],
      [row(), rec({ scrapedAt: '' })],
      [row({ _offsiteWrId: 'OLD' }), rec()],
    ];
    for (const [r, c] of cases) {
      expect(runner._joinDecisivCase([r], { 20945735: c }, J_NOW)).toBe(0);
      expect('dealerCity' in r).toBe(false);
      expect('decisivRoNumber' in r).toBe(false);
    }
    const noOwner = row({ _offsiteWrId: undefined });
    runner._joinDecisivCase([noOwner], { 20945735: rec() }, J_NOW);
    expect(noOwner.dealerCity).toBe('Dunmore');
  });
  it('never blanks a value; missing / corrupt cache leaves rows unchanged', () => {
    const r = row({ dealerCity: 'Old City', decisivRoNumber: 'RO-1' });
    runner._joinDecisivCase([r], { 20945735: rec({ dealerCity: '', roNumber: null }) }, J_NOW);
    expect(r).toMatchObject({ dealerCity: 'Old City', dealerState: 'PA', decisivRoNumber: 'RO-1' });
    const before = JSON.stringify([row()]);
    const rows = [row()];
    expect(runner._joinDecisivCase(rows, null, J_NOW)).toBe(0);
    expect(runner._joinDecisivCase(rows, 'x', J_NOW)).toBe(0);
    expect(JSON.stringify(rows)).toBe(before);
  });
  it('repair timeline §11.2: copies checkedInAt -> decisivCheckedInAt under the same 7-day / ok / owner rule', () => {
    const rows = [row()];
    expect(runner._joinDecisivCase(rows, { 20945735: rec({ checkedInAt: '2026-11-24T12:00:00.000Z' }) }, J_NOW)).toBe(1);
    expect(rows[0].decisivCheckedInAt).toBe('2026-11-24T12:00:00.000Z');
    for (const c of [rec({ checkedInAt: '2026-11-24T12:00:00.000Z', ok: false }), rec({ checkedInAt: '2026-11-24T12:00:00.000Z', scrapedAt: '2026-11-20T14:00:00Z' })]) {
      const r = row();
      runner._joinDecisivCase([r], { 20945735: c }, J_NOW);
      expect('decisivCheckedInAt' in r).toBe(false);
    }
    const none = row();
    runner._joinDecisivCase([none], { 20945735: rec({ checkedInAt: null }) }, J_NOW);
    expect('decisivCheckedInAt' in none).toBe(false);
  });
  it('runs inside the canonical pass and the joined fields are saved on fleetData', () => {
    const store = fakeStore({ fleetData: { rows: [Object.assign({ lifecycleState: 'Unavailable' }, row())] },
      canonicalState: { updatedAt: new Date(J_NOW - 60000).toISOString(), units: {} }, decisivCaseCache: { 20945735: rec() } });
    runner.runCanonicalPass({ decisions: {}, deps: { store, readyNotify: fakeNotify(), notifyDeps: {}, now: () => J_NOW, log: { info() {}, warn() {} } } });
    expect(store.data.fleetData.rows[0]).toMatchObject({ dealerCity: 'Dunmore', dealerState: 'PA', decisivRoNumber: 'RO-5512' });
  });
});

// ── offsite follow-up F4: reconcile decisions in API mode ───────────────────
describe('decisions pass-through', () => {
  const quiet = { info() {}, warn() {} };
  const DEC = { equipmentId: 'U1', currentStatus: 'Waiting on parts from the dealer', nextStep: 'Chase the dealer', confidence: 0.8, nextActionType: 'request_update' };
  it('opts.decisions reach buildAll; aiReconciled true; lastReconcileAt set', () => {
    const store = fakeStore({ fleetData: { rows: ROWS }, canonicalState: { updatedAt: new Date(NOW - 60000).toISOString(), units: {}, lastReconcileAt: null } });
    runner.runCanonicalPass({ decisions: { U1: DEC }, deps: { store, readyNotify: fakeNotify(), notifyDeps: {}, now: () => NOW, log: quiet } });
    expect(store.data.canonicalState.units.U1.aiReconciled).toBe(true);
    expect(store.data.canonicalState.lastReconcileAt).toBe(new Date(NOW).toISOString());
  });
  it('no decisions -> deterministic records; lastReconcileAt kept from the prior doc', () => {
    const store = fakeStore({ fleetData: { rows: ROWS }, canonicalState: { updatedAt: new Date(NOW - 60000).toISOString(), units: {}, lastReconcileAt: '2026-10-16T22:43:00.000Z' } });
    runner.runCanonicalPass({ deps: { store, readyNotify: fakeNotify(), notifyDeps: {}, now: () => NOW, log: quiet } });
    expect(store.data.canonicalState.units.U1.aiReconciled).toBe(false);
    expect(store.data.canonicalState.lastReconcileAt).toBe('2026-10-16T22:43:00.000Z');
  });
  it('_prepare takes the runner\'s fresh decisions when opts.decisions is absent', () => {
    const rr = require('../src/scrapers/relay_reconcile_runner');
    rr._resetForTests();
    rr._state.cache.set('U1', { decision: DEC, at: NOW - 60000, workRequestId: 'w1', inputFp: 'x' });
    try {
      const store = fakeStore({ fleetData: { rows: [Object.assign({ workRequestId: 'w1' }, ROWS[0])] }, canonicalState: { updatedAt: new Date(NOW - 60000).toISOString(), units: {} } });
      const prep = runner._prepare({ deps: { store, readyNotify: fakeNotify(), now: () => NOW, log: quiet } }, false);
      expect(prep.decisions).toEqual({ U1: DEC });
      expect(runner._compute(prep).units.U1.aiReconciled).toBe(true);
    } finally { rr._resetForTests(); }
  });
});

describe('carrier ready notice with reconcile decisions (unchanged gates)', () => {
  const quiet = { info() {}, warn() {} };
  const VOLVO = 'https://volvopg.asist.decisiv.net/fleet/estimates/20945735';
  const flush = () => new Promise((r) => setTimeout(r, 30));
  function notifyDeps(store, ledger) {
    return {
      sendToChannel: vi.fn(async () => ({ ok: true, ts: '1.1' })),
      askOrcha: vi.fn(async () => 'Unit ready for pickup'),
      resolveOperatorEntry: vi.fn(() => ({ channelId: 'C1', ownerId: 'U_OWNER' })),
      fleetRow: (id) => (store.data.fleetData.rows || []).find((r) => r.equipmentId === id) || null,
      loadLedger: () => ledger, saveLedger: () => {},
      markCarrierNotified: (id, at) => { const u = store.data.canonicalState.units[id]; if (u) u.carrierNotifiedAt = at; },
    };
  }
  const readyDecision = { equipmentId: 'U1', currentStatus: 'Repair complete, unit is ready for pickup', nextStep: 'Arrange pickup', confidence: 0.9, completed: true };

  it('(a) AI-only ready on a non-Ready Decisiv stage never calls sendToChannel', async () => {
    const t0 = Date.now();
    const row = { equipmentId: 'U1', workRequestId: 'w1', _offsiteWrId: 'w1', lifecycleState: 'Unavailable', operator: 'AZNG',
      offsiteShopEventUrl: VOLVO, offsiteStage: 'repair', offsiteStageDetail: 'Road Test' };
    const store = fakeStore({ fleetData: { rows: [row] }, canonicalState: { updatedAt: new Date(t0 - 20 * 60000).toISOString(),
      units: { U1: { equipmentId: 'U1', status: 'in_repair', updatedAt: new Date(t0 - 20 * 60000).toISOString() } } } });
    const nd = notifyDeps(store, {});
    const res = runner.runCanonicalPass({ decisions: { U1: readyDecision },
      deps: { store, readyNotify: require('../src/scrapers/ready_pickup_notify'), notifyDeps: nd, now: () => t0, log: quiet } });
    expect(store.data.canonicalState.units.U1.status).toBe('ready_for_pickup');
    expect(res.notifyQueued).toBe(true);
    await flush();
    expect(nd.sendToChannel).not.toHaveBeenCalled();
  });

  it('(b) ready -> not ready -> ready within 24 h -> at most one notice', async () => {
    const t0 = Date.now();
    const ledger = {};
    const base = { equipmentId: 'U1', workRequestId: 'w1', _offsiteWrId: 'w1', lifecycleState: 'Unavailable', operator: 'AZNG', offsiteShopEventUrl: VOLVO };
    const store = fakeStore({ fleetData: { rows: [] }, canonicalState: { updatedAt: new Date(t0 - 20 * 60000).toISOString(),
      units: { U1: { equipmentId: 'U1', status: 'in_repair', updatedAt: new Date(t0 - 20 * 60000).toISOString() } } } });
    const nd = notifyDeps(store, ledger);
    const pass = (t, stage, since, decision) => {
      store.data.fleetData.rows = [Object.assign({}, base, { offsiteStage: stage, offsiteStageSince: since })];
      return runner.runCanonicalPass({ decisions: decision ? { U1: decision } : {},
        deps: { store, readyNotify: require('../src/scrapers/ready_pickup_notify'), notifyDeps: nd, now: () => t, log: quiet } });
    };
    pass(t0, 'ready', new Date(t0 - 5 * 60000).toISOString(), readyDecision);
    await flush();
    expect(nd.sendToChannel).toHaveBeenCalledTimes(1);
    pass(t0 + 3600000, 'repair', new Date(t0 + 3500000).toISOString(), null);
    await flush();
    pass(t0 + 2 * 3600000, 'ready', new Date(t0 + 7100000).toISOString(), readyDecision);
    await flush();
    expect(nd.sendToChannel.mock.calls.length).toBeLessThanOrEqual(1);
  });
});
