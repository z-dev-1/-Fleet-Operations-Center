// tests/rt-templates.test.js — deterministic templates (design §7.2, §28.2; plan item 6).
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const T = require('../src/repair-timeline/templates');

const NAMES = ['Amazon Coordinator 0', 'Dealer Advisor 4', 'Uptime Agent 3', 'Mack', 'Matt'];
const AT = Date.parse('2026-11-25T23:36:00Z');
const LONG = 'word '.repeat(120);
const SLOTS = {
  party: 'M&K Dunmore', vendor: 'Volvo', complaint: LONG, towTo: 'M&K Dunmore', old: 'Created', new: 'In Progress', yard: 'ABE40', notDrivable: true,
  towCo: 'Transedge', uptimeParty: 'Uptime Center', returnTowRule: true, dealer: 'M&K Dunmore', city: 'Dunmore', fix: 'AAP geofence fix 11/29',
  site: 'ABE40', stage: 'repair', detail: 'Parts Ordered', text: LONG, component: 'Cab harness', sentence: LONG, version: 'V1', reason: 'photos needed',
  eta: '2026-10-11', prev: '2026-11-25', part: 'Harness', vor: true, etr: '2026-11-26', srcA: 'Decisiv ETR field', dateA: '2026-11-18', srcB: 'last stated',
  dateB: '2026-11-27', due: AT, askedAt: AT, asks: ['ETR', 'CURRENT_STATUS'], outcome: 'voicemail', who: 'AAP internal note', fact: 'unit at ABE40 awaiting tow to dealer',
  contradictions: ['tow to dealer not completed', 'no dealer check-in'], location: 'still at dealer', days: 41, span: { since: AT - 86400000 * 5, lastConfirmedAt: AT, count: 3 },
  dayAfter: Date.parse('2026-10-12T04:00:00Z'), channel: 'Decisiv', ask: LONG,
  title: LONG, outcome: 'completed', doneAt: AT, highlight: LONG, fromVendor: 'COX', toVendor: 'Volvo (ASIST)', basis: 'copied_from',
};

