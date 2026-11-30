// tests/rt-commitments.test.js — D24 flipped (§28.3): our call log "dealer asked us to check back <date>"
// is a dealer commitment with ap_fu_commitment semantics (due 17:00 local, quiet before, missed after).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import * as fx from './fixtures/repair-timeline/u39582.js';
import { freshDb, engine, rtStore as S, seedAp, ctxFor, apSnapshot } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const SRC = require('../src/repair-timeline/sources');
const B = require('../src/repair-timeline/build');

const CALL_1127 = 'Called M & K Truck Centers [phone] spoken with Mack stated Only PM B service left & parts pending to arrive, due to storm last night no power right now working on that once power on will get more details but due to that little delay, & requested to check back on  Monday 11/30.';
const DUE = new Date(2026, 10, 30, 17, 0, 0).getTime();
const DEC1 = new Date(2026, 11, 1, 12, 0, 0).getTime();

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('commit'); seedAp(fx); });

function eventsOf(unit) {
  const ep = S.episodesOf(unit)[0];
  return S.eventsOfEpisode(unit, ep.episodeId);
}

describe('d24Commitment', () => {
  it('the 39582 11/27 call-log line resolves to 11/30 17:00 local', () => {
    expect(SRC.d24Commitment(CALL_1127, new Date(2026, 10, 27, 12).getTime())).toEqual({ dueAt: DUE, ymd: '2026-11-30' });
  });
  it('the design wording with a weekday resolves forward from the comment date', () => {
    const r = SRC.d24Commitment('Spoke with the shop. Dealer asked us to check back Monday for the ETR.', new Date(2026, 10, 27, 12).getTime());
    expect(r).toEqual({ dueAt: DUE, ymd: '2026-11-30' });
  });
  it('text without a resolvable date creates no commitment; unrelated wording creates none', () => {
    expect(SRC.d24Commitment('Called dealer, spoken with Mack, requested to check back later.', Date.now())).toBe(null);
    expect(SRC.d24Commitment('Tried calling dealer they are closed today, will call tomorrow.', Date.now())).toBe(null);
    expect(SRC.d24Commitment('per shop, truck is still in shop and will need to follow up Tuesday', Date.now())).toBe(null);
  });
});

describe('39582 build', () => {
  it('on 11/29 the commitment is due 11/30 17:00, the unit is quiet and Next reads "check back 11/30 (dealer asked)"', () => {
    const before = apSnapshot();
    B.buildUnit(fx.row(), ctxFor(fx, fx.NOW));
    const cm = eventsOf(fx.UNIT).find((e) => e.kind === 'dealer_commitment' && e.source === 'relay_reported');
    expect(cm).toBeTruthy();
    expect(cm).toMatchObject({ verification: 'Reported', owner: 'dealer', actorSide: 'theirs', headline: 'M&K Dunmore asked us to check back 11/30' });
    expect(cm.evidence.due).toBe(DUE);
    const st = S.getUnitState(fx.UNIT).status;
    expect(st.next).toBe('check back 11/30 (dealer asked)');
    expect(eventsOf(fx.UNIT).some((e) => e.kind === 'commitment_missed' && /cm:rr:/.test(e.sourceRef))).toBe(false);
    expect(apSnapshot()).toBe(before);   // the timeline never writes ap_fu_commitment (or any ap_* row)
  });
  it('on 12/01 with no dealer update: commitment_missed (Calculated) and Next falls through to "get a revised ETR"', () => {
    B.buildUnit(fx.row(), ctxFor(fx, DEC1));
    const miss = eventsOf(fx.UNIT).filter((e) => e.kind === 'commitment_missed');
    expect(miss.length).toBe(1);
    expect(miss[0]).toMatchObject({ verification: 'Calculated', headline: 'Promised update 11/30 not received', at: DUE + 3 * 3600e3 });
    expect(S.getUnitState(fx.UNIT).status.next).toBe('get a revised ETR');
  });
  it('a dealer reply before dueAt keeps it quiet (no commitment_missed on 12/01)', () => {
    const r = fx.row();
    r.asistNotes = '2026-11-28 15:00 Dealer Advisor 2 (M & K Truck Centers - Dunmore, PA (Volvo)): Current Case \u2014 Still waiting on the check valve, will update when it lands.\n' + r.asistNotes;
    B.buildUnit(r, ctxFor(fx, DEC1));
    expect(eventsOf(fx.UNIT).some((e) => e.kind === 'commitment_missed' && /cm:rr:/.test(e.sourceRef.replace('calc:commitment_missed:', '')))).toBe(false);
    expect(S.getUnitState(fx.UNIT).status.next).not.toMatch(/check back/);
  });
  it('a call log without a date gives no commitment', () => {
    const r = fx.row();
    r.fullConversation = r.fullConversation.replace('requested to check back on  Monday 11/30.', 'requested to check back later.');
    B.buildUnit(r, ctxFor(fx, fx.NOW));
    expect(eventsOf(fx.UNIT).some((e) => e.kind === 'dealer_commitment' && e.source === 'relay_reported')).toBe(false);
    expect(S.getUnitState(fx.UNIT).status.next).not.toMatch(/check back/);
  });
});
