// tests/rt-build-stage-superseded.test.js
// F4 (data-validation audit, 320170): the timeline header said 'Repair complete'
// while the unit was Arrival · Yard (Waiting) at a NEW estimate. statusOf
// (src/repair-timeline/build.js) took the first repair_complete in the episode
// ahead of row.offsiteStage. A completion must only own the header when no
// later offsite lifecycle signal supersedes it.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const B = require('../src/repair-timeline/build');

const H = 3600 * 1000;
const T0 = Date.parse('2026-11-25T12:00:00Z');
const T1 = T0 + 48 * H;
const T2 = T1 + 24 * H;
const NOW = T2 + 3 * H;

const done = (at) => ({ kind: 'repair_complete', at, source: 'decisiv', sourceRef: 'rc:' + at, actorSide: 'theirs', slots: { party: 'Dealer' }, evidence: {} });
const stage = (at, st, detail) => ({ kind: 'stage_changed', at, source: 'decisiv', sourceRef: 'st:' + st + ':' + at, actorSide: 'theirs', slots: { stage: st, detail: detail || '' }, evidence: {} });
const arrived = (at) => ({ kind: 'arrived_dealer', at, source: 'location', sourceRef: 'loc:arrived_dealer:' + at, actorSide: 'system', slots: {}, evidence: {} });

function status(row, events) {
  return B.statusOf({
    row: Object.assign({ equipmentId: '320170' }, row),
    ep: { episodeId: 'ep-1', openedAt: T0, openedBasis: 'wr_created' },
    events, now: NOW,
    col: { towPending: { pending: false }, notes: [] },
    open: [], waiting: null, lastOurs: null, canon: null,
  });
}

describe('statusOf: an older repair_complete does not own the header', () => {
  it('(a) repair_complete T1, then stage arrival · Yard (Waiting) at T2 -> the later state', () => {
    const s = status({ offsiteStage: 'arrival', offsiteStageDetail: 'Yard (Waiting)', offsiteStageSince: new Date(T2).toISOString() },
      [done(T1), stage(T2, 'arrival', 'Yard (Waiting)')]);
    expect(s.stage).not.toBe('Repair complete');
    expect(s.stage).toBe('Arrival \u00b7 Yard (Waiting)');
    expect(s.topLine).not.toContain('Repair complete');
    expect(s.completion).toMatchObject({ at: T1 });   // the completion field itself is kept
  });
  it('(a2) the row stage alone (no stage_changed event) also supersedes', () => {
    const s = status({ offsiteStage: 'arrival', offsiteStageDetail: 'Yard (Waiting)', offsiteStageSince: new Date(T2).toISOString() }, [done(T1)]);
    expect(s.stage).toBe('Arrival \u00b7 Yard (Waiting)');
  });
  it('(b) repair_complete T1 with the row stage since T0 < T1 -> Repair complete', () => {
    const s = status({ offsiteStage: 'arrival', offsiteStageDetail: 'Yard (Waiting)', offsiteStageSince: new Date(T0).toISOString() }, [done(T1)]);
    expect(s.stage).toBe('Repair complete');
    expect(s.stageSince).toBe(T1);
  });
  it('(c) repair_complete T1, then stage ready at T2 -> Repair complete', () => {
    const s = status({ offsiteStage: 'ready', offsiteStageSince: new Date(T2).toISOString() }, [done(T1), stage(T2, 'ready', 'Complete')]);
    expect(s.stage).toBe('Repair complete');
  });
  it('(d) repair_complete T1, then arrived_dealer T2, no offsiteStage -> not Repair complete', () => {
    const s = status({}, [done(T1), arrived(T2)]);
    expect(s.stage).not.toBe('Repair complete');
  });
  it('a genuine completion with no offsite stage stays Repair complete', () => {
    const s = status({}, [stage(T0, 'repair', 'In Progress'), done(T1)]);
    expect(s.stage).toBe('Repair complete');
  });
});
