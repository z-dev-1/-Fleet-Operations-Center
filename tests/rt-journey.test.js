// tests/rt-journey.test.js — the unit repair journey (autopilot defects FIX-PLAN item 4):
// rt_unit_state.journey_json per rt_episode, one bounded WR detail read on retirement (warm AAP only),
// the 324040 digest (COX out-of-scope quote + internal flags, livecheck 5b shape), the 6-read bound,
// copiedFrom backfill inside the episode window, and row.journey stamping.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtStore as S } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const J = require('../src/repair-timeline/journey');

const H = 3600000;
const COX = '3175f2e7-c4fa-4c5d-9c35-d62af35b9d0d';
const VOLVO = 'd2b97974-4b6c-4f9c-a838-b8c2a4592946';
const T_COX = Date.parse('2026-11-30T14:47:05.172Z');
const T_VOLVO = Date.parse('2026-11-30T20:11:29.231Z');
const NOW = Date.parse('2026-11-30T21:00:00Z');
const quiet = { info() {}, warn() {}, debug() {} };

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('journey'); expect(S.ready()).toBe(true); });

function openEpisode(unit, openedAt) {
  const ep = { episodeId: unit + ':' + new Date(openedAt).toISOString().slice(0, 16).replace(/[-T:]/g, ''), unitId: unit, openedAt, openedBasis: 'wr_created', closedAt: null, closedBasis: null, reopenCount: 0 };
  S.upsertEpisode(ep, openedAt);
  return ep;
}
const row = (over) => Object.assign({
  equipmentId: '324040', lifecycleState: 'Unavailable', workRequestId: COX, vendor: 'COX', vendorCode: 'COX', vendorIntegrationType: 'Direct',
  level1: 'Engine; Engine; Engine', level2: 'Injector; Electronic Engine Controls; Oil Pump Assembly', serviceCategory: 'UNPLANNED',
  wrTitle: 'Predictive Maintenance – Fuel Injection, NOx, Oil Pressure Warnings (324040)', wrCreatedAt: new Date(T_COX).toISOString(),
  created: new Date(T_COX).toISOString(), serviceState: 'Work In Progress', completed: '', copiedFromWorkRequestId: '', _secondaryWRs: [],
}, over || {});
const volvoRow = () => row({
  workRequestId: VOLVO, vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', vendorIntegrationType: 'None', wrTitle: 'DEALER EVENT: MULTIPLE WARNINGS ON DASH',
  wrCreatedAt: new Date(T_VOLVO).toISOString(), created: new Date(T_VOLVO).toISOString(), serviceState: 'Scheduled', copiedFromWorkRequestId: COX,
});
// The 324040 COX service aggregate (livecheck 5b): our ask, the RelayGarage connect line, the COX work-order
// comment (shared, one second after the WR completed) and two bearpaul Internal Only comments.
const coxAggregate = () => ({
  workRequest: {
    id: COX, vendor: 'COX', state: 'Completed', stateDisplay: 'Completed', createdDateTime: T_COX, completedDateTime: Date.parse('2026-11-30T17:01:27Z'),
    isRepairComplete: false, copiedFromWorkRequestId: null, vendorIntegrationType: 'DIRECT', category: 'UNPLANNED',
    comments: [
      { timestamp: '2026-11-30T14:47:04.905Z', createdBy: 'zilasant', internalOnly: false, externalConsumers: ['VENDOR'], text: 'Uptake predictive maintenance alert for unit 324040. Please inspect and diagnose all three fault areas.' },
      { timestamp: '2026-11-30T14:47:08.623Z', createdBy: 'RelayGarage', internalOnly: false, externalConsumers: ['VENDOR'], text: 'One-click Connect Number: +18007841691,,,2888,,,1587' },
      { timestamp: '2026-11-30T17:21:56.045Z', createdBy: 'bearpaul', internalOnly: true, externalConsumers: [], text: 'Slack workflow AFP Dealer Referral executed successfully for this work request.' },
      { timestamp: '2026-11-30T17:22:05.312Z', createdBy: 'bearpaul', internalOnly: true, externalConsumers: [], text: 'Repair verification results:\n1) Repair Complete: No\n2) Asset Reactivation Attempted: Not Eligible' },
    ],
  },
  workOrders: [{ vendor: 'COX', comments: [{ timestamp: '2026-11-30T17:01:28.237Z', createdBy: 'COX', internalOnly: false, externalConsumers: ['CARRIER', 'VENDOR'],
    text: 'RO#892713265\nLabor Line 1: COMPLAINT MULTIPLE FAULT CODES FOR NOX, FUEL AND ENGINE OIL PRESSURE CORRECTION PULL FAULT CODES. UPON START UP OF ENGINE LOWER END ENGINE KNOCK AUDIBLE. DUE TO INTERNAL ENGINE CONCERNS CAN NOT PROCEED WITH DIAGNOSTICS ON NOX AND FUEL SYSTEM. UNIT NEEDS TO BE TOWED TO A DEALERSHIP FOR FURTHER REPAIR' }] }],
});
const warmApi = (byId) => ({ isWarm: vi.fn(() => true), getServiceIfWarm: vi.fn(async (id) => { if (byId[id]) return byId[id](); throw Object.assign(new Error('404'), { code: 'AAP_API_ERROR' }); }) });
const coldApi = () => ({ isWarm: vi.fn(() => false), getServiceIfWarm: vi.fn(async () => { throw new Error('no read expected'); }) });
const refresh = (rows, now, aapApi, extra) => J.refresh({ rows, now, deps: Object.assign({ rtStore: S, aapApi, log: quiet }, extra || {}) });
const journeyOf = (u) => (S.getUnitState(u) || {}).journey;

