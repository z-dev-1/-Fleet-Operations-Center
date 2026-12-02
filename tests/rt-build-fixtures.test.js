// tests/rt-build-fixtures.test.js — buildUnit over the sanitized live fixtures (design §5, §11, §14, §15.1, §28; plan item 8).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import * as u39582 from './fixtures/repair-timeline/u39582.js';
import * as u39351 from './fixtures/repair-timeline/u39351.js';
import * as u320170 from './fixtures/repair-timeline/u320170.js';
import * as u320170t from './fixtures/repair-timeline/u320170-towassigned.js';
import * as u321908 from './fixtures/repair-timeline/u321908.js';
import { freshDb, engine, rtStore as S, seedAp, ctxFor } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const B = require('../src/repair-timeline/build');
const V = require('../src/repair-timeline/view');

const H = 3600e3;
const D = 24 * H;
afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('bf'); });

function build(fx, row, now) {
  seedAp(fx);
  const r = B.buildUnit(row || fx.row(), ctxFor(fx, now || fx.NOW));
  const ep = S.episodesOf(fx.UNIT)[0];
  return { r, ep, events: S.eventsOfEpisode(fx.UNIT, ep.episodeId), status: S.getUnitState(fx.UNIT).status };
}
const kindsOf = (events) => events.map((e) => e.kind);

describe('320170 (still at ABE40, awaiting tow)', () => {
  it('header: 3 days OOS · Awaiting tow / at yard · ETR Unknown; Waiting on Uptime Center (tow assignment) since 11/26 · We owe: correct AAP status', () => {
    const { status, events } = build(u320170);
    expect(status.topLine).toBe('3 days OOS \u00b7 Awaiting tow / at yard \u00b7 ETR Unknown');
    expect(status.lines.header).toBe('Waiting on: Uptime Center (tow assignment) since 11/26 \u00b7 We owe: correct AAP status');
    expect(status.weOwe.map((w) => [w.key, w.blocking])).toEqual([['correct', false]]);
    expect(kindsOf(events)).toEqual(expect.arrayContaining(['wr_opened', 'tow_requested', 'tow_in_progress', 'completion_conflict', 'lifecycle_oos']));
    expect(kindsOf(events)).not.toContain('repair_complete');
    const cc = events.find((e) => e.kind === 'completion_conflict');
    expect(cc).toMatchObject({ verification: 'Conflicting', headline: 'AAP internal note says repaired \u00b7 evidence shows unit at ABE40 awaiting tow to dealer' });
    expect(cc.evidence.reasons).toEqual(expect.arrayContaining(['TOW_PENDING', 'NO_ARRIVAL']));
    const tr = events.filter((e) => e.kind === 'tow_requested');
    expect(tr.length).toBe(1);
    expect(tr[0]).toMatchObject({ actorSide: 'ours', owner: 'oem_uptime', verification: 'Completed action' });
  });
  it('MF-1: with the Uptime Center tow-assignment note it is still not complete and still awaiting tow', () => {
    for (const row of [u320170t.row(), u320170t.rowOriginator()]) {
      freshDb('bf-t');
      const { status, events } = build(u320170t, row);
      expect(kindsOf(events)).not.toContain('repair_complete');
      expect(status.topLine).toBe('3 days OOS \u00b7 Awaiting tow / at yard \u00b7 ETR Unknown');
      expect(status.towPending).toBe(true);
    }
  });
});

describe('39582', () => {
  it('Next: check back 11/30 (dealer asked); stage line; one call_attempt per call fact; follow-ups stay separate', () => {
    const { status, events } = build(u39582);
    expect(status.next).toBe('check back 11/30 (dealer asked)');
    expect(status.topLine).toMatch(/^67 days OOS \u00b7 Repair \u00b7 Parts Ordered \(since 11\/25\) \u00b7 ETR \d{2}\/\d{2} missed$/);
    expect(events.filter((e) => e.kind === 'call_attempt').length).toBe(10);
    const fu = events.filter((e) => e.kind === 'followup_sent');
    expect(fu.length).toBe(15);
    expect(fu.every((e) => e.span == null)).toBe(true);
    expect(fu.find((e) => e.headline === 'Follow-up sent \u00b7 asked for parts ETA and current status')).toBeTruthy();
    const bo = events.filter((e) => e.kind === 'parts_backorder');
    expect(bo.length).toBe(1);
    expect(bo[0].span.count).toBeGreaterThanOrEqual(2);
    expect(events.filter((e) => e.kind === 'relay_update_posted').length).toBe(1);
    expect(kindsOf(events)).not.toContain('repair_complete');
    expect(kindsOf(events)).not.toContain('completion_conflict');
    expect(status.weOwe).toEqual([]);
  });
});

