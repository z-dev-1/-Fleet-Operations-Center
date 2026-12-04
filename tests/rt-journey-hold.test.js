// tests/rt-journey-hold.test.js — TASK REQUIRED ADDITION 10 as corrected by 10a (322377 fixture): an unplanned repair WR that ends
// Cancelled / Vendor rejected / Cannot Complete (out of scope) is HELD as the unit's WR. It stays tracked and stays the row's primary
// WR fields until a NEW UNPLANNED WR is created (wrCreatedAt later than the hold, not PLANNED/PM). The unit going Available, a PM WR
// and time passing never release it. The hold persists in journey_json (restarts and every sync).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtStore as S } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const J = require('../src/repair-timeline/journey');

const ENGINE = '5471e054-ed82-4e46-8d96-1980005a0388';
const PMB = '263410c1-9900-41bb-bcb3-2dc3e5fc32a4';
const NEWWR = 'aa111111-0000-4000-8000-000000000001';
const NEWPM = 'bb222222-0000-4000-8000-000000000002';
const T_ENGINE = Date.parse('2026-11-28T18:31:24Z');
const T_CC = Date.parse('2026-12-01T23:15:30Z');
const NOW = Date.parse('2026-12-02T01:00:00Z');
const H = 3600000;
const quiet = { info() {}, warn() {}, debug() {} };
const VC = 'Service appointment updated to Cannot Complete (CC). Selected Reason: Out of scope repairs (3P). Technician Notes: needs to go to dealer spoke with Gabrielli in Bloomsbury nj they are waiting for it';

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('hold'); expect(S.ready()).toBe(true); });

function openEpisode(unit, openedAt, id) {
  const ep = { episodeId: id || unit + ':' + new Date(openedAt).toISOString().slice(0, 16).replace(/[-T:]/g, ''), unitId: unit, openedAt, openedBasis: 'wr_created', closedAt: null, closedBasis: null, reopenCount: 0 };
  S.upsertEpisode(ep, openedAt);
  return ep;
}
const base = (over) => Object.assign({
  equipmentId: '322377', lifecycleState: 'Unavailable', domicileSite: 'EOFE01', serviceCategory: 'UNPLANNED', completed: '', copiedFromWorkRequestId: '', _secondaryWRs: [],
  serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + PMB,
}, over || {});
const engineRow = () => base({
  workRequestId: ENGINE, vendor: 'COX', vendorCode: 'COX', vendorIntegrationType: 'Direct', level1: 'Engine', level2: 'Engine Assembly', wrTitle: 'DVIR reported',
  wrCreatedAt: new Date(T_ENGINE).toISOString(), created: new Date(T_ENGINE).toISOString(), serviceState: 'Work in progress', vendorWorkOrderId: '03460032',
  issueDetails: 'Engine fault codes, DVIR reported',
});
/** After the engine WR went Cannot Complete AAP lists the PLANNED PM B WR as the primary (the wrong one). */
const pmRow = (over) => base(Object.assign({
  workRequestId: PMB, vendor: 'COX', vendorCode: 'COX', serviceCategory: 'PLANNED', wrTitle: 'PM B', wrCreatedAt: '2026-11-22T18:41:02.242Z', created: '2026-11-22T18:41:02.242Z',
  serviceState: 'Work in progress', vendorWorkOrderId: '03436834', issueSummary: 'Oil service PM B',
}, over || {}));
const engineAggregate = () => ({
  workRequest: { id: ENGINE, vendor: 'COX', state: 'Scheduled', stateDisplay: 'Scheduled', createdDateTime: T_ENGINE, completedDateTime: T_CC, isRepairComplete: false, copiedFromWorkRequestId: null, category: 'UNPLANNED', comments: [] },
  workOrders: [{ vendor: 'COX', comments: [{ timestamp: new Date(T_CC).toISOString(), createdBy: 'COX', internalOnly: false, text: VC }] }],
});
const warmApi = (byId) => ({ isWarm: vi.fn(() => true), getServiceIfWarm: vi.fn(async (id) => { if (byId[id]) return byId[id](); throw new Error('404'); }) });
const refresh = (rows, now, api) => J.refresh({ rows, now, deps: { rtStore: S, aapApi: api, log: quiet } });
const journeyOf = (u) => (S.getUnitState(u) || {}).journey;