describe('schema', () => {
  it('rt_unit_state gains journey_json additively; the migration is idempotent', async () => {
    const rtSchema = require('../src/repair-timeline/schema');
    const cols = () => engine.prepare('PRAGMA table_info(rt_unit_state)').all().map((r) => r.name);
    expect(cols()).toContain('journey_json');
    rtSchema._migrate();
    rtSchema._migrate();
    expect(cols().filter((c) => c === 'journey_json')).toHaveLength(1);
    S.setJourneyState('U1', { episodeId: 'U1:x', members: [] }, NOW);
    expect(S.getUnitState('U1').journey).toEqual({ episodeId: 'U1:x', members: [] });
  });
});

describe('324040: COX 1P -> VOLVO dealer handoff', () => {
  it('pass 1 records COX as tracked with no read; pass 2 retires COX with exactly one read and a digest', async () => {
    const ep = openEpisode('324040', T_COX);
    const api1 = coldApi();
    const r1 = await refresh([row()], T_COX + H, api1);
    expect(r1).toMatchObject({ units: 1, reads: 0, changed: ['324040'] });
    expect(api1.getServiceIfWarm).not.toHaveBeenCalled();
    let j = journeyOf('324040');
    expect(j).toMatchObject({ episodeId: ep.episodeId, trackedWrId: COX });
    expect(j.members.map((m) => [m.wrId, m.kind, m.role])).toEqual([[COX, '1P', 'tracked']]);

    const api2 = warmApi({ [COX]: coxAggregate });
    const r2 = await refresh([volvoRow()], NOW, api2);
    expect(api2.getServiceIfWarm).toHaveBeenCalledTimes(1);
    expect(api2.getServiceIfWarm).toHaveBeenCalledWith(COX);
    expect(r2).toMatchObject({ reads: 1, retired: 1 });
    j = journeyOf('324040');
    const cox = j.members.find((m) => m.wrId === COX);
    const volvo = j.members.find((m) => m.wrId === VOLVO);
    expect(cox).toMatchObject({ kind: '1P', role: 'context', status: 'Completed', isRepairComplete: false, retiredAt: NOW });
    expect(cox.completedAt).toBe('2026-11-30T17:01:27.000Z');
    expect(cox.digest.vendorComment.author).toBe('COX');
    expect(cox.digest.vendorComment.text).toMatch(/CAN NOT PROCEED/);
    expect(cox.digest.vendorComment.text).toMatch(/UNIT NEEDS TO BE TOWED TO A DEALERSHIP/);
    expect(cox.digest.vendorComment.text.length).toBeLessThanOrEqual(400);
    expect(cox.digest.flags).toEqual(['AFP_DEALER_REFERRAL', 'REPAIR_COMPLETE_NO', 'REACTIVATION_NOT_ELIGIBLE']);
    expect(volvo).toMatchObject({ kind: 'dealer', role: 'tracked', link: { to: COX, basis: 'copied_from' } });
    expect(j.trackedWrId).toBe(VOLVO);
    expect(j.handoffs).toEqual([{ from: COX, to: VOLVO, at: NOW, basis: 'copied_from' }]);

    // pass 3: nothing new to read
    const api3 = warmApi({ [COX]: coxAggregate });
    const r3 = await refresh([volvoRow()], NOW + H, api3);
    expect(api3.getServiceIfWarm).not.toHaveBeenCalled();
    expect(r3.reads).toBe(0);
    expect(journeyOf('324040').handoffs).toHaveLength(1);
  });

  it('AAP cold: the retired member gets no read (no network call at all); the next warm cycle reads it once', async () => {
    openEpisode('324040', T_COX);
    await refresh([row()], T_COX + H, coldApi());
    const cold = coldApi();
    const r = await refresh([volvoRow()], NOW, cold);
    expect(cold.getServiceIfWarm).not.toHaveBeenCalled();
    expect(r).toMatchObject({ reads: 0, skippedCold: 1 });
    expect(journeyOf('324040').members.find((m) => m.wrId === COX)).toMatchObject({ retiredAt: NOW, digest: null });
    expect(journeyOf('324040').trackedWrId).toBe(VOLVO);
    const warm = warmApi({ [COX]: coxAggregate });
    await refresh([volvoRow()], NOW + H, warm);
    expect(warm.getServiceIfWarm).toHaveBeenCalledTimes(1);
    expect(journeyOf('324040').members.find((m) => m.wrId === COX).digest.flags).toContain('AFP_DEALER_REFERRAL');
  });

  it('a failed read is retried on a later cycle, at most 3 tries', async () => {
    openEpisode('324040', T_COX);
    await refresh([row()], T_COX + H, coldApi());
    const api = warmApi({});
    for (let i = 0; i < 5; i++) await refresh([volvoRow()], NOW + i * H, api);
    expect(api.getServiceIfWarm.mock.calls.filter((c) => c[0] === COX)).toHaveLength(3);
  });
});

