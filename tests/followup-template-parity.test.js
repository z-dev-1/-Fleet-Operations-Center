// tests/followup-template-parity.test.js — the two follow-up template branches are twins:
// main renderUpdateRequest(facts, slots, { followUp }) and renderer renderFollowUpText
// (renderDecisivUpdateRequest's followUp branch) give identical text for 12 fixtures x every
// template x refMode (design §B8.5). Synthetic data only.
process.env.TZ = 'America/New_York';
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'module';
vi.mock('../renderer/src/js/components/modal.js', () => ({ default: { show() {}, close() {}, isOpen: () => false } }));
const ra = await import('../renderer/src/js/views/relay-actions.js');
const require = createRequire(import.meta.url);
const RAD = require('../src/writes/relay-action-draft');

const at = (d, h = 10) => new Date(2026, 10, d, h).getTime();
const EST = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';
const A = (key, text) => ({ key, text });
const BASE = { unit: 'U100', dealerName: 'Example Truck Center', component: 'Engine', caseNo: '21500001', ro: '55', stage: 'repair', stageLabel: 'IN REPAIR',
  stageAsOf: at(24, 9), etr: '2026-12-10', downtimeDays: 18, partsStatus: 'ordered', partNumbers: ['AB-1'], refUrl: EST };
const FIXTURES = [
  [BASE, {}, {}],
  [Object.assign({}, BASE, { etr: null, caseNo: null }), {}, {}],
  [Object.assign({}, BASE, { etr: '2026-11-26', callAttempts: 2 }), {}, { escalate: true }],
  [Object.assign({}, BASE, { dtnaCaseNo: '1234567' }), { lastStatus: 'Waiting on parts from supplier' }, {}],
  [{}, {}, {}],
  [Object.assign({}, BASE, { refUrl: 'https://relay.amazon.com/x', caseNo: null }), { note: 'see https://aap.example.com' }, {}],
  [Object.assign({}, BASE, { stageSource: 'offsite', stageDetail: 'Pat Example - Example Truck (Service Advisor) parts ordered $400' }), { note: 'Call 555-123-4567 please' }, {}],
  [Object.assign({}, BASE, { downtimeDays: 1, partsStatus: 'backorder' }), { drop: ['ETR'] }, { repeat: { n: 3, lastAskedAt: at(26) } }],
  [Object.assign({}, BASE, { downtimeDays: null, ro: null }), { lastStatus: 'X'.repeat(200) }, { repeat: { n: 5, lastAskedAt: at(25) }, repeatRequestLine: false }],
  [Object.assign({}, BASE, { component: 'Y'.repeat(2500) }), {}, { maxAsks: 5 }],
  [Object.assign({}, BASE, { refUrl: 'https://pssmfleet.decisiv.net/fleet/service_requests/1', caseNo: null }), { note: 'Thanks' }, { linksBlock: false }],
  [Object.assign({}, BASE, { caseNo: 'not-a-number', dtnaCaseNo: 'abc' }), { lastStatus: 'In bay' }, { maxAsks: 9 }],
  // R1-LOW-1: 321364 shape (stage read 11/18, Relay re-confirmed backorder 11/25), then Relay / both / undated parts.
  [Object.assign({}, BASE, { stageAsOf: at(18, 12), stageSource: 'offsite', stageDetail: 'Parts on B/O', partsStatus: 'backorder', partsAsOf: at(25, 18) }), {}, {}],
  [Object.assign({}, BASE, { stageSource: 'relay', stageDetail: 'Road Test', partsAsOf: at(26, 9) }), {}, {}],
  [Object.assign({}, BASE, { stageSource: 'both', stageDetail: 'Road Test', partsAsOf: null }), {}, {}],
  // Source null (no stage resolved): 321838 and B12263 shapes keep the off-site detail.
  [Object.assign({}, BASE, { stage: null, stageLabel: null, stageAsOf: null, stageSource: null, stageDetail: 'No status set by the dealer yet', etr: '2026-11-30' }), {}, {}],
  [Object.assign({}, BASE, { stage: null, stageLabel: null, stageAsOf: null, stageSource: null, stageDetail: 'In-repair', partsStatus: null }), {}, {}],
];
const ASKS = [A('REVISED_ETR', 'REVISED ETR'), A('ETR', 'ETR'), A('PARTS_ETA', 'PARTS ETA FOR AB_12+3'), A('ORDER_NUMBER', 'ORDER / PO # FOR AB-1'), A('PM_DOT', 'ADD DUE PM/DOT INSPECTION TO RO')];
const EXTRA = {
  asks: ASKS,
  confirmAsks: [{ text: 'DECISIV SHOWS PARTS ORDERED, OUR NOTES SHOW PARTS ARRIVED (11/27)' }, { text: 'DECISIV SHOWS ETR 12/10, OUR NOTES SHOW ETR 12/04 (11/27)' }],
  commitment: { at: at(25), dueAt: at(26, 17), source: 'decisiv' },
};

