// tests/completion-evidence.test.js — the shared completion rule (repair timeline design §11.1, §23,
// mandatory fix MF-1, approval §28.1). Live-shape fixtures from tests/fixtures/repair-timeline/.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import * as U320170 from './fixtures/repair-timeline/u320170.js';
import * as TOWASSIGNED from './fixtures/repair-timeline/u320170-towassigned.js';
import * as U321908 from './fixtures/repair-timeline/u321908.js';
import * as U39351 from './fixtures/repair-timeline/u39351.js';
const require = createRequire(import.meta.url);
const CE = require('../src/autopilot/completion-evidence');
const FL = require('../src/autopilot/fu-ledger');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const H = 3600e3;

const notesOf = (row) => FL.parseNotes(row);
const noteMatching = (row, re) => notesOf(row).find((n) => re.test(n.text));
const check = (row, o) => CE.completionCheck(Object.assign({ row, dcEntry: null, notes: notesOf(row), now: U320170.NOW }, o || {}));
const claimFrom = (n) => ({ claimAt: n.at, claimSide: n.side, claimText: n.text });

describe('module shape', () => {
  it('has no require at all and no uppercase SQL-looking text', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/autopilot/completion-evidence.js'), 'utf8');
    expect(src).not.toMatch(/require\s*\(/);
    expect(src).not.toMatch(/\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+[A-Za-z_]/);
  });
});

describe('isTowRequestTemplate / isAskSentence', () => {
  it('the FAS tow template (full note text) is a template; a dealer completion is not', () => {
    const n = noteMatching(U320170.row(), /FAS HAS CONFIRMED/);
    expect(CE.isTowRequestTemplate(n.text)).toBe(true);
    expect(CE.isTowRequestTemplate('UNIT IS READY FOR PICK UP')).toBe(false);   // one marker only
    expect(CE.isTowRequestTemplate('The repairs are complete, the truck passed the road test and is ready for pickup.')).toBe(false);
  });
  it('asks are questions or requests to confirm; a bare "confirm" claim is not an ask', () => {
    expect(CE.isAskSentence('PLEASE CONFIRM WHETHER REPAIRS ARE COMPLETE, UNIT IS READY FOR PICKUP, OR PROVIDE A REVISED ETR IF WORK REMAINS.')).toBe(true);
    expect(CE.isAskSentence('Could you confirm the repairs are complete')).toBe(true);
    expect(CE.isAskSentence('Are the repairs complete?')).toBe(true);
    expect(CE.isAskSentence('I can confirm repairs are complete.')).toBe(false);
  });
});

describe('320170 (tow template read as repair complete)', () => {
  const row = U320170.row();
  const notes = notesOf(row);
  it('the template note -> TOW_TEMPLATE, not credible', () => {
    const tpl = noteMatching(row, /FAS HAS CONFIRMED/);
    const r = check(row, claimFrom(tpl));
    expect(r.credible).toBe(false);
    expect(r.reasons).toContain('TOW_TEMPLATE');
  });
  it('the Relay "OEM: Unit marked as repaired" comment -> TOW_PENDING and NO_ARRIVAL', () => {
    const r = check(row, { claimAt: Date.parse('2026-11-27T21:08:40.857Z'), claimSide: 'amazon', claimSource: 'relay',
      claimText: 'OEM: Unit marked as repaired and ready for pick up 11/26/26 11:02 am EST. Unit now pinging at back at site' });
    expect(r.credible).toBe(false);
    expect(r.reasons).toEqual(expect.arrayContaining(['TOW_PENDING', 'NO_ARRIVAL']));
    expect(r.reasons).not.toContain('AUTHOR_NOT_DEALER');
  });
  it('arrivalEvidence false (the only post-template text is the repost / SR acceptance); towPending true since 11/26', () => {
    expect(CE.arrivalEvidence(row, null, notes)).toBe(false);
    const tp = CE.towPending({ row, dcEntry: null, notes, now: U320170.NOW });
    expect(tp.pending).toBe(true);
    expect(tp.reasons).toEqual(expect.arrayContaining(['tow_template', 'tow_in_process']));
    expect(new Date(tp.since).toISOString().slice(0, 10)).toBe('2026-11-26');
  });
  it('a no-claim call evaluates only TOW_PENDING / NO_ARRIVAL / AT_YARD_NEVER_DEALER', () => {
    const r = check(row);
    expect(r).toEqual({ credible: false, reasons: ['TOW_PENDING', 'NO_ARRIVAL'] });
    const atYard = check(U320170.row({ rtLocation: { cls: 'AT_YARD', source: 'aap', fixAt: U320170.NOW - H, everAtDealer: false } }));
    expect(atYard.reasons).toEqual(['TOW_PENDING', 'NO_ARRIVAL', 'AT_YARD_NEVER_DEALER']);
    const stale = check(U320170.row({ rtLocation: { cls: 'AT_YARD', source: 'aap', fixAt: U320170.NOW - 30 * H } }));
    expect(stale.reasons).not.toContain('AT_YARD_NEVER_DEALER');
  });
  it('leftYardEvidence false: neither "TOW TO SHOP/DEALER … In Process" nor the template counts', () => {
    expect(CE.leftYardEvidence(row, notes)).toBe(false);
  });
});