/** Cycle 1 (engine WR open) then cycle 2 (AAP now lists PM B): the engine WR is read, found Cannot Complete and held. */
async function holdEngine() {
  openEpisode('322377', T_ENGINE);
  await refresh([engineRow()], T_ENGINE + H, warmApi({}));
  await refresh([pmRow()], NOW, warmApi({ [ENGINE]: engineAggregate }));
}

describe('322377: the Cannot Complete engine WR is held', () => {
  it('the hold is recorded, the engine WR is not retired and stays tracked while PM B is the only WR AAP lists', async () => {
    await holdEngine();
    const j = journeyOf('322377');
    expect(j.hold).toMatchObject({ wrId: ENGINE, reason: 'cannot_complete', by: 'COX' });
    expect(j.hold.at).toBe(T_CC);
    const eng = j.members.find((m) => m.wrId === ENGINE);
    expect(eng).toMatchObject({ held: { reason: 'cannot_complete', at: T_CC, by: 'COX' }, retiredAt: null });
    expect(j.trackedWrId).toBe(ENGINE);
    expect(eng.role).toBe('tracked');
    expect(j.members.find((m) => m.wrId === PMB).role).toBe('context');
  });

  it('the fleet row keeps the engine WR: link, RO #, vendor, title and issue come from it, not from PM B', async () => {
    await holdEngine();
    const rows = [pmRow()];
    expect(J.stampRows(rows, {})).toBe(1);
    expect(rows[0]).toMatchObject({
      workRequestId: ENGINE, serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + ENGINE, vendorWorkOrderId: '03460032', vendor: 'COX', wrTitle: 'DVIR reported',
      issueSummary: 'Engine fault codes, DVIR reported',
    });
    expect(rows[0].heldWr).toMatchObject({ wrId: ENGINE, reason: 'cannot_complete', replacedPrimary: PMB });
    expect(rows[0].journey.trackedWrId).toBe(ENGINE);
  });

  it('every sync re-applies it: a second stamp of a fresh PM B row gives the same result', async () => {
    await holdEngine();
    for (let i = 0; i < 3; i++) {
      const rows = [pmRow()];
      J.stampRows(rows, {});
      expect(rows[0].workRequestId).toBe(ENGINE);
    }
    const again = [pmRow()];
    await refresh(again, NOW + H, warmApi({}));
    expect(journeyOf('322377').hold.wrId).toBe(ENGINE);
  });

  it('survives a restart: the hold is read back from the store and applied to a fresh row (no memory shared)', async () => {
    await holdEngine();
    const stored = JSON.parse(JSON.stringify(journeyOf('322377')));
    expect(stored.hold.wrId).toBe(ENGINE);
    const rows = [pmRow()];
    J.stampRows(rows, { rtStore: S });
    expect(rows[0].workRequestId).toBe(ENGINE);
  });

  it('a standby host (no rt store) carries the hold forward from the previous fleet rows', async () => {
    await holdEngine();
    const prev = [pmRow()];
    J.stampRows(prev, {});
    const fresh = [pmRow()];
    const dead = { ready: () => false };
    J.stampRows(fresh, { rtStore: dead, prevRows: prev });
    expect(fresh[0].workRequestId).toBe(ENGINE);
    expect(fresh[0].journey.hold.wrId).toBe(ENGINE);
  });
});

