// tests/followup-templates.test.js — the follow-up templates as the followUp option of the main
// renderUpdateRequest (design §B8, NFR-7). Legacy byte-identity first, then every format line by
// line, the limits, REF rules, redaction and the final URL guard. Synthetic data only.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const RAD = require('../src/writes/relay-action-draft');

const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';
const NOW = new Date(2026, 10, 20, 12).getTime();

describe('legacy renderUpdateRequest is byte-identical to 5138e3a', () => {
  // Expected strings produced by the 5138e3a module on the same fixtures.
  const F1 = { unit: 'U1', vendor: 'V', component: 'C', lastStatus: 'In repair', lastStatusAt: NOW - 5 * 3600e3, sinceUpdateMs: 5 * 3600e3,
    etr: '2026-11-25', downtimeMs: 50 * 3600e3, unavailable: true, vendorWo: 'RO-1' };
  const F2 = { unit: 'U2', etr: '2026-11-18', etrMissed: true, partsPending: true, urgent: true };
  const E0 = { text: 'UPDATE REQUEST - <FILL: vendor> - <FILL: unit> - <FILL: component>\nLAST STATUS: <FILL: status> AS OF <FILL: as of>\nNO UPDATE IN <FILL: X HOURS Y MINUTES>. NO ETR GIVEN\nNEED: CURRENT STATUS / ETR\nREASON: <FILL: reason>\nDOWNTIME: <FILL: downtime>',
    placeholders: ['vendor', 'unit', 'component', 'status', 'as of', 'X HOURS Y MINUTES', 'reason', 'downtime'] };
  const E1 = { text: 'UPDATE REQUEST - V - U1 - C\nLAST STATUS: In repair AS OF 11/20 07:00\nNO UPDATE IN 5 HOURS 0 MINUTES.\nNEED: <FILL: need>\nREASON: UNIT DOWN\nDOWNTIME: 50 HOURS 0 MINUTES\nVENDOR WO: RO-1', placeholders: ['need'] };
  const E2 = { text: 'UPDATE REQUEST - <FILL: vendor> - U2 - <FILL: component>\nLAST STATUS: <FILL: status> AS OF <FILL: as of>\nNO UPDATE IN <FILL: X HOURS Y MINUTES>. ETR MISSED\nNEED: CURRENT STATUS / PARTS ETA\nREASON: URGENT\nDOWNTIME: <FILL: downtime>',
    placeholders: ['vendor', 'component', 'status', 'as of', 'X HOURS Y MINUTES', 'downtime'] };
  it('renderUpdateRequest(facts)', () => {
    expect(RAD.renderUpdateRequest({})).toEqual(E0);
    expect(RAD.renderUpdateRequest(F1)).toEqual(E1);
    expect(RAD.renderUpdateRequest(F2)).toEqual(E2);
  });
  it('renderUpdateRequest(facts, slots) and an absent / invalid followUp option', () => {
    expect(RAD.renderUpdateRequest(F1, { notes: 'n' })).toEqual(E1);
    expect(RAD.renderUpdateRequest(F1, {}, {})).toEqual(E1);
    expect(RAD.renderUpdateRequest(F1, {}, { followUp: { templateId: 'NOPE' } })).toEqual(E1);
    expect(RAD.renderUpdateRequest(F1, {}, { followUp: 'STATUS_CHECK' })).toEqual(E1);
    expect(RAD.renderUpdateRequest(F1, {}, { followUp: ['STATUS_CHECK'] })).toEqual(E1);
  });
});

const FACTS = {
  unit: 'U100', dealerName: 'Example Truck Center', component: 'Engine', caseNo: '21500001', ro: '55', stage: 'repair', stageLabel: 'IN REPAIR',
  stageAsOf: at(24, 9), etr: '2026-12-10', downtimeDays: 18, partsStatus: 'ordered', partNumbers: ['AB-1'], refUrl: EST_URL,
};
const fu = (templateId, extra) => Object.assign({ templateId }, extra || {});
const r = (facts, slots, f) => RAD.renderUpdateRequest(facts, slots, { followUp: f });
const lines = (facts, f, slots) => r(facts, slots || {}, f).text.split('\n');
const A = (key, text) => ({ key, text });
const REF = 'REF: CASE 21500001 \u00B7 RO 55';

