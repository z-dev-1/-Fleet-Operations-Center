// tests/dealer-drivable.test.js — "Drivable?" for the DEALER WO ticket (DESIGN 9.2c, TASK "DRIVABLE? source" and refinement).
// Pure: no network. The DVIR input is a plain object (the read-only open-DVIR result).
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const D = require('../src/dealers/drivable');

const T = (s) => Date.parse(s);
const dvir = (...conds) => ({ ok: true, open: conds.map((c) => ({ condition: c })) });
const row = (o) => Object.assign({ lifecycleReason: 'Damaged-Moderate', wrCreatedAt: '2026-12-01T12:00:00Z' }, o || {});

describe('parseDrivable: NO patterns first', () => {
  it.each(['not drivable', 'non-drivable', 'un-drivable', 'undrivable', 'not currently drivable', 'cannot be driven', "can't move", 'unable to drive',
    'needs a tow', 'tow required', 'tow is needed', 'Drive-able: NO', 'Driver reports unit not drivable, needs tow'])('%s -> No', (s) => {
    expect(D.parseDrivable(s)).toBe('No');
  });
  it.each(['unit is drivable', 'driveable: yes', 'can be driven', 'able to drive', 'Unit Drive-able: YES', 'unit is drivable, slow air leak'])('%s -> Yes', (s) => {
    expect(D.parseDrivable(s)).toBe('Yes');
  });
  it('a text with both a NO and a YES statement is No; no statement is null', () => {
    expect(D.parseDrivable('was drivable yesterday but now not drivable')).toBe('No');
    expect(D.parseDrivable('slow air leak')).toBeNull();
    expect(D.parseDrivable('')).toBeNull();
    expect(D.parseDrivable(null)).toBeNull();
  });
});

describe('drivableOf: trust order', () => {
  it('open DVIR NOT_DRIVABLE -> No (dvir); all DRIVABLE -> Yes; an empty list gives no information', () => {
    expect(D.drivableOf({ dvir: dvir('DRIVABLE', 'NOT_DRIVABLE'), row: row() })).toMatchObject({ value: 'No', source: 'dvir' });
    expect(D.drivableOf({ dvir: dvir('DRIVABLE', 'DRIVABLE'), row: row() })).toMatchObject({ value: 'Yes', source: 'dvir' });
    expect(D.drivableOf({ dvir: dvir(), row: row({ lifecycleReason: 'Scheduled' }) })).toMatchObject({ value: 'Unknown', source: 'none' });
  });
  it('DVIR NOT_DRIVABLE beats an issue that says drivable', () => {
    expect(D.drivableOf({ dvir: dvir('NOT_DRIVABLE'), row: row({ issueDetails: 'unit is drivable, slow air leak' }) })).toMatchObject({ value: 'No', source: 'dvir' });
  });
  it('a failed or missing DVIR falls through without throwing', () => {
    expect(D.drivableOf({ dvir: { ok: false, error: 'AAP_DOWN' }, row: row({ issueDetails: 'unit is drivable' }) })).toMatchObject({ value: 'Yes', source: 'issue' });
    expect(D.drivableOf({ dvir: null, row: row({ issueDetails: 'not drivable' }) })).toMatchObject({ value: 'No', source: 'issue' });
    expect(() => D.drivableOf({})).not.toThrow();
    expect(() => D.drivableOf()).not.toThrow();
  });
  it('a Decisiv "Drive-able: NO" note -> No (decisiv)', () => {
    const notes = [{ text: 'Unit Drive-able: NO', at: T('2026-12-02T10:00:00Z') }];
    expect(D.drivableOf({ row: row(), notes })).toMatchObject({ value: 'No', source: 'decisiv' });
  });
  it('the newest explicit statement wins, in both directions', () => {
    const issueNo = row({ issueDetails: 'Driver reports unit not drivable, needs tow' });
    expect(D.drivableOf({ row: issueNo, notes: [{ text: 'Unit Drive-able: YES', at: T('2026-12-03T10:00:00Z') }] })).toMatchObject({ value: 'Yes', source: 'decisiv' });
    expect(D.drivableOf({ row: row({ issueDetails: 'unit is drivable' }), notes: [{ text: 'Unit Drive-able: NO', at: T('2026-12-03T10:00:00Z') }] })).toMatchObject({ value: 'No' });
    // an older note loses to the newer issue text
    expect(D.drivableOf({ row: row({ issueDetails: 'unit is drivable', wrCreatedAt: '2026-12-05T00:00:00Z' }), notes: [{ text: 'Drive-able: NO', at: T('2026-12-01T00:00:00Z') }] }))
      .toMatchObject({ value: 'Yes', source: 'issue' });
  });
  it('on equal times NO beats YES and a Decisiv note beats issue text', () => {
    const at = T('2026-12-01T12:00:00Z');
    expect(D.drivableOf({ row: row({ issueDetails: 'unit is drivable' }), notes: [{ text: 'Unit Drive-able: NO', at }] })).toMatchObject({ value: 'No', source: 'decisiv' });
  });
  it('"Driver reports unit not drivable, needs tow" -> No (issue); "unit is drivable, slow air leak" -> Yes (issue)', () => {
    expect(D.drivableOf({ row: row({ issueSummary: 'Driver reports unit not drivable, needs tow' }) })).toMatchObject({ value: 'No', source: 'issue' });
    expect(D.drivableOf({ row: row({ issueSummary: 'unit is drivable, slow air leak' }) })).toMatchObject({ value: 'Yes', source: 'issue' });
  });
  it.each(['non-drivable', 'un-drivable', 'cannot be driven', "can't move"])('"%s" is never Yes', (s) => {
    expect(D.drivableOf({ row: row({ issueDetails: s }) }).value).toBe('No');
  });
  it('"driveable: yes" -> Yes', () => {
    expect(D.drivableOf({ row: row({ issueDetails: 'driveable: yes' }) })).toMatchObject({ value: 'Yes' });
  });
  it('weak keywords say No (keyword) and never Yes; an Accident lifecycle with no explicit text is No', () => {
    expect(D.drivableOf({ row: row({ lifecycleReason: 'Accident' }) })).toMatchObject({ value: 'No', source: 'keyword' });
    expect(D.drivableOf({ row: row({ issueDetails: "truck won't start" }) })).toMatchObject({ value: 'No', source: 'keyword' });
    expect(D.drivableOf({ row: row({ lifecycleReason: 'PM due' }) })).toMatchObject({ value: 'Unknown', source: 'none' });
  });
  it('safety phrases (self-accelerating, brakes inoperative) are No (safety)', () => {
    expect(D.drivableOf({ row: row({ issueDetails: 'RPM gauge erratic and unit self-accelerating in drive and reverse' }) })).toMatchObject({ value: 'No', source: 'safety' });
    expect(D.drivableOf({ row: row({ issueDetails: 'brakes inoperative on trailer side' }) })).toMatchObject({ value: 'No', source: 'safety' });
  });
  it('no signals -> Unknown, never a default Yes', () => {
    const r = D.drivableOf({ row: row({ lifecycleReason: 'PM' }) });
    expect(r).toEqual({ value: 'Unknown', source: 'none', at: null });
  });
});