describe('bounds and backfill', () => {
  it('at most 6 detail reads per cycle across all units', async () => {
    const units = Array.from({ length: 8 }, (_, i) => 'U' + (100 + i));
    for (const u of units) openEpisode(u, T_COX);
    await refresh(units.map((u) => row({ equipmentId: u, workRequestId: 'wr-1p-' + u })), T_COX + H, coldApi());
    const byId = {};
    for (const u of units) byId['wr-1p-' + u] = coxAggregate;
    const api = warmApi(byId);
    const r = await refresh(units.map((u) => row({ equipmentId: u, workRequestId: 'wr-dl-' + u, vendorCode: 'VOLVO', vendor: 'Volvo (ASIST)' })), NOW, api);
    expect(api.getServiceIfWarm).toHaveBeenCalledTimes(6);
    expect(r.reads).toBe(6);
    expect(J.MAX_READS).toBe(6);
    const api2 = warmApi(byId);
    await refresh(units.map((u) => row({ equipmentId: u, workRequestId: 'wr-dl-' + u, vendorCode: 'VOLVO', vendor: 'Volvo (ASIST)' })), NOW + H, api2);
    expect(api2.getServiceIfWarm).toHaveBeenCalledTimes(2);
  });

  it('copiedFrom naming a WR outside the journey: one read backfills it inside the episode window, never twice', async () => {
    openEpisode('324040', T_COX);
    const api = warmApi({ [COX]: coxAggregate });
    await refresh([volvoRow()], NOW, api);
    expect(api.getServiceIfWarm).toHaveBeenCalledTimes(1);
    const j = journeyOf('324040');
    expect(j.members.map((m) => m.wrId).sort()).toEqual([COX, VOLVO].sort());
    expect(j.members.find((m) => m.wrId === COX)).toMatchObject({ kind: '1P', backfilled: true, role: 'context' });
    expect(j.members.find((m) => m.wrId === VOLVO).link).toEqual({ to: COX, basis: 'copied_from' });
    await refresh([volvoRow()], NOW + H, api);
    expect(api.getServiceIfWarm).toHaveBeenCalledTimes(1);
  });

  it('a backfill candidate created before episode.openedAt - 3 days is read once and not added', async () => {
    openEpisode('324040', T_VOLVO);
    const old = () => Object.assign(coxAggregate(), { workRequest: Object.assign(coxAggregate().workRequest, { createdDateTime: T_VOLVO - 10 * 24 * H }) });
    const api = warmApi({ [COX]: old });
    await refresh([volvoRow()], NOW, api);
    await refresh([volvoRow()], NOW + H, api);
    expect(api.getServiceIfWarm).toHaveBeenCalledTimes(1);
    expect(journeyOf('324040').members.map((m) => m.wrId)).toEqual([VOLVO]);
  });

  it('a new episode starts a new journey; up units and units without an open episode are skipped', async () => {
    const r0 = await refresh([row()], NOW, coldApi());
    expect(r0.units).toBe(0);
    openEpisode('324040', T_COX);
    await refresh([row(), row({ equipmentId: 'UP1', lifecycleState: 'Active' })], NOW, coldApi());
    expect(journeyOf('UP1')).toBeUndefined();
    const ep2 = openEpisode('324040', T_VOLVO);
    S.upsertEpisode(Object.assign(S.episodesOf('324040').find((e) => e.openedAt === T_COX), { closedAt: T_VOLVO - H, closedBasis: 'observed_active' }), NOW);
    await refresh([volvoRow()], NOW + H, coldApi());
    expect(journeyOf('324040').episodeId).toBe(ep2.episodeId);
    expect(journeyOf('324040').handoffs).toEqual([]);
  });
});