describe('what releases the hold (10a) and what does not', () => {
  it('a PM / planned WR created later does NOT release it', async () => {
    await holdEngine();
    const pm2 = pmRow({ workRequestId: NEWPM, wrTitle: 'PM X', wrCreatedAt: new Date(NOW + 2 * H).toISOString(), created: new Date(NOW + 2 * H).toISOString(), vendorWorkOrderId: '999' });
    await refresh([pm2], NOW + 3 * H, warmApi({}));
    const j = journeyOf('322377');
    expect(j.hold.wrId).toBe(ENGINE);
    expect(j.trackedWrId).toBe(ENGINE);
    const rows = [pm2];
    J.stampRows(rows, {});
    expect(rows[0].workRequestId).toBe(ENGINE);
  });

  it('a tow WR created later does NOT release it', async () => {
    await holdEngine();
    const tow = pmRow({ workRequestId: 'cc333333-0000-4000-8000-000000000003', serviceCategory: 'UNPLANNED', level1: 'Tow', wrTitle: 'Tow to dealer', wrCreatedAt: new Date(NOW + 2 * H).toISOString() });
    await refresh([tow], NOW + 3 * H, warmApi({}));
    expect(journeyOf('322377').hold.wrId).toBe(ENGINE);
  });

  it('the unit going Available does NOT release it; the unit going down again in a new episode still has the engine WR; THEN a new unplanned WR releases it and links the held one as replaced', async () => {
    await holdEngine();
    // Available: the row is not a down row, the cycle does not touch the journey.
    const before = JSON.stringify(journeyOf('322377'));
    await refresh([pmRow({ lifecycleState: 'Available' })], NOW + 5 * H, warmApi({}));
    expect(JSON.stringify(journeyOf('322377'))).toBe(before);
    const avail = [pmRow({ lifecycleState: 'Available' })];
    J.stampRows(avail, {});
    expect(avail[0].workRequestId).toBe(PMB);   // only DOWN rows are stamped
    // The episode closes and a new one opens when the unit goes down again; the hold is carried over.
    const ep1 = S.episodesOf('322377')[0];
    S.upsertEpisode(Object.assign({}, ep1, { closedAt: NOW + 6 * H, closedBasis: 'available' }), NOW + 6 * H);
    openEpisode('322377', NOW + 30 * H, '322377:next');
    await refresh([pmRow()], NOW + 31 * H, warmApi({}));
    let j = journeyOf('322377');
    expect(j.episodeId).toBe('322377:next');
    expect(j.hold.wrId).toBe(ENGINE);
    expect(j.trackedWrId).toBe(ENGINE);
    // A new UNPLANNED WR is created: the hold is released.
    const created = new Date(NOW + 32 * H).toISOString();
    const fresh = base({ workRequestId: NEWWR, vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', vendorIntegrationType: 'None', wrTitle: 'DEALER EVENT: RPM', wrCreatedAt: created, created, serviceState: 'Created', vendorWorkOrderId: '41974625' });
    await refresh([fresh], NOW + 33 * H, warmApi({}));
    j = journeyOf('322377');
    expect(j.hold).toBe(null);
    expect(j.trackedWrId).toBe(NEWWR);
    const eng = j.members.find((m) => m.wrId === ENGINE);
    expect(eng.held).toBe(null);
    expect(eng.retiredAt).toBe(NOW + 33 * H);
    expect(eng.link).toEqual({ to: NEWWR, basis: 'replaced' });
    const rows = [fresh];
    J.stampRows(rows, {});
    expect(rows[0].workRequestId).toBe(NEWWR);
    expect(rows[0].heldWr).toBeUndefined();
  });

  it('a NEW UNPLANNED WR created later (same episode) switches the primary and retires and links the held one (basis replaced)', async () => {
    await holdEngine();
    const created = new Date(NOW + 2 * H).toISOString();
    const fresh = base({ workRequestId: NEWWR, vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', vendorIntegrationType: 'None', wrTitle: 'DEALER EVENT: RPM', wrCreatedAt: created, created, serviceState: 'Created', vendorWorkOrderId: '41974625' });
    await refresh([fresh], NOW + 3 * H, warmApi({}));
    const j = journeyOf('322377');
    expect(j.hold).toBe(null);
    expect(j.trackedWrId).toBe(NEWWR);
    expect(j.handoffs.map((h) => [h.from, h.to])).toEqual([[ENGINE, NEWWR]]);
    expect(j.members.find((m) => m.wrId === ENGINE)).toMatchObject({ held: null, link: { to: NEWWR, basis: 'replaced' } });
    expect(j.members.find((m) => m.wrId === ENGINE).retiredAt).toBeTruthy();
    // a later cycle does not re-hold the released WR
    await refresh([fresh], NOW + 4 * H, warmApi({}));
    expect(journeyOf('322377').hold).toBe(null);
  });

  it('a WR created BEFORE the hold time does not release it (the rule is wrCreatedAt later than hold.at)', async () => {
    await holdEngine();
    const older = base({ workRequestId: NEWWR, vendor: 'Amerit', vendorCode: 'AMERIT', wrTitle: 'Other', wrCreatedAt: new Date(T_CC - 5 * H).toISOString(), created: new Date(T_CC - 5 * H).toISOString(), serviceState: 'Created' });
    await refresh([older], NOW + 2 * H, warmApi({}));
    expect(journeyOf('322377').hold.wrId).toBe(ENGINE);
  });

  it('time passing never releases it', async () => {
    await holdEngine();
    for (let d = 1; d <= 20; d += 5) await refresh([pmRow()], NOW + d * 24 * H, warmApi({}));
    expect(journeyOf('322377').hold.wrId).toBe(ENGINE);
  });
});

describe('cancelled and vendor rejected WRs are held too; a planned WR never is', () => {
  it('a Cancelled unplanned WR is held without a detail read (the status is on the row)', async () => {
    openEpisode('U1', T_ENGINE);
    await refresh([base({ equipmentId: 'U1', workRequestId: 'w-canc', vendor: 'Amerit', vendorCode: 'AMERIT', wrTitle: 'Brakes', wrCreatedAt: new Date(T_ENGINE).toISOString(), serviceState: 'Cancelled', vendorWorkOrderId: '55' })], T_ENGINE + H, { isWarm: () => false });
    const j = journeyOf('U1');
    expect(j.hold).toMatchObject({ wrId: 'w-canc', reason: 'cancelled' });
    expect(j.trackedWrId).toBe('w-canc');
  });
  it('a Vendor rejected unplanned WR is held; a cancelled PLANNED WR is not', async () => {
    openEpisode('U2', T_ENGINE);
    await refresh([base({ equipmentId: 'U2', workRequestId: 'w-rej', vendor: 'Amerit', vendorCode: 'AMERIT', wrTitle: 'Brakes', wrCreatedAt: new Date(T_ENGINE).toISOString(), serviceState: 'Vendor rejected' })], T_ENGINE + H, { isWarm: () => false });
    expect(journeyOf('U2').hold).toMatchObject({ wrId: 'w-rej', reason: 'vendor_rejected' });
    openEpisode('U3', T_ENGINE);
    await refresh([base({ equipmentId: 'U3', workRequestId: 'w-pm', serviceCategory: 'PLANNED', vendor: 'Amerit', vendorCode: 'AMERIT', wrTitle: 'PM', wrCreatedAt: new Date(T_ENGINE).toISOString(), serviceState: 'Cancelled' })], T_ENGINE + H, { isWarm: () => false });
    expect(journeyOf('U3').hold || null).toBe(null);
  });
});

describe('existing journey behaviour is unchanged', () => {
  it('a normal 1P to dealer handoff has no hold and compactOf carries hold:null', async () => {
    openEpisode('324040', T_ENGINE);
    await refresh([Object.assign(engineRow(), { equipmentId: '324040' })], T_ENGINE + H, warmApi({}));
    const rows = [Object.assign(engineRow(), { equipmentId: '324040' })];
    expect(J.stampRows(rows, {})).toBe(1);
    expect(rows[0].journey.hold).toBe(null);
    expect(rows[0].workRequestId).toBe(ENGINE);
    expect(rows[0].heldWr).toBeUndefined();
  });
});
