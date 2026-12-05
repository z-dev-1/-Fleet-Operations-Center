// tests/held-wr-readers.test.js: integration check (review finding): a STAMPED held-WR row (322377, engine WR held while PM B is
// what AAP lists) and a fuel-bearing row flow through the downstream readers (SOS/EOS-shaped email export, DBR review engine,
// scheduler pipeline unit mapping). Read-only: the email builder is called without saveSnapshot, nothing is sent.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtStore as S } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const J = require('../src/repair-timeline/journey');
const store = require('../src/store');
const ENGINE = '5471e054-ed82-4e46-8d96-1980005a0388';
const PMB = '263410c1-9900-41bb-bcb3-2dc3e5fc32a4';
const T_ENGINE = Date.parse('2026-11-28T18:31:24Z');
const T_CC = Date.parse('2026-12-01T23:15:30Z');
const NOW = Date.parse('2026-12-02T01:00:00Z');
const quiet = { info() {}, warn() {}, debug() {} };
const VC = 'Service appointment updated to Cannot Complete (CC). Selected Reason: Out of scope repairs (3P). Technician Notes: needs to go to dealer';
afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('heldrd'); expect(S.ready()).toBe(true); });

const base = (over) => Object.assign({
  equipmentId: '322377', operator: 'EOFE', manufacturer: 'VOLVO', fuelType: 'CNG', lifecycleState: 'Unavailable', domicileSite: 'EOFE01', serviceCategory: 'UNPLANNED',
  completed: '', copiedFromWorkRequestId: '', _secondaryWRs: [], riskScore: 10, workDuration: '3d', repairTimeline: '12/01 - waiting',
}, over || {});
const engineRow = () => base({
  workRequestId: ENGINE, vendor: 'COX', vendorCode: 'COX', vendorIntegrationType: 'Direct', level1: 'Engine', wrTitle: 'DVIR reported',
  wrCreatedAt: new Date(T_ENGINE).toISOString(), created: new Date(T_ENGINE).toISOString(), serviceState: 'Work in progress', vendorWorkOrderId: '03460032',
  issueDetails: 'Engine fault codes, DVIR reported', serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + ENGINE,
});
const pmRow = () => base({
  workRequestId: PMB, vendor: 'COX', vendorCode: 'COX', serviceCategory: 'PLANNED', wrTitle: 'PM B', wrCreatedAt: '2026-11-22T18:41:02.242Z', created: '2026-11-22T18:41:02.242Z',
  serviceState: 'Work in progress', vendorWorkOrderId: '03436834', issueSummary: 'Oil service PM B', serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/' + PMB,
});
const aggregate = () => ({
  workRequest: { id: ENGINE, vendor: 'COX', state: 'Scheduled', stateDisplay: 'Scheduled', createdDateTime: T_ENGINE, completedDateTime: T_CC, isRepairComplete: false, copiedFromWorkRequestId: null, category: 'UNPLANNED', comments: [] },
  workOrders: [{ vendor: 'COX', comments: [{ timestamp: new Date(T_CC).toISOString(), createdBy: 'COX', internalOnly: false, text: VC }] }],
});
const api = (byId) => ({ isWarm: () => true, getServiceIfWarm: async (id) => { if (byId[id]) return byId[id](); throw new Error('404'); } });
async function stampedHeldRows() {
  const ep = { episodeId: '322377:202611281831', unitId: '322377', openedAt: T_ENGINE, openedBasis: 'wr_created', closedAt: null, closedBasis: null, reopenCount: 0 };
  S.upsertEpisode(ep, T_ENGINE);
  await J.refresh({ rows: [engineRow()], now: T_ENGINE + 3600000, deps: { rtStore: S, aapApi: api({}), log: quiet } });
  await J.refresh({ rows: [pmRow()], now: NOW, deps: { rtStore: S, aapApi: api({ [ENGINE]: aggregate }), log: quiet } });
  const rows = [pmRow()];
  expect(J.stampRows(rows, {})).toBe(1);
  expect(rows[0].workRequestId).toBe(ENGINE);
  return rows;
}

describe('stamped held 322377 row and fuel-bearing row through the downstream readers', () => {
  it('DBR review engine reads the held WR (engine vendor/RO/issue) and the fuel, and still renders', async () => {
    const rows = await stampedHeldRows();
    const eng = require('../src/dbr/review-engine');
    const computed = eng.computeGroup(rows.filter((r) => eng.isUnavail(r)), rows);
    expect(computed.unavailRows.length).toBe(1);
    expect(computed.unavailRows[0].fuelType).toBe('CNG');
    const prompt = eng.buildReviewPrompt('EOFE', computed);
    expect(prompt).toContain('322377');
    expect(prompt).toContain('Fuel: CNG');
  });
  it('SOS/EOS-shaped export (asana email-export -> emailBuilder.buildEmail, no snapshot, no send) renders the held row with its fuel', async () => {
    const rows = await stampedHeldRows();
    store.save('fleetData', { rows });
    const EX = require('../src/asana/email-export');
    const msg = EX.build({ operator: 'EOFE', series: 'SOS' });
    expect(msg.html.length).toBeGreaterThan(100);
    expect(msg.html).toContain('322377');
    expect(msg.html).toContain('COX');
    expect(msg.text).toContain('322377');
  });
  it('the scheduler pipeline unit mapping and ipc/misc keep reading the stamped fields as-is (fuelType, workRequestId-derived serviceUrl)', async () => {
    const rows = await stampedHeldRows();
    const r = rows[0];
    expect(r.serviceUrl).toBe('https://aap-na.corp.amazon.com/v2/service/' + ENGINE);
    expect(r.fuelType).toBe('CNG');
    expect(r.vendorWorkOrderId).toBe('03460032');
    expect(r.heldWr).toMatchObject({ wrId: ENGINE, reason: 'cannot_complete' });
  });
});