describe('stampRows', () => {
  it('puts the compact journey of the open episode on each down row', async () => {
    const ep = openEpisode('324040', T_COX);
    await refresh([row()], T_COX + H, coldApi());
    await refresh([volvoRow()], NOW, warmApi({ [COX]: coxAggregate }));
    const rows = [volvoRow(), row({ equipmentId: 'X1' }), row({ equipmentId: 'UP', lifecycleState: 'Active' })];
    expect(J.stampRows(rows, { rtStore: S })).toBe(1);
    expect(rows[0].journey).toMatchObject({ id: ep.episodeId, openedAt: T_COX, trackedWrId: VOLVO, handoffs: [{ from: COX, to: VOLVO, basis: 'copied_from' }] });
    expect(rows[0].journey.members.map((m) => [m.wrId, m.kind, m.role])).toEqual([[COX, '1P', 'context'], [VOLVO, 'dealer', 'tracked']]);
    expect(rows[0].journey.members[0].digest.flags).toContain('REPAIR_COMPLETE_NO');
    expect(rows[0].journey.members[0]).not.toHaveProperty('readTries');
    expect(rows[1].journey).toBeUndefined();
    expect(rows[2].journey).toBeUndefined();
  });
  it('no stamp once the episode closed; never throws', async () => {
    const ep = openEpisode('324040', T_COX);
    await refresh([row()], T_COX + H, coldApi());
    S.upsertEpisode(Object.assign({}, ep, { closedAt: NOW, closedBasis: 'observed_active' }), NOW);
    const rows = [row()];
    expect(J.stampRows(rows, { rtStore: S })).toBe(0);
    expect(rows[0].journey).toBeUndefined();
    expect(J.stampRows(null, { rtStore: S })).toBe(0);
    expect(J.stampRows([row()], { rtStore: { ready: () => { throw new Error('x'); } }, log: quiet })).toBe(0);
  });
  it('no rt store: carries the journey forward from the previous fleetData rows (down, same WR in the journey) only', () => {
    const j = { id: '324040:202611301447', openedAt: T_COX, trackedWrId: VOLVO, members: [{ wrId: COX, kind: '1P' }, { wrId: VOLVO, kind: 'dealer' }], handoffs: [] };
    const prevRows = [volvoRow(), row({ equipmentId: 'X1', workRequestId: 'wr-x' }), row({ equipmentId: 'UP', lifecycleState: 'Active', workRequestId: 'wr-up' })];
    prevRows[0].journey = j;
    prevRows[1].journey = Object.assign({}, j, { id: 'X1:a', members: [{ wrId: 'wr-x' }] });
    prevRows[2].journey = Object.assign({}, j, { id: 'UP:a', members: [{ wrId: 'wr-up' }] });
    const noStore = { rtStore: { ready: () => false }, log: quiet };
    // 324040 still on the VOLVO WR -> carried; X1 now on a WR outside its journey -> not carried; UP was up -> not carried.
    const rows = [volvoRow(), row({ equipmentId: 'X1', workRequestId: 'wr-new' }), row({ equipmentId: 'UP', workRequestId: 'wr-up' })];
    expect(J.stampRows(rows, Object.assign({ prevRows }, noStore))).toBe(1);
    expect(rows[0].journey).toEqual(j);
    expect(rows[0].journey).not.toBe(j);
    expect(rows[1].journey).toBeUndefined();
    expect(rows[2].journey).toBeUndefined();
    // A WR listed as a secondary also matches; no prevRows -> nothing.
    const sec = [row({ workRequestId: 'wr-other', _secondaryWRs: [{ workRequestId: COX }] })];
    expect(J.stampRows(sec, Object.assign({ prevRows }, noStore))).toBe(1);
    expect(J.stampRows([volvoRow()], noStore)).toBe(0);
    // With the rt store ready the store is the truth: nothing is carried forward.
    const ready = [volvoRow()];
    expect(J.stampRows(ready, { rtStore: S, prevRows })).toBe(0);
    expect(ready[0].journey).toBeUndefined();
  });
});

describe('digestOf', () => {
  it('ignores our own and RelayGarage comments, keeps the newest vendor comment and redacts contact details', () => {
    const d = J.digestOf({ workRequest: { comments: [
      { timestamp: '2026-11-30T10:00:00Z', createdBy: 'COX', internalOnly: false, text: 'Tech on site. Gate code 4411 used. Call 555-123-4567.' },
      { timestamp: '2026-11-30T11:00:00Z', createdBy: 'zilasant', internalOnly: false, text: 'ours' },
      { timestamp: '2026-11-30T12:00:00Z', createdBy: 'RelayGarage', internalOnly: false, text: 'system' },
    ] } }, 'COX');
    expect(d.vendorComment.text).not.toMatch(/4411|555-123-4567/);
    expect(d.vendorComment.text).toMatch(/Tech on site/);
    expect(d.flags).toEqual([]);
    expect(J.digestOf({}, 'COX')).toEqual({ vendorComment: null, flags: [] });
    // An Internal Only "tow to dealer" note is a flag source only, never the vendor comment.
    expect(J.digestOf({ workRequest: { comments: [{ createdBy: 'COX', internalOnly: true, text: 'tow to dealer' }] } }, 'COX').vendorComment).toBe(null);
  });
});