describe('every format, line by line (§B8.3)', () => {
  it('UPDATE REQUEST (no ETR)', () => {
    expect(lines(Object.assign({}, FACTS, { etr: null }), fu('UPDATE_REQUEST', { asks: [A('CURRENT_STATUS', 'CURRENT REPAIR STATUS'), A('ETR', 'ETR')] }))).toEqual([
      'UPDATE REQUEST - EXAMPLE TRUCK CENTER - U100 - ENGINE', 'LAST STATUS: IN REPAIR AS OF 11/24', 'NEED:', ' 1. CURRENT REPAIR STATUS', ' 2. ETR',
      'REASON: UNIT DOWN \u00B7 DOWNTIME: 18 DAYS', REF]);
  });
  it('STATUS CHECK', () => {
    expect(lines(FACTS, fu('STATUS_CHECK', { asks: [A('ON_TRACK', 'CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR'), A('PARTS_ETA', 'PARTS ETA FOR AB-1')] }))).toEqual([
      'STATUS CHECK - EXAMPLE TRUCK CENTER - U100 - ENGINE', 'LAST STATUS: IN REPAIR, ETR 12/10 AS OF 11/24', 'NEED:',
      ' 1. CONFIRM REPAIR STILL ON TRACK FOR 12/10 ETR', ' 2. PARTS ETA FOR AB-1', 'DOWNTIME: 18 DAYS', REF]);
  });
  it('ETR CONFIRMATION', () => {
    expect(lines(Object.assign({}, FACTS, { etr: '2026-11-30' }), fu('ETR_CONFIRMATION', { asks: [A('ETR_CONFIRM', 'CONFIRM UNIT WILL BE COMPLETE BY 11/30'), A('REVISED_ETR', 'IF NOT, REVISED ETR AND REASON')] }))).toEqual([
      'ETR CONFIRMATION - EXAMPLE TRUCK CENTER - U100 - ENGINE', 'LAST STATUS: IN REPAIR, ETR 11/30 AS OF 11/24', 'NEED:',
      ' 1. CONFIRM UNIT WILL BE COMPLETE BY 11/30', ' 2. IF NOT, REVISED ETR AND REASON', 'DOWNTIME: 18 DAYS', REF]);
  });
  it('UPDATE REQUEST, revised ETR, with the repeat line', () => {
    const f = fu('UPDATE_REQUEST_REVISED', { asks: [A('REVISED_ETR', 'REVISED ETR'), A('DELAY_REASON', 'REASON FOR DELAY'), A('PARTS_ETA', 'PARTS ETA FOR AB-1')],
      repeat: { n: 2, lastAskedAt: at(27, 9) } });
    expect(lines(Object.assign({}, FACTS, { etr: '2026-11-26' }), f)).toEqual([
      'UPDATE REQUEST - EXAMPLE TRUCK CENTER - U100 - ENGINE', '2ND REQUEST - LAST ASKED 11/27', 'LAST STATUS: IN REPAIR AS OF 11/24', 'ETR 11/26 MISSED.', 'NEED:',
      ' 1. REVISED ETR', ' 2. REASON FOR DELAY', ' 3. PARTS ETA FOR AB-1', 'REASON: UNIT DOWN \u00B7 DOWNTIME: 18 DAYS', REF]);
    expect(lines(Object.assign({}, FACTS, { etr: '2026-11-26' }), Object.assign({}, f, { repeatRequestLine: false }))[1]).toBe('LAST STATUS: IN REPAIR AS OF 11/24');
  });
  it('FOLLOW-UP (Decisiv note and Relay update wording)', () => {
    const f = fu('FOLLOW_UP', { asks: [A('CURRENT_STATUS', 'CURRENT REPAIR STATUS'), A('ETR', 'ETR')], commitment: { at: at(25), dueAt: at(26, 17), source: 'decisiv' } });
    expect(lines(Object.assign({}, FACTS, { etr: null }), f)).toEqual([
      'FOLLOW-UP - EXAMPLE TRUCK CENTER - U100 - ENGINE', 'PER YOUR 11/25 NOTE, UPDATE WAS EXPECTED 11/26.', 'NEED:', ' 1. CURRENT REPAIR STATUS', ' 2. ETR',
      'REASON: UNIT DOWN \u00B7 DOWNTIME: 18 DAYS', REF]);
    f.commitment.source = 'relay';
    expect(lines(FACTS, f)[1]).toBe('PER THE 11/25 UPDATE, UPDATE WAS EXPECTED 11/26.');
  });
  it('PARTS UPDATE REQUEST', () => {
    const pf = Object.assign({}, FACTS, { partsAsOf: at(24, 9) });
    expect(lines(pf, fu('PARTS_UPDATE_REQUEST', { asks: [A('PARTS_ETA', 'PARTS ETA FOR AB-1'), A('ORDER_NUMBER', 'ORDER / PO # FOR AB-1')] }))).toEqual([
      'PARTS UPDATE REQUEST - EXAMPLE TRUCK CENTER - U100 - ENGINE', 'LAST STATUS: PARTS ORDERED AS OF 11/24', 'NEED:', ' 1. PARTS ETA FOR AB-1', ' 2. ORDER / PO # FOR AB-1',
      'REASON: UNIT DOWN \u00B7 DOWNTIME: 18 DAYS', REF]);
    expect(lines(Object.assign({}, pf, { partsStatus: 'backorder' }), fu('PARTS_UPDATE_REQUEST', { asks: [A('PARTS_ETA', 'PARTS ETA')] }))[1]).toBe('LAST STATUS: PARTS ON BACKORDER AS OF 11/24');
  });
  it('R1-LOW-1: the parts line is dated by the parts claim (partsAsOf), never the stage date', () => {
    const f = fu('PARTS_UPDATE_REQUEST', { asks: [A('PARTS_ETA', 'PARTS ETA FOR 4389554')] });
    // 321364 shape: stage read 11/18, Relay re-confirmed backorder 11/19 and 11/25.
    const shape = Object.assign({}, FACTS, { stageAsOf: at(18, 12), stageSource: 'offsite', stageDetail: 'Parts on B/O', partsStatus: 'backorder', partsAsOf: at(25, 18) });
    expect(lines(shape, f)[1]).toBe('LAST STATUS: PARTS ON BACKORDER AS OF 11/25');
    expect(lines(Object.assign({}, shape, { partsAsOf: null }), f)[1]).toBe('LAST STATUS: PARTS ON BACKORDER');
    expect(r(shape, {}, f).text).not.toMatch(/11\/18/);
  });
  it('R1-LOW-1: the stage detail is hidden only when the stage source is relay (then the stage label)', () => {
    const f = fu('UPDATE_REQUEST', { asks: [A('ETR', 'ETR')] });
    const base = Object.assign({}, FACTS, { stageDetail: 'Road Test' });
    expect(lines(Object.assign({}, base, { stageSource: 'offsite' }), f)[1]).toBe('LAST STATUS: ROAD TEST AS OF 11/24');
    expect(lines(Object.assign({}, base, { stageSource: 'both' }), f)[1]).toBe('LAST STATUS: ROAD TEST AS OF 11/24');
    expect(lines(Object.assign({}, base, { stageSource: 'relay' }), f)[1]).toBe('LAST STATUS: IN REPAIR AS OF 11/24');
    expect(lines(Object.assign({}, base, { stageSource: null }), f)[1]).toBe('LAST STATUS: ROAD TEST AS OF 11/24');
    expect(lines(base, f)[1]).toBe('LAST STATUS: ROAD TEST AS OF 11/24');
    // Source null (no stage resolved) keeps the off-site detail: the 321838 and B12263 shapes.
    const none = Object.assign({}, FACTS, { stage: null, stageLabel: null, stageAsOf: null, stageSource: null });
    expect(lines(Object.assign({}, none, { stageDetail: 'No status set by the dealer yet', etr: '2026-11-30' }),
      fu('ETR_CONFIRMATION', { asks: [A('ETR_CONFIRM', 'CONFIRM UNIT WILL BE COMPLETE BY 11/30')] }))[1]).toBe('LAST STATUS: NO STATUS SET BY THE DEALER YET, ETR 11/30');
    expect(lines(Object.assign({}, none, { stageDetail: 'In-repair' }), f)[1]).toBe('LAST STATUS: REPAIR');
    // Relay won and there is no stage label: no LAST STATUS line.
    expect(lines(Object.assign({}, base, { stageSource: 'relay', stageLabel: null }), f)[1]).toBe('NEED:');
    // The AI lastStatus slot still wins.
    expect(lines(Object.assign({}, base, { stageSource: 'relay' }), f, { lastStatus: 'In bay' })[1]).toBe('LAST STATUS: IN BAY AS OF 11/24');
  });
  it('CONFIRMATION NEEDED ignores the AI lastStatus slot (finding 14)', () => {
    const f = fu('CONFIRMATION_NEEDED', { asks: [A('CONFIRM_PARTS', 'PLEASE CONFIRM PARTS STATUS')],
      confirmAsks: [{ text: 'DECISIV SHOWS PARTS ORDERED, OUR NOTES SHOW PARTS ARRIVED (11/27)' }] });
    expect(lines(FACTS, f, { lastStatus: 'Parts arrived and installed' })).toEqual([
      'CONFIRMATION NEEDED - EXAMPLE TRUCK CENTER - U100 - ENGINE', 'DECISIV SHOWS PARTS ORDERED, OUR NOTES SHOW PARTS ARRIVED (11/27).', 'NEED:',
      ' 1. PLEASE CONFIRM PARTS STATUS', 'DOWNTIME: 18 DAYS', REF]);
  });
  it('OFFSITE UPDATE stays the existing renderOffsiteUpdate', () => {
    expect(RAD.renderOffsiteUpdate({ unit: 'U1', vendor: 'V', component: 'C' }, {}).text.split('\n')[0]).toBe('OFFSITE - V - U1 - C - EST <FILL: est status> AS OF <FILL: as of>');
  });
  it('UPDATE REQUEST line 1 is exactly one alternative and never contains "|"', () => {
    for (const a of [A('CURRENT_STATUS', 'CURRENT REPAIR STATUS'), A('DIAGNOSIS', 'DIAGNOSIS FINDINGS'), A('REPAIR_START', 'REPAIR START DATE (PARTS ARRIVED 11/24)')]) {
      const t = lines(FACTS, fu('UPDATE_REQUEST', { asks: [a, A('ETR', 'ETR')] }));
      expect(t[3]).toBe(' 1. ' + a.text);
      expect(t.join('\n')).not.toContain('|');
    }
  });
});