describe('main vs renderer follow-up branch', () => {
  it('TITLES deep-equals FOLLOW_UP_TITLES; the template id lists match', () => {
    expect(RAD.TITLES).toEqual(ra.FOLLOW_UP_TITLES);
    expect(RAD.FU_TEMPLATE_IDS).toEqual(ra.FOLLOW_UP_TEMPLATE_IDS);
  });
  let n = 0;
  for (const [i, [facts, slots, extra]] of FIXTURES.entries()) {
    for (const id of RAD.FU_TEMPLATE_IDS) {
      for (const refMode of ['dealer', 'relay', 'proposal', 'dtna']) {
        n++;
        it('fixture ' + i + ' ' + id + ' ' + refMode, () => {
          const opts = Object.assign({}, EXTRA, extra, { refMode });
          const main = RAD.renderUpdateRequest(facts, slots, { followUp: Object.assign({ templateId: id }, opts) }).text;
          const rend = ra.renderFollowUpText(id, facts, slots, opts);
          expect(rend).toBe(main);
          expect(main.length).toBeGreaterThan(0);
        });
      }
    }
  }
  it('covers 17 fixtures x 9 templates x 4 refModes', () => { expect(n).toBe(17 * 9 * 4); });
  it('FEAT-4 item 7: ARRIVAL_DIAG_ETA is a twin in both renderers; with arrival facts both print the same lines, without them none', () => {
    expect(RAD.FU_TEMPLATE_IDS).toContain('ARRIVAL_DIAG_ETA');
    expect(RAD.TITLES.ARRIVAL_DIAG_ETA).toBe('ARRIVAL - DIAGNOSIS ETA');
    const arrivedAt = new Date(2026, 10, 27, 14, 5).getTime();
    const af = { unit: 'U100', dealerName: 'Example Truck Center', dealerCity: 'Avon', dealerState: 'MA', component: 'Engine', caseNo: '21500001', ro: '55',
      arrivedAt, complaint: 'Engine / Check engine light', wrId: 'abc12345-0000-1111-2222-333344445555', downtimeDays: 3, refUrl: EST };
    const asks = [A('DIAGNOSIS', 'DIAGNOSIS ETA'), A('ESTIMATE_ETA', 'DIAGNOSTIC ESTIMATE')];
    for (const refMode of ['relay', 'dealer', 'dtna', 'proposal']) {
      const main = RAD.renderUpdateRequest(af, {}, { followUp: { templateId: 'ARRIVAL_DIAG_ETA', asks, refMode } }).text;
      expect(ra.renderFollowUpText('ARRIVAL_DIAG_ETA', af, {}, { asks, refMode })).toBe(main);
    }
    const lines = RAD.renderUpdateRequest(af, {}, { followUp: { templateId: 'ARRIVAL_DIAG_ETA', asks, refMode: 'dealer' } }).text.split('\n');
    expect(lines).toEqual(['ARRIVAL - DIAGNOSIS ETA - EXAMPLE TRUCK CENTER - U100 - ENGINE', 'UNIT ARRIVED 11/27 2:05 PM PER GPS', 'DEALER LOCATION: AVON, MA',
      'COMPLAINT: ENGINE / CHECK ENGINE LIGHT', 'WR: ABC12345-0000-1111-2222-333344445555', 'NEED:', ' 1. DIAGNOSIS ETA', ' 2. DIAGNOSTIC ESTIMATE',
      'DOWNTIME: 3 DAYS', 'REF: CASE 21500001 \u00B7 RO 55']);
    expect(RAD.renderUpdateRequest({}, {}, { followUp: { templateId: 'ARRIVAL_DIAG_ETA' } }).text).toBe('ARRIVAL - DIAGNOSIS ETA');
    expect(ra.renderFollowUpText('ARRIVAL_DIAG_ETA', {}, {}, {})).toBe('ARRIVAL - DIAGNOSIS ETA');
  });
  it('FEAT-3 item 6: TOW_CHECK is a twin in both renderers; with tow facts both print the same tow line, without them none', () => {
    expect(RAD.FU_TEMPLATE_IDS).toContain('TOW_CHECK');
    expect(RAD.TITLES.TOW_CHECK).toBe('TOW CHECK');
    const created = new Date(2026, 10, 27, 14, 5).getTime();
    const tf = { unit: 'U321908', towWrId: 'w-tow', towFrom: 'ABE40', towTo: 'MIMY01', towDirection: 'yard-to-yard', towCreatedAt: created, towHours: 25, downtimeDays: 3 };
    const asks = [A('CURRENT_STATUS', 'PLEASE CONFIRM TOW ETA / PICKUP STATUS')];
    for (const refMode of ['relay', 'dealer']) {
      const main = RAD.renderUpdateRequest(tf, {}, { followUp: { templateId: 'TOW_CHECK', asks, refMode, escalate: true } }).text;
      expect(ra.renderFollowUpText('TOW_CHECK', tf, {}, { asks, refMode, escalate: true })).toBe(main);
      expect(main.split('\n')).toEqual(['TOW CHECK - U321908', 'TOW U321908 ABE40 \u2192 MIMY01 (YARD-TO-YARD): WR CREATED 11/27 2:05 PM, 25 H AGO, NO PICKUP/COMPLETION SEEN',
        'NEED:', ' 1. PLEASE CONFIRM TOW ETA / PICKUP STATUS', 'DOWNTIME: 3 DAYS']);
    }
    expect(ra.towLine(tf)).toBe(RAD.towLine(tf));
    expect(RAD.towLine({ unit: 'U1', towDirection: 'to-dealer' })).toBe('TOW U1 ? \u2192 ? (to-dealer): NO PICKUP/COMPLETION SEEN');
    expect(RAD.towLine({})).toBe(null);
    expect(ra.towLine(null)).toBe(null);
    expect(RAD.renderUpdateRequest({}, {}, { followUp: { templateId: 'TOW_CHECK' } }).text).toBe('TOW CHECK');
  });
  it('refMode dtna: both twins print the DTNA case number (never a URL) and the RO', () => {
    const f = Object.assign({}, BASE, { dtnaCaseNo: '15739936' });
    const asks = [A('ETR', 'ETR')];
    const main = RAD.renderUpdateRequest(f, {}, { followUp: { templateId: 'UPDATE_REQUEST', asks, refMode: 'dtna' } }).text;
    expect(ra.renderFollowUpText('UPDATE_REQUEST', f, {}, { asks, refMode: 'dtna' })).toBe(main);
    expect(main.split('\n').pop()).toBe('REF: DTNA CASE 15739936 \u00B7 RO 55');
    expect(main).not.toMatch(/http/);
    expect(RAD.renderUpdateRequest(BASE, {}, { followUp: { templateId: 'UPDATE_REQUEST', asks, refMode: 'dtna' } }).text.split('\n').pop()).toBe('REF: RO 55');
  });
  it('R1-LOW-1: both twins date the 321364 parts line by the parts claim and hide the stage detail only for a relay stage', () => {
    const asks = [A('PARTS_ETA', 'PARTS ETA FOR 4389554')];
    for (const fn of [(id, f, o) => RAD.renderUpdateRequest(f, {}, { followUp: Object.assign({ templateId: id }, o) }).text, (id, f, o) => ra.renderFollowUpText(id, f, {}, o)]) {
      expect(fn('PARTS_UPDATE_REQUEST', FIXTURES[12][0], { asks }).split('\n')[1]).toBe('LAST STATUS: PARTS ON BACKORDER AS OF 11/25');
      expect(fn('UPDATE_REQUEST', FIXTURES[13][0], { asks }).split('\n')[1]).toBe('LAST STATUS: IN REPAIR AS OF 11/24');
      expect(fn('UPDATE_REQUEST', FIXTURES[14][0], { asks }).split('\n')[1]).toBe('LAST STATUS: ROAD TEST AS OF 11/24');
      expect(fn('PARTS_UPDATE_REQUEST', FIXTURES[14][0], { asks }).split('\n')[1]).toBe('LAST STATUS: PARTS ORDERED');
      expect(fn('ETR_CONFIRMATION', FIXTURES[15][0], { asks }).split('\n')[1]).toBe('LAST STATUS: NO STATUS SET BY THE DEALER YET, ETR 11/30');
      expect(fn('UPDATE_REQUEST', FIXTURES[16][0], { asks }).split('\n')[1]).toBe('LAST STATUS: REPAIR');
    }
  });
  it('repair timeline §16: both twins title an arrival dealer note UNIT ARRIVED and print the same arrival line', () => {
    const asks = [A('CURRENT_STATUS', 'CONFIRM CHECK-IN'), A('DIAGNOSIS', 'DIAGNOSIS ETA')];
    for (const [i, [facts, slots]] of FIXTURES.entries()) {
      const opts = { asks, refMode: 'dealer', arrival: true };
      const main = RAD.renderUpdateRequest(facts, slots, { followUp: Object.assign({ templateId: 'STATUS_CHECK' }, opts) }).text;
      expect(ra.renderFollowUpText('STATUS_CHECK', facts, slots, opts), 'fixture ' + i).toBe(main);
      expect(main.split('\n')[0].startsWith('UNIT ARRIVED'), 'fixture ' + i).toBe(true);
      const plain = RAD.renderUpdateRequest(facts, slots, { followUp: { templateId: 'STATUS_CHECK', asks, refMode: 'dealer' } }).text;
      expect(main.split('\n').slice(1)).toEqual(plain.split('\n').slice(1));
      expect(plain.split('\n')[0].startsWith('STATUS CHECK')).toBe(true);
    }
    expect(RAD.ARRIVAL_TITLE).toBe(ra.ARRIVAL_TITLE);
    for (const t of [new Date(2026, 10, 27, 14, 5).getTime(), new Date(2026, 10, 27, 0, 7).getTime(), new Date(2026, 10, 27, 12, 0).getTime()]) {
      expect(ra.arrivalLine(t)).toBe(RAD.arrivalLine(t));
    }
    expect(RAD.arrivalLine(new Date(2026, 10, 27, 14, 5).getTime())).toBe('UNIT ARRIVED 11/27 2:05 PM PER GPS');
    expect(RAD.arrivalLine(new Date(2026, 10, 27, 0, 7).getTime())).toBe('UNIT ARRIVED 11/27 12:07 AM PER GPS');
    expect(RAD.arrivalLine(null)).toBe(null);
    const f = { unit: 'U100', vendor: 'Example Truck Center', component: 'Engine', estStatus: 'APPROVED', lastStatusAt: new Date(2026, 10, 27, 9).getTime(), etr: '2026-12-01', downtimeMs: 3 * 86400e3 };
    const legacy = RAD.renderOffsiteUpdate(f, { notes: 'IN REPAIR', next: 'ROAD TEST' }).text;
    const withArr = RAD.renderOffsiteUpdate(f, { notes: 'IN REPAIR', next: 'ROAD TEST' }, { followUp: { arrivedAt: new Date(2026, 10, 27, 14, 5).getTime() } }).text;
    expect(withArr).toBe(ra.withArrivalLine(legacy, new Date(2026, 10, 27, 14, 5).getTime()));
    expect(withArr.split('\n')[1]).toBe('UNIT ARRIVED 11/27 2:05 PM PER GPS');
    expect(ra.withArrivalLine(legacy, null)).toBe(legacy);
  });
});