describe('39351', () => {
  it('etr_revised 11/25 -> 11/26 and etr_missed 11/26; no completion of any kind (our ask is not a claim)', () => {
    const { status, events } = build(u39351);
    const rev = events.filter((e) => e.kind === 'etr_revised');
    expect(rev.map((e) => [e.prevValue, e.newValue])).toContainEqual(['2026-11-25', '2026-11-26']);
    expect(rev.find((e) => e.newValue === '2026-11-26').headline).toBe('ETR revised \u2192 11/26');
    const miss = events.filter((e) => e.kind === 'etr_missed');
    expect(miss.map((e) => e.evidence.etr)).toContain('2026-11-26');
    expect(miss.map((e) => e.evidence.etr)).not.toContain('2026-11-25');
    expect(kindsOf(events)).not.toContain('repair_complete');
    expect(kindsOf(events)).not.toContain('completion_conflict');
    expect(status.topLine).toBe('41 days OOS \u00b7 Repair \u00b7 Waiting (since 11/10) \u00b7 ETR 11/26 missed');
    const gate = events.filter((e) => e.source === 'ledger' && e.kind === 'followup_sent');
    expect(gate.length).toBe(1);
    expect(gate[0].headline).toBe('Follow-up sent \u00b7 asked for revised ETR');
  });
});

describe('321908 (real dealer completion)', () => {
  it('repair_complete with no completion_conflict and no "correct AAP status"', () => {
    const { status, events } = build(u321908);
    const rc = events.filter((e) => e.kind === 'repair_complete');
    expect(rc.length).toBe(1);
    expect(rc[0].headline).toBe('Repair complete per Gabrielli Bloomsbury');
    expect(kindsOf(events)).not.toContain('completion_conflict');
    expect(status.weOwe.map((w) => w.text)).not.toContain('correct AAP status');
    expect(status.topLine).toMatch(/Repair complete \(since 11\/27\)/);
  });
});

describe('rev and episodes', () => {
  it('rebuilding twice leaves rev unchanged (forced or fingerprint-skipped)', () => {
    const { r } = build(u39351);
    expect(r).toMatchObject({ ok: true, changed: true, rev: 1 });
    const skip = B.buildUnit(u39351.row(), ctxFor(u39351, u39351.NOW));
    expect(skip).toMatchObject({ skipped: true, rev: 1 });
    const forced = B.buildUnit(u39351.row(), ctxFor(u39351, u39351.NOW, { force: true }));
    expect(forced).toMatchObject({ changed: false, rev: 1 });
    expect(S.getUnitState(u39351.UNIT).rev).toBe(1);
  });
  it('old-episode events never appear in the current episode', () => {
    const fx = u320170;
    const first = build(fx);
    const oldIds = new Set(first.events.map((e) => e.eventId));
    const active = fx.row({ lifecycleState: 'Available' });
    B.buildUnit(active, ctxFor(fx, fx.NOW + H));
    const closed = S.episodesOf(fx.UNIT)[0];
    expect(closed.closedAt).toBe(fx.NOW + H);
    expect(S.eventsOfEpisode(fx.UNIT, closed.episodeId).some((e) => e.kind === 'lifecycle_active')).toBe(true);
    const later = fx.NOW + 3 * D;
    const down2 = fx.row({ workRequestId: 'new-wr-1', created: new Date(later - H).toISOString(), _offsiteWrId: 'new-wr-1', fullConversation: 'Conversation', asistNotes: '',
      offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] } });
    B.buildUnit(down2, ctxFor(fx, later));
    const eps = S.episodesOf(fx.UNIT);
    expect(eps.length).toBe(2);
    const cur = eps[0];
    expect(cur.closedAt).toBe(null);
    const curEvents = S.eventsOfEpisode(fx.UNIT, cur.episodeId);
    expect(curEvents.some((e) => oldIds.has(e.eventId))).toBe(false);
    expect(curEvents.every((e) => e.at >= cur.openedAt - H)).toBe(true);
    const p = V.get({ unitId: fx.UNIT, row: down2, notesEntry: fx.notesStore(), now: later, limit: 50 });
    expect(p.episode.episodeId).toBe(cur.episodeId);
    expect(p.events.some((e) => oldIds.has(e.id))).toBe(false);
  });
  it('view payload: closed-episode events are readOnly; spans re-render their counts; reason from a diagnosis', () => {
    const fx = u39582;
    build(fx);
    const p = V.get({ unitId: fx.UNIT, row: fx.row(), notesEntry: fx.notesStore(), now: fx.NOW, limit: 50 });
    expect(p).toMatchObject({ ok: true, available: true, rev: 1, unitId: '39582' });
    expect(p.events.length).toBe(50);
    expect(p.total).toBeGreaterThan(50);
    expect(p.events.every((e) => e.readOnly === false)).toBe(true);
    const span = p.events.find((e) => e.kind === 'relay_update_posted');
    expect(span.headline).toMatch(/^Relay updates posted \u00b7 \d+ \u00b7 last 11\/29$/);
    const more = V.get({ unitId: fx.UNIT, row: fx.row(), notesEntry: fx.notesStore(), now: fx.NOW, offset: 5 });
    expect(more.events.length).toBe(20);
    expect(p.legacyLines.length).toBeGreaterThan(0);
    expect(p.legacyLines.every((l) => !fx.notesStore().manualEntries.includes(l.raw))).toBe(true);
  });
});