describe('limits and hygiene', () => {
  const five = [A('ETR', 'ETR'), A('PARTS_ETA', 'PARTS ETA'), A('PART_NUMBERS', 'PART NUMBER(S)'), A('ORDER_NUMBER', 'ORDER / PO #'), A('PM_DOT', 'ADD DUE PM/DOT INSPECTION TO RO')];
  it('at most maxAsks (3) numbered asks; maxAsks 5 allowed; drop removes asks only', () => {
    expect(lines(FACTS, fu('UPDATE_REQUEST', { asks: five })).filter((l) => /^ \d\. /.test(l))).toHaveLength(3);
    expect(lines(FACTS, fu('UPDATE_REQUEST', { asks: five, maxAsks: 5 })).filter((l) => /^ \d\. /.test(l))).toHaveLength(5);
    const d = lines(FACTS, fu('UPDATE_REQUEST', { asks: five }), { drop: ['ETR', 'NOT_A_KEY'] }).filter((l) => /^ \d\. /.test(l));
    expect(d).toEqual([' 1. PARTS ETA', ' 2. PART NUMBER(S)', ' 3. ORDER / PO #']);
  });
  it('<= 10 lines: the NOTE goes first, then the repeat line; <= DRAFT_MAX', () => {
    const f = fu('CONFIRMATION_NEEDED', { asks: five, maxAsks: 5, repeat: { n: 3, lastAskedAt: at(26) },
      confirmAsks: [{ text: 'DECISIV SHOWS IN REPAIR, OUR NOTES SHOW READY (11/27)' }, { text: 'DECISIV SHOWS ETR 12/10, OUR NOTES SHOW ETR 12/04 (11/27)' }] });
    const t = lines(FACTS, f, { note: 'Please confirm today' });
    expect(t.length).toBeLessThanOrEqual(10);
    expect(t.some((l) => /^NOTE:/.test(l))).toBe(false);
    expect(RAD.DRAFT_MAX).toBe(2000);
    expect(r(Object.assign({}, FACTS, { component: 'X'.repeat(3000) }), {}, fu('STATUS_CHECK', { asks: five })).text.length).toBeLessThanOrEqual(RAD.DRAFT_MAX);
  });
  it('empty facts: no UNKNOWN, no <FILL, no empty label', () => {
    const t = r({}, {}, fu('STATUS_CHECK', { asks: [A('ON_TRACK', 'CONFIRM REPAIR STILL ON TRACK')] })).text;
    expect(t).toBe('STATUS CHECK\nNEED:\n 1. CONFIRM REPAIR STILL ON TRACK');
    expect(t).not.toMatch(/UNKNOWN|<FILL/);
    expect(t.split('\n').filter((l) => l !== 'NEED:' && /: *$/.test(l))).toEqual([]);
  });
  it('REF: CASE or the Decisiv URL, never both; linksBlock false -> no REF', () => {
    const withCase = r(FACTS, {}, fu('STATUS_CHECK')).text;
    expect(withCase).toContain(REF);
    expect(withCase).not.toContain('https://');
    expect(r(Object.assign({}, FACTS, { caseNo: null }), {}, fu('STATUS_CHECK')).text).toMatch(/^REF: https:\/\/volvopg\.asist\.decisiv\.net\/fleet\/estimates\/900100 \u00B7 RO 55$/m);
    expect(r(FACTS, {}, fu('STATUS_CHECK', { linksBlock: false })).text).not.toMatch(/^REF:/m);
  });
  it('refMode relay: URL + RO; refMode proposal: DTNA CASE / CASE / SR URL', () => {
    expect(r(FACTS, {}, fu('STATUS_CHECK', { refMode: 'relay' })).text).toMatch(/^REF: https:\/\/volvopg\.asist\.decisiv\.net\/fleet\/estimates\/900100 \u00B7 RO 55$/m);
    expect(r(Object.assign({}, FACTS, { dtnaCaseNo: '1234567' }), {}, fu('STATUS_CHECK', { refMode: 'proposal' })).text).toMatch(/^REF: DTNA CASE 1234567 \u00B7 RO 55$/m);
    expect(r(FACTS, {}, fu('STATUS_CHECK', { refMode: 'proposal' })).text).toContain(REF);
    const sr = 'https://pssmfleet.decisiv.net/fleet/service_requests/4455';
    expect(r(Object.assign({}, FACTS, { caseNo: null, refUrl: sr, ro: null }), {}, fu('STATUS_CHECK', { refMode: 'proposal' })).text).toMatch(new RegExp('^REF: ' + sr + '$', 'm'));
  });
  it('no amazon / AAP / Relay URL: a non-decisiv refUrl is dropped, URLs in slots are stripped', () => {
    const t = r(Object.assign({}, FACTS, { caseNo: null, refUrl: 'https://relay.amazon.com/wr/1' }), { lastStatus: 'see https://aap.example.com/x', note: 'https://relay.amazon.com/x' }, fu('STATUS_CHECK')).text;
    expect(t).not.toMatch(/https?:\/\/(?![^\s/]*\.decisiv\.net\/)/i);
    expect(t).toMatch(/^REF: RO 55$/m);
  });
  it('$, email and phone are absent after slot cleanup', () => {
    const t = r(FACTS, { lastStatus: 'Pat Example quoted $1,200.00, call 555-123-4567', note: 'email pat@example.com' }, fu('STATUS_CHECK', { asks: [A('ON_TRACK', 'CONFIRM REPAIR STILL ON TRACK')] }), ).text;
    expect(t).not.toMatch(/\$|@|555-123-4567/);
  });
  it('the NOTE: call attempts replace the AI note; an AI note repeating an ask is dropped', () => {
    const f = fu('STATUS_CHECK', { asks: [A('ON_TRACK', 'CONFIRM REPAIR STILL ON TRACK')], escalate: true });
    expect(r(Object.assign({}, FACTS, { callAttempts: 2 }), { note: 'please reply' }, f).text).toContain('NOTE: WE CALLED 2 TIMES WITHOUT AN ANSWER.');
    expect(r(Object.assign({}, FACTS, { callAttempts: 1 }), {}, f).text).toContain('NOTE: WE CALLED 1 TIME WITHOUT AN ANSWER.');
    expect(r(FACTS, { note: 'Please confirm repair still on track' }, f).text).not.toMatch(/^NOTE:/m);
    expect(r(FACTS, { note: 'Thanks for the help' }, f).text).toMatch(/^NOTE: THANKS FOR THE HELP$/m);
  });
  it('formatDays grammar: 1 DAY / N DAYS', () => {
    expect(RAD.formatDays(1)).toBe('1 DAY');
    expect(RAD.formatDays(0)).toBe('0 DAYS');
    expect(RAD.formatDays(12)).toBe('12 DAYS');
    expect(r(Object.assign({}, FACTS, { downtimeDays: 1 }), {}, fu('STATUS_CHECK')).text).toMatch(/^DOWNTIME: 1 DAY$/m);
  });
  it('an ask citing part AB_12+3 survives validation; an invalid ask is dropped', () => {
    const t = r(FACTS, {}, fu('PARTS_UPDATE_REQUEST', { asks: [A('PARTS_ETA', 'PARTS ETA FOR AB_12+3'), A('BAD', 'see <script>'), { key: 'x', text: 'lower key' }] })).text;
    expect(t).toContain(' 1. PARTS ETA FOR AB_12+3');
    expect(t).not.toMatch(/script| 2\. /);
  });
  it('TITLES are constants for every template id', () => {
    expect(Object.keys(RAD.TITLES)).toEqual(expect.arrayContaining(RAD.FU_TEMPLATE_IDS.concat(['OFFSITE_UPDATE', 'JUSTME_QUESTION', 'COMPLETE_FLAG'])));
    expect(Object.isFrozen(RAD.TITLES)).toBe(true);
  });
});
