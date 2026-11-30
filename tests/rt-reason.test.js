// tests/rt-reason.test.js — "Reason is not working" fix (design §4): reasonOf / workDoneOf in
// renderer/src/js/views/repair-timeline-logic.js.
import { describe, it, expect } from 'vitest';
import { reasonOf, workDoneOf, cleanCodes, CAUSE_ENUM_RE, REASON_FOR_REPAIR_STEP } from '../renderer/src/js/views/repair-timeline-logic.js';

describe('reasonOf (design §4)', () => {
  it('a free-text vendor cause wins, labelled (vendor), L<n>: prefixes stripped and enums dropped', () => {
    expect(reasonOf({ cause: 'L1: Damage; L2: Chafed harness behind cab' })).toEqual({ text: 'Chafed harness behind cab', label: 'vendor' });
  });

  it('an enum-only cause falls through (live "L1: Damage; L2: Damage" and "UNKNOWN")', () => {
    expect(reasonOf({ cause: 'L1: Damage; L2: Damage', level2: 'Brakes' })).toEqual({ text: 'Brakes', label: 'category' });
    expect(reasonOf({ cause: 'UNKNOWN', level1: 'Body' })).toEqual({ text: 'Body', label: 'category' });
    expect(cleanCodes('L1: Wear and tear; Other; n/a', CAUSE_ENUM_RE)).toEqual([]);
  });

  it('step 1b (work request reason) is off by default: the FEAT-003 probe found no free-text reasonForRepair', () => {
    expect(REASON_FOR_REPAIR_STEP).toBe(false);
    const u = { reasonForRepair: 'Driver reports air leak at rear axle', issueDetails: 'Air leak at the rear axle reported' };
    expect(reasonOf(u).label).toBe('work request');
  });

  it('with step 1b enabled, free text shows as (work request reason) before the dealer diagnosis; enum-only or missing falls through', () => {
    const on = { reasonForRepairStep: true };
    expect(reasonOf({ reasonForRepair: 'Air leak at rear axle' }, { reason: 'Cab harness replacement' }, on))
      .toEqual({ text: 'Air leak at rear axle', label: 'work request reason' });
    expect(reasonOf({ reasonForRepair: 'Breakdown; Other' }, { reason: 'Cab harness replacement' }, on).label).toBe('dealer');
    expect(reasonOf({}, { reason: 'Cab harness replacement' }, on).label).toBe('dealer');
  });

  it('the dealer diagnosis from the payload wins over the WR complaint', () => {
    const u = { issueDetails: 'Unit will not start, cab lights flicker', savedPrimaryComponent: 'ELECTRICAL' };
    expect(reasonOf(u, { reason: 'Cab harness replacement' })).toEqual({ text: 'Cab harness replacement', label: 'dealer' });
    expect(reasonOf(u, null)).toEqual({ text: 'Unit will not start, cab lights flicker', label: 'work request' });
  });

  it('a URL-only complaint is skipped (39582: issueDetails is the Decisiv service-request URL) and the summary is used', () => {
    const u = { issueDetails: 'https://volvopg.asist.decisiv.net/service_requests/965937', savedPrimaryComponent: 'ELECTRICAL',
      issueSummary: 'Cab harness failure requiring replacement; unit non-operational. More text.\nTIMELINE: 11/29 - x' };
    expect(reasonOf(u)).toEqual({ text: 'ELECTRICAL \u00b7 Cab harness failure requiring replacement; unit non-operational.', label: 'summary' });
  });

  it('a complaint needs 3 words and 8 characters after the URL is removed; long ones are clipped to 160', () => {
    expect(reasonOf({ issueDetails: 'see https://x.example/a', level1: 'Body' }).label).toBe('category');
    const long = 'word '.repeat(60).trim();
    const r = reasonOf({ issueDetails: long });
    expect(r.label).toBe('work request');
    expect(r.text.length).toBeLessThanOrEqual(160);
  });

  it('(category) comes before Unknown (320170: level2 "Air Bags and Interior Safety Equipment")', () => {
    expect(reasonOf({ level1: 'Body', level2: 'Air Bags and Interior Safety Equipment' })).toEqual({ text: 'Air Bags and Interior Safety Equipment', label: 'category' });
    expect(reasonOf({})).toEqual({ text: 'Unknown', label: '' });
  });
});

describe('workDoneOf (design §4)', () => {
  it('correction enums are filtered out; Work Done is omitted when nothing is left', () => {
    expect(workDoneOf({ correction: 'L1: Replace with new' })).toBe('');
    expect(workDoneOf({ correction: 'L1: Replaced; L2: Repaired; Tested' })).toBe('');
    expect(workDoneOf({ correction: 'L1: Replace with new; L2: Replaced cab harness and reprogrammed VECU' })).toBe('Replaced cab harness and reprogrammed VECU');
    expect(workDoneOf({})).toBe('');
  });
});