// Autopilot defects item 10: the repair journey (journey.js, journey_json) folds retired WRs into the timeline as
// context. 324040 (user decision 9.2, dealer WR d2b97974 already exists): the COX out-of-scope finding shows as a
// wr_context event and the COX -> VOLVO handoff as a wr_handoff event, in time order; neither is actionable.
describe('324040 journey context (item 10)', () => {
  const J = require('../src/repair-timeline/journey');
  const COX = '3175f2e7-c4fa-4c5d-9c35-d62af35b9d0d';
  const VOLVO = 'd2b97974-4b6c-4f9c-a838-b8c2a4592946';
  const T_COX = Date.parse('2026-11-30T14:47:05Z');
  const T_COX_DONE = Date.parse('2026-11-30T17:01:27Z');
  const T_VOLVO = Date.parse('2026-11-30T20:11:29Z');
  const NOW = Date.parse('2026-11-30T21:00:00Z');
  const quiet = { info() {}, warn() {}, debug() {} };
  const coxRow = () => ({
    equipmentId: '324040', lifecycleState: 'Unavailable', lifecycleReason: 'Offsite Shop Repair', workRequestId: COX, vendor: 'COX', vendorCode: 'COX',
    vendorIntegrationType: 'Direct', level1: 'Engine', serviceCategory: 'UNPLANNED', wrTitle: 'Predictive Maintenance - Engine warnings',
    wrCreatedAt: new Date(T_COX).toISOString(), created: new Date(T_COX).toISOString(), serviceState: 'Work In Progress', completed: '', _secondaryWRs: [],
  });
  const volvoRow = () => Object.assign(coxRow(), {
    workRequestId: VOLVO, vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', vendorIntegrationType: 'None', wrTitle: 'DEALER EVENT: MULTIPLE WARNINGS ON DASH',
    wrCreatedAt: new Date(T_VOLVO).toISOString(), created: new Date(T_VOLVO).toISOString(), serviceState: 'Scheduled', copiedFromWorkRequestId: COX,
  });
  const coxAggregate = () => ({
    workRequest: { id: COX, vendor: 'COX', state: 'Completed', stateDisplay: 'Completed', createdDateTime: T_COX, completedDateTime: T_COX_DONE, isRepairComplete: false,
      comments: [
        { timestamp: '2026-11-30T17:21:56Z', createdBy: 'mcs-agent', internalOnly: true, text: 'Slack workflow AFP Dealer Referral executed successfully for this work request.' },
        { timestamp: '2026-11-30T17:22:05Z', createdBy: 'mcs-agent', internalOnly: true, text: 'Repair verification results:\n1) Repair Complete: No\n2) Asset Reactivation Attempted: Not Eligible' },
      ] },
    workOrders: [{ vendor: 'COX', comments: [{ timestamp: '2026-11-30T17:01:28Z', createdBy: 'COX', internalOnly: false,
      text: 'UPON START UP OF ENGINE LOWER END ENGINE KNOCK AUDIBLE. DUE TO INTERNAL ENGINE CONCERNS CAN NOT PROCEED WITH DIAGNOSTICS. UNIT NEEDS TO BE TOWED TO A DEALERSHIP FOR FURTHER REPAIR' }] }],
  });
  const api = (warm) => ({ isWarm: () => warm, getServiceIfWarm: async (id) => { if (id === COX) return coxAggregate(); throw new Error('404'); } });
  async function journey324040() {
    require('../src/autopilot/schema').ensureSchema();
    B.buildUnit(coxRow(), { now: T_COX + H, stores: {} });
    await J.refresh({ rows: [coxRow()], now: T_COX + H, deps: { rtStore: S, aapApi: api(false), log: quiet } });
    await J.refresh({ rows: [volvoRow()], now: NOW, deps: { rtStore: S, aapApi: api(true), log: quiet } });
    B.buildUnit(volvoRow(), { now: NOW, stores: {} });
    const ep = S.episodesOf('324040')[0];
    return { ep, events: S.eventsOfEpisode('324040', ep.episodeId) };
  }

  it('one wr_context for the retired COX WR (with the out-of-scope quote) and one COX -> VOLVO wr_handoff, in time order', async () => {
    const { events } = await journey324040();
    const ctx = events.filter((e) => e.kind === 'wr_context');
    const ho = events.filter((e) => e.kind === 'wr_handoff');
    expect(ctx).toHaveLength(1);
    expect(ho).toHaveLength(1);
    expect(ctx[0]).toMatchObject({ source: 'journey', sourceRef: 'wr:' + COX, at: T_COX_DONE, verification: 'Confirmed', owner: '', actorSide: 'system' });
    expect(ctx[0].headline).toBe('COX WR Predictive Maintenance - Engine warnings completed 11/30');
    expect(ctx[0].context).toMatch(/^1P out of scope: DUE TO INTERNAL ENGINE CONCERNS CAN NOT PROCEED/);
    expect(ho[0]).toMatchObject({ source: 'journey', at: T_VOLVO, owner: '', actorSide: 'system', headline: 'Tracking moved COX \u2192 Volvo (ASIST) (copied from)' });
    const order = events.slice().sort((a, b) => a.sortAt - b.sortAt).map((e) => e.kind).filter((k) => k === 'wr_context' || k === 'wr_handoff');
    expect(order).toEqual(['wr_context', 'wr_handoff']);
  });
  it('never actionable: no We owe item, no Waiting on, and the payload shows them as AAP context', async () => {
    const { events } = await journey324040();
    const st = S.getUnitState('324040').status;
    expect(st.weOwe).toEqual([]);
    const jev = events.filter((e) => /^wr_(context|handoff)$/.test(e.kind));
    expect(jev.every((e) => e.owner === '' && !e.evidence.question)).toBe(true);
    // Waiting on comes from the other events only (journey events set no owner).
    expect([T_COX_DONE, T_VOLVO]).not.toContain(st.waitingOn && st.waitingOn.since);
    const p = V.get({ unitId: '324040', row: volvoRow(), notesEntry: {}, now: NOW, limit: 50 });
    expect(p.events.filter((e) => e.kind === 'wr_context').map((e) => e.sourceLabel)).toEqual(['AAP']);
  });
  it('a retired WR whose detail read is still pending gets no event yet (its headline would freeze without the digest)', async () => {
    require('../src/autopilot/schema').ensureSchema();
    B.buildUnit(coxRow(), { now: T_COX + H, stores: {} });
    await J.refresh({ rows: [coxRow()], now: T_COX + H, deps: { rtStore: S, aapApi: api(false), log: quiet } });
    await J.refresh({ rows: [volvoRow()], now: NOW, deps: { rtStore: S, aapApi: api(false), log: quiet } });
    B.buildUnit(volvoRow(), { now: NOW, stores: {} });
    const ep = S.episodesOf('324040')[0];
    const kinds = S.eventsOfEpisode('324040', ep.episodeId).map((e) => e.kind);
    expect(kinds).not.toContain('wr_context');
    expect(kinds).toContain('wr_handoff');
  });
});
