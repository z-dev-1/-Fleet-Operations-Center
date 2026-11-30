// tests/deep-scan-repair-done-guard.test.js — the deep-scan "Repair done?" notifier (repair timeline
// design §11.2, mandatory fix MF-2): the Decisiv case cache is read once per run, a not-credible
// completion (320170 tow template / awaiting tow) gets no _repairDoneNotifDate, AI text that only
// quotes our ask (39351) gets none either, and 321908's real dealer completion still does.
// Stubs: tests/fixtures/jobs-deep-scan-fixture.js (no AI, network, Slack or browser call).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import * as fx from './fixtures/jobs-deep-scan-fixture.js';
import * as U320170 from './fixtures/repair-timeline/u320170.js';
import * as U39351 from './fixtures/repair-timeline/u39351.js';
import * as U321908 from './fixtures/repair-timeline/u321908.js';
const require = createRequire(import.meta.url);
fx.installStubs();
// Count store reads by key (wraps the fixture's recorder store before deep-scan loads it).
const storePath = require.resolve('../src/store');
const baseStore = require.cache[storePath].exports;
const loads = [];
require.cache[storePath].exports = { load: (k, d) => { loads.push(k); return baseStore.load(k, d); }, save: baseStore.save };
const ds = require('../src/orcha/deep-scan');
const CE = require('../src/autopilot/completion-evidence');
const FL = require('../src/autopilot/fu-ledger');

const NOW = U320170.NOW;
const TODAY = new Date(NOW).toISOString().slice(0, 10);
const AI = {
  320170: 'REPAIR_STATUS: Ready for pickup\nPRIMARY_COMPONENT: CHASSIS\nISSUE: Air bag bolt broken; unit non-driveable.\nTIMELINE:\n'
    + '11/26 - Uptime Center confirmed unit ready for pickup. Unit non-driveable; return tow coordination required.\n'
    + '11/27 - OEM confirmed unit marked ready for pickup as of 11/26. Unit pinging back at site.',
  39351: 'REPAIR_STATUS: Repair in progress\nPRIMARY_COMPONENT: CHASSIS\nISSUE: Multiple deficiencies.\nTIMELINE:\n'
    + '11/27 - Dealer found closed; Volvo Action Service to follow up 11/30.\n'
    + '11/29 - Requested confirmation whether repairs are complete and the unit is ready for pickup.',
  321908: 'REPAIR_STATUS: Ready for pickup\nPRIMARY_COMPONENT: ELECTRICAL\nISSUE: Wipers and hazards inoperative.\nTIMELINE:\n'
    + '11/27 - ETR requested from dealer. Dealer confirmed repairs complete, road test passed, and unit ready for pickup.',
};
const rows = () => [U320170.row(), U39351.row(), U321908.row()].map((r) => Object.assign(r, { asistScrapedAt: new Date(NOW - 60e3).toISOString() }));
const run = () => ds.runOrchaDeepScan(rows(), { pushData: () => {}, pushStatus: () => {}, payload: {}, force: true });

beforeEach(() => {
  fx.resetRecorders();
  loads.length = 0;
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  fx.rec.relayImpl = async (id) => AI[id] || null;
  fx.rec.enrichImpl = async () => ({ ok: false, error: 'stub' });
  fx.rec.store.set('notesStore', {});
  fx.rec.store.set('decisivCaseCache', { 21503087: U321908.decisivCase() });
});
afterEach(() => { vi.useRealTimers(); });

describe('repair-done notifier guard', () => {
  it('reads decisivCaseCache once per run; only 321908 is notified and stamped', async () => {
    await run();
    expect(loads.filter((k) => k === 'decisivCaseCache')).toHaveLength(1);
    const ns = fx.rec.store.get('notesStore');
    expect(ns['321908']._repairDoneNotifDate).toBe(TODAY);
    expect(ns['320170'] && ns['320170']._repairDoneNotifDate).toBeFalsy();
    expect(ns['39351'] && ns['39351']._repairDoneNotifDate).toBeFalsy();
    const notes = fx.rec.enqueue.flat().filter((n) => n.family === 'ready-maybe');
    expect(notes.map((n) => n.unit)).toEqual(['321908']);
  });
  it('MF-2: 39351 passes the no-claim completion check, so the sentence guard is what blocks it', () => {
    const row = U39351.row();
    expect(CE.completionCheck({ row, dcEntry: null, notes: FL.parseNotes(row), now: NOW }).credible).toBe(true);
    expect(CE.completionCheck({ row: U320170.row(), dcEntry: null, notes: FL.parseNotes(U320170.row()), now: NOW }).credible).toBe(false);
  });
  it('a 39351-shaped unit whose last line states a completion is still notified (the guard reads sentences, not units)', async () => {
    AI[39351] = AI[39351].replace('11/29 - Requested confirmation whether repairs are complete and the unit is ready for pickup.',
      '11/29 - Dealer advised repairs are complete and the unit is ready for pickup.');
    await run();
    expect(fx.rec.store.get('notesStore')['39351']._repairDoneNotifDate).toBe(TODAY);
  });
});