describe('MF-1: Uptime Center tow-assignment note is not dealer evidence (u320170-towassigned)', () => {
  for (const [label, mk] of [['location "Uptime Center"', TOWASSIGNED.row], ['location "Originator: Uptime Center"', TOWASSIGNED.rowOriginator]]) {
    it(label + ': side dealer, yet arrivalEvidence false, towPending true, not credible, not in transit', () => {
      const row = mk();
      const notes = notesOf(row);
      const tow = notes.find((n) => /will be towing unit/.test(n.text));
      expect(tow.side).toBe('dealer');
      expect(tow.at).toBe(TOWASSIGNED.TOW_NOTE_AT);
      expect(CE.dealerAuthored(tow)).toBe(false);
      expect(CE.arrivalEvidence(row, null, notes)).toBe(false);
      expect(CE.towPending({ row, dcEntry: null, notes, now: TOWASSIGNED.NOW }).pending).toBe(true);
      expect(check(row).credible).toBe(false);
      expect(CE.leftYardEvidence(row, notes)).toBe(false);
    });
  }
});

describe('321908 (real dealer completion, live shape)', () => {
  const row = U321908.row();
  const notes = notesOf(row);
  const dc = U321908.decisivCase();
  it('live shape: no stage, no stage history, checkedInAt null, FAS template 11/24', () => {
    expect(row.offsiteStage).toBe('');
    expect(row.offsiteStageHistory == null || row.offsiteStageHistory === '' || row.offsiteStageHistory.length === 0).toBe(true);
    expect(dc.checkedInAt).toBe(null);
    expect(notes.some((n) => CE.isTowRequestTemplate(n.text))).toBe(true);
  });
  it('arrivalEvidence true, towPending false, completion credible (claim and no-claim)', () => {
    expect(CE.arrivalEvidence(row, dc, notes)).toBe(true);
    expect(CE.towPending({ row, dcEntry: dc, notes, now: U321908.NOW }).pending).toBe(false);
    const ready = notes.find((n) => /repairs are complete/i.test(n.text));
    expect(ready.side).toBe('dealer');
    expect(CE.completionCheck({ row, dcEntry: dc, notes, now: U321908.NOW, ...claimFrom(ready) })).toEqual({ credible: true, reasons: [] });
    expect(CE.completionCheck({ row, dcEntry: dc, notes, now: U321908.NOW }).credible).toBe(true);
  });
  it('the Uptime "Approval Requested for the estimate version 1" note alone is stage text after the tow', () => {
    const keep = notes.filter((n) => n.at <= Date.parse('2026-11-25T19:00:00Z'));
    expect(CE.arrivalEvidence(row, dc, keep)).toBe(true);
    const beforeApproval = notes.filter((n) => n.at < Date.parse('2026-11-25T19:00:00Z'));
    expect(CE.arrivalEvidence(row, dc, beforeApproval)).toBe(false);   // template + Uptime tow assignment only (MF-1)
  });
});

describe('39351 (our ask quoted as a completion)', () => {
  it('"PLEASE CONFIRM WHETHER REPAIRS ARE COMPLETE …" -> ASK', () => {
    const row = U39351.row();
    const n = noteMatching(row, /PLEASE CONFIRM WHETHER REPAIRS ARE COMPLETE/);
    const r = check(row, { claimAt: n.at, claimSide: 'dealer', claimText: n.text });
    expect(r.credible).toBe(false);
    expect(r.reasons).toEqual(['ASK']);
    expect(check(row, claimFrom(n)).reasons).toEqual(['ASK', 'AUTHOR_NOT_DEALER']);
  });
});