describe('drivableLabel', () => {
  it('shows the source, "Unknown – confirm", and "· you" for an override', () => {
    expect(D.drivableLabel({ value: 'No', source: 'dvir' })).toBe('No \u00B7 DVIR');
    expect(D.drivableLabel({ value: 'Yes', source: 'issue' })).toBe('Yes \u00B7 issue text');
    expect(D.drivableLabel({ value: 'No', source: 'decisiv' })).toBe('No \u00B7 Decisiv note');
    expect(D.drivableLabel({ value: 'Unknown', source: 'none' })).toBe('Unknown \u2013 confirm');
    expect(D.drivableLabel(null)).toBe('Unknown \u2013 confirm');
    expect(D.drivableLabel(null, 'Yes')).toBe('Yes \u00B7 you');
    expect(D.drivableLabel({ value: 'No', source: 'dvir' }, 'Unknown')).toBe('Unknown \u2013 confirm');
  });
});

describe('static: only the read-only DVIR call is used', () => {
  it('drivable.js and ticket-facts.js never reference the lifecycle writers', () => {
    for (const f of ['drivable.js', 'ticket-facts.js', 'ticket.js', 'at-dealer.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'dealers', f), 'utf8');
      expect(src, f).not.toMatch(/clearDvir|clearAllOpenDvirs|setLifecycleActiveWithDvir/);
    }
    const facts = fs.readFileSync(path.join(__dirname, '..', 'src', 'dealers', 'ticket-facts.js'), 'utf8');
    expect([...facts.matchAll(/aap_lifecycle_api'\)\.(\w+)/g)].map((m) => m[1])).toEqual(['getOpenDvirs']);
  });
  it('drivable.js and ticket.js have no require', () => {
    for (const f of ['drivable.js', 'ticket.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'dealers', f), 'utf8');
      expect(src.match(/require\(/g) || [], f).toEqual([]);
    }
  });
});