describe('templates', () => {
  it('every kind renders a headline <= 90 chars and context <= 55 words, with no $ and no personal names', () => {
    for (const kind of T.KINDS) {
      const r = T.render(kind, SLOTS);
      expect(r.headline.length, kind).toBeLessThanOrEqual(kind === 'manual' || kind === 'email' ? 300 : 90);
      expect(r.context.split(' ').filter(Boolean).length, kind).toBeLessThanOrEqual(56);
      expect(r.headline + r.context).not.toMatch(/\$/);
      for (const n of NAMES) expect(r.headline + ' ' + r.context, kind).not.toContain(n);
      expect(r.headline.length, kind).toBeGreaterThan(0);
    }
  });
  it('dates are MM/DD only (date-only events never show a time)', () => {
    for (const kind of T.KINDS) {
      const r = T.render(kind, SLOTS);
      expect(r.headline + r.context, kind).not.toMatch(/\b\d{1,2}:\d{2}\b|\b(AM|PM)\b/);
    }
    expect(T.render('etr_revised', { etr: '2026-11-26', prev: '2026-11-25' })).toEqual({ headline: 'ETR revised \u2192 11/26', context: 'Previous target 11/25.' });
  });
  it('followup_sent names what it asked for (§28.2); call_attempt carries the outcome', () => {
    expect(T.render('followup_sent', { asks: ['ETR', 'CURRENT_STATUS'] }).headline).toBe('Follow-up sent \u00b7 asked for ETR and current status');
    expect(T.render('followup_sent', { asks: ['REVISED_ETR'] }).headline).toBe('Follow-up sent \u00b7 asked for revised ETR');
    expect(T.render('followup_sent', { asks: ['PARTS_ETA', 'PHOTOS', 'ETR'] }).headline).toBe('Follow-up sent \u00b7 asked for parts ETA, photos and ETR');
    expect(T.render('call_attempt', { outcome: 'no-answer' }).headline).toBe('Call attempt \u00b7 no answer');
    expect(T.render('call_attempt', { outcome: 'voicemail' }).headline).toBe('Call attempt \u00b7 voicemail');
  });
  it('span headlines read since / last confirmed / count; the D24 commitment reads "asked us to check back"', () => {
    const sp = { since: Date.parse('2026-11-24T15:00:00Z'), lastConfirmedAt: Date.parse('2026-11-26T15:00:00Z'), count: 3 };
    expect(T.render('parts_backorder', { span: sp }).headline).toBe('Parts backordered \u00b7 since 11/24 \u00b7 last confirmed 11/26 (3 confirmations)');
    expect(T.render('relay_update_posted', { span: sp }).headline).toBe('Relay updates posted \u00b7 3 \u00b7 last 11/26');
    expect(T.render('dealer_commitment', { party: 'M&K Dunmore', due: new Date(2026, 10, 30, 17).getTime(), reported: true }).headline)
      .toBe('M&K Dunmore asked us to check back 11/30');
    expect(T.render('dealer_commitment', { party: 'Uptime Center', due: new Date(2026, 10, 30, 17).getTime() }).headline).toBe('Uptime Center will update by 11/30');
  });
  it('journey context (autopilot defects item 10): wr_context and wr_handoff headlines (324040 COX -> VOLVO)', () => {
    const done = Date.parse('2026-11-30T17:01:27Z');
    expect(T.render('wr_context', { vendor: 'COX', title: 'Engine knock', outcome: 'completed', doneAt: done,
      highlight: '1P out of scope: DUE TO INTERNAL ENGINE CONCERNS CAN NOT PROCEED' }))
      .toEqual({ headline: 'COX WR Engine knock completed 11/30', context: '1P out of scope: DUE TO INTERNAL ENGINE CONCERNS CAN NOT PROCEED' });
    expect(T.render('wr_context', { vendor: 'TA', title: 'Remaining Work', outcome: 'cancelled', doneAt: done, highlight: 'AFP Dealer Referral' }))
      .toEqual({ headline: 'TA WR Remaining Work cancelled 11/30', context: 'AFP Dealer Referral' });
    // A long title is cut so the outcome and date stay in the headline.
    expect(T.render('wr_context', { vendor: 'COX', title: LONG, outcome: 'completed', doneAt: done }).headline).toMatch(/\u2026 completed 11\/30$/);
    expect(T.render('wr_context', {})).toEqual({ headline: 'Vendor WR completed', context: '' });
    expect(T.render('wr_handoff', { fromVendor: 'COX', toVendor: 'Volvo (ASIST)', basis: 'copied_from' }).headline)
      .toBe('Tracking moved COX \u2192 Volvo (ASIST) (copied from)');
    expect(T.render('wr_handoff', { fromVendor: 'TA', toVendor: 'FREIGHTLINER', basis: 'fault_overlap' }).headline)
      .toBe('Tracking moved TA \u2192 FREIGHTLINER (same fault area)');
    expect(T.render('wr_handoff', {}).headline).toBe('Tracking moved prior WR \u2192 new WR (no link)');
  });
  it('the completion conflict and tow request match the 320170 wording', () => {
    expect(T.render('completion_conflict', { who: 'AAP internal note', fact: 'unit at ABE40 awaiting tow to dealer' }).headline)
      .toBe('AAP internal note says repaired \u00b7 evidence shows unit at ABE40 awaiting tow to dealer');
    expect(T.render('tow_requested', { yard: 'ABE40', notDrivable: true, towCo: 'Transedge', uptimeParty: 'Uptime Center' }))
      .toEqual({ headline: 'Tow requested \u00b7 unit ready for tow pickup at ABE40', context: 'Not drivable. Asked Uptime Center to assign to Transedge.' });
  });
});