describe('arrival evidence and yard repairs', () => {
  const DEALER_LOC = 'TransEdge Truck Centers - Allentown';
  const afterTemplate = (text) => {
    const r = U320170.row();
    r.asistNotes = r.asistNotes.replace('--- Estimate page comments ---\n',
      '--- Estimate page comments ---\n2026-11-27 15:00 Service Writer (' + DEALER_LOC + '): Case #21510464 \u2014 ' + text + '\n');
    return r;
  };
  it('"I can confirm repairs are complete" from the dealer -> credible', () => {
    const row = afterTemplate('I can confirm repairs are complete.');
    const n = noteMatching(row, /I can confirm/);
    expect(check(row, claimFrom(n))).toEqual({ credible: true, reasons: [] });
  });
  it('a dealer note after the tow template with no stage text still counts (dealerAfterTow)', () => {
    const row = afterTemplate('Unit is in our bay, tech assigned.');
    expect(CE.arrivalEvidence(row, null, notesOf(row))).toBe(true);
  });
  it('row.decisivCheckedInAt alone counts', () => {
    const row = U320170.row({ decisivCheckedInAt: '2026-11-27T14:00:00.000Z' });
    expect(CE.arrivalEvidence(row, null, notesOf(row))).toBe(true);
    expect(check(row).credible).toBe(true);
  });
  it('an API stage Ready (with offsiteStageSince) -> credible', () => {
    const row = U320170.row({ offsiteStage: 'ready', offsiteStageSince: '2026-11-28T10:00:00-05:00' });
    expect(check(row)).toEqual({ credible: true, reasons: [] });
  });
  it('decisivCaseCache.checkedInAt, unit back at the yard -> credible', () => {
    const row = U320170.row({ rtLocation: { cls: 'AT_YARD', source: 'aap', fixAt: U320170.NOW - H, everAtDealer: false } });
    expect(CE.completionCheck({ row, dcEntry: { checkedInAt: '2026-11-27T14:00:00.000Z' }, notes: notesOf(row), now: U320170.NOW })).toEqual({ credible: true, reasons: [] });
  });
  it('an Amerit yard repair, complete and still Unavailable, stays credible (no off-site dealer)', () => {
    const row = { equipmentId: 'Y1', lifecycleState: 'Unavailable', lifecycleReason: 'Repair', vendor: 'Amerit', created: '2026-11-20T10:00:00Z',
      rtLocation: { cls: 'AT_YARD', fixAt: U320170.NOW - H } };
    expect(CE.offsiteDealer(row)).toBe(false);
    expect(CE.completionCheck({ row, dcEntry: null, notes: [], now: U320170.NOW, claimAt: U320170.NOW - 2 * H, claimSide: 'vendor', claimSource: 'relay',
      claimText: 'Repairs are completed, unit ready.' })).toEqual({ credible: true, reasons: [] });
  });
  it('WR_AFTER_CLAIM: the current WR was created after the claim', () => {
    const row = { equipmentId: 'Y2', lifecycleState: 'Unavailable', vendor: 'Amerit', created: '2026-11-26T15:45:50.489Z' };
    expect(CE.completionCheck({ row, notes: [], now: U320170.NOW, claimAt: Date.parse('2026-11-25T12:00:00Z'), claimSide: 'vendor', claimSource: 'relay',
      claimText: 'Repairs are complete.' }).reasons).toEqual(['WR_AFTER_CLAIM']);
  });
});

describe('leftYardEvidence (§28.1)', () => {
  it('IN_TRANSIT class, a left_yard transition, or a tow / Uptime pickup note', () => {
    expect(CE.leftYardEvidence(U320170.row({ rtLocation: { cls: 'IN_TRANSIT' } }), [])).toBe(true);
    expect(CE.leftYardEvidence(U320170.row({ rtLocation: { cls: 'ELSEWHERE', leftYardAt: U320170.NOW - H } }), [])).toBe(true);
    const pickup = [{ at: U320170.NOW - H, author: 'Dispatcher', location: 'Uptime Center', side: 'dealer', text: 'Unit picked up, en route to TransEdge.' }];
    expect(CE.leftYardEvidence(U320170.row(), pickup)).toBe(true);
    const future = [{ at: U320170.NOW - H, author: 'Dispatcher', location: 'Uptime Center', side: 'dealer', text: 'Unit will be picked up tomorrow.' }];
    expect(CE.leftYardEvidence(U320170.row(), future)).toBe(false);
  });
});
