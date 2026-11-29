// tests/followup-timing.test.js — business days and the ETR-aware timing rule (design §B7.1,
// §B7.2). 11/28/2026 is a Saturday.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const T = require('../src/autopilot/fu-timing');

const H = 3600e3;
const at = (d, h = 12, m = 0, mo = 10) => new Date(2026, mo, d, h, m).getTime();
const SAT = at(28);

describe('businessDaysSince / addBusinessDays', () => {
  it('Thu->Sat 2, Fri->Sat 1, Fri->Sun 1, Fri->Mon 1, Fri->Tue 2', () => {
    expect(new Date(SAT).getDay()).toBe(6);
    expect(T.businessDaysSince(at(26), SAT)).toBe(2);
    expect(T.businessDaysSince(at(27), SAT)).toBe(1);
    expect(T.businessDaysSince(at(27), at(29))).toBe(1);
    expect(T.businessDaysSince(at(27), at(30))).toBe(1);
    expect(T.businessDaysSince(at(27), at(1, 12, 0, 11))).toBe(2);
  });
  it('calendar mode counts every day', () => {
    expect(T.businessDaysSince(at(27), at(30), { businessDays: false })).toBe(3);
    expect(T.localYmd(T.addBusinessDays(at(27), 1, { businessDays: false }))).toBe('2026-11-28');
  });
  it('addBusinessDays skips the weekend and lands on local midnight', () => {
    expect(T.localYmd(T.addBusinessDays(at(27), 1))).toBe('2026-11-30');
    expect(T.localYmd(T.addBusinessDays(at(25), 5))).toBe('2026-12-02');
    expect(new Date(T.addBusinessDays(at(25, 15), 1)).getHours()).toBe(0);
  });
});

describe('etrTiming (user examples, Sat 11/28)', () => {
  const t = (o) => T.etrTiming(Object.assign({ now: SAT }, o));
  it('ETR 11/30 -> ETR_CONFIRMATION', () => {
    expect(t({ etrYmd: '2026-11-30', lastDealerAt: at(27) })).toMatchObject({ template: 'ETR_CONFIRMATION' });
  });
  it('ETR 12/10, last dealer update Thu 11/26 -> STATUS_CHECK', () => {
    expect(t({ etrYmd: '2026-12-10', lastDealerAt: at(26) })).toMatchObject({ template: 'STATUS_CHECK' });
  });
  it('ETR 12/10, last dealer update Fri 11/27 -> watch FAR_ETR_QUIET with revisitAt Tue 12/01', () => {
    const r = t({ etrYmd: '2026-12-10', lastDealerAt: at(27) });
    expect(r).toMatchObject({ kind: 'watch', reason: 'FAR_ETR_QUIET' });
    expect(T.localYmd(r.revisitAt)).toBe('2026-12-01');
  });
  it('ETR passed -> UPDATE_REQUEST_REVISED; ETR equals today -> ETR_CONFIRMATION', () => {
    expect(t({ etrYmd: '2026-11-26', lastDealerAt: at(27) }).template).toBe('UPDATE_REQUEST_REVISED');
    expect(t({ etrYmd: '2026-11-28', lastDealerAt: at(27) }).template).toBe('ETR_CONFIRMATION');
  });
  it('no ETR: fresh -> watch DEALER_FRESH; stale -> UPDATE_REQUEST; null lastDealerAt counts as stale', () => {
    const fresh = t({ lastDealerAt: SAT - 2 * H });
    expect(fresh).toMatchObject({ kind: 'watch', reason: 'DEALER_FRESH', revisitAt: SAT + 22 * H });
    expect(t({ lastDealerAt: SAT - 30 * H }).template).toBe('UPDATE_REQUEST');
    expect(t({ lastDealerAt: null }).template).toBe('UPDATE_REQUEST');
    expect(t({ lastDealerAt: null, contentTemplate: 'PARTS_UPDATE_REQUEST' }).template).toBe('PARTS_UPDATE_REQUEST');
  });
  it('the later of the last dealer update and our last ask starts the check-in count', () => {
    expect(t({ etrYmd: '2026-12-10', lastDealerAt: at(26), lastAskAt: at(27) }).reason).toBe('FAR_ETR_QUIET');
  });
});

describe('rule 5b risk signals (ETR 12/10, last update Fri 11/27)', () => {
  const t = (o) => T.etrTiming(Object.assign({ now: SAT, etrYmd: '2026-12-10', lastDealerAt: at(27) }, o));
  it('parts ordered without an ETA -> PARTS_UPDATE_REQUEST', () => {
    expect(t({ partsRisk: true }).template).toBe('PARTS_UPDATE_REQUEST');
  });
  it('parts on backorder with an ETA (no parts risk) -> FAR_ETR_QUIET', () => {
    expect(t({ partsRisk: false }).reason).toBe('FAR_ETR_QUIET');
  });
  it('etcSlipCount 1 -> STATUS_CHECK', () => {
    expect(t({ etcSlipCount: 1 }).template).toBe('STATUS_CHECK');
  });
  it('stage unchanged since Fri 11/20 (6 business days) -> STATUS_CHECK; since Tue 11/24 (4) -> FAR_ETR_QUIET', () => {
    expect(T.businessDaysSince(at(20), SAT)).toBe(6);
    expect(t({ stageAsOf: at(20) }).template).toBe('STATUS_CHECK');
    expect(t({ stageAsOf: at(24) }).reason).toBe('FAR_ETR_QUIET');
  });
});

describe('commitment hold (rev 5)', () => {
  const C = { at: at(24, 10), dueAt: at(26, 17) };
  const t = (o) => T.etrTiming(Object.assign({ now: at(26, 9), commitment: C, lastDealerAt: at(24, 10) }, o));
  it('ETR 11/25 passed after the commitment -> UPDATE_REQUEST_REVISED', () => {
    expect(t({ etrYmd: '2026-11-25' }).template).toBe('UPDATE_REQUEST_REVISED');
  });
  it('ETR 11/23 passed before the commitment -> watch COMMITMENT_PENDING until due + grace', () => {
    expect(t({ etrYmd: '2026-11-23' })).toMatchObject({ kind: 'watch', reason: 'COMMITMENT_PENDING', revisitAt: at(26, 20) });
  });
  it('far ETR and 2 business days without an update -> watch COMMITMENT_PENDING', () => {
    expect(t({ etrYmd: '2026-12-10', lastDealerAt: at(20) }).reason).toBe('COMMITMENT_PENDING');
  });
  it('conflict + active commitment -> CONFIRMATION_NEEDED; ETR within 1 business day -> ETR_CONFIRMATION', () => {
    expect(t({ etrYmd: '2026-12-10', conflict: true }).template).toBe('CONFIRMATION_NEEDED');
    expect(t({ etrYmd: '2026-11-27' }).template).toBe('ETR_CONFIRMATION');
  });
  it('after due + grace with no update -> FOLLOW_UP (overrides the 2-day check-in)', () => {
    expect(t({ now: at(26, 20, 1), etrYmd: '2026-12-10' }).template).toBe('FOLLOW_UP');
    expect(t({ now: at(26, 19, 59), etrYmd: '2026-12-10' }).reason).toBe('COMMITMENT_PENDING');
  });
});
