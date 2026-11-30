// tests/offsite-truth.test.js — the off-site source-of-truth resolver (design §B4, MF-5):
// field rule O/R/U/RU with the 4 h close threshold, per-fact echoes, confirm asks, approval.
// Synthetic units, dealers and people only.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const OT = require('../src/autopilot/offsite-truth');
const X = require('../src/repair-intel/wo-extract');
const RAD = require('../src/writes/relay-action-draft');
import * as U320170 from './fixtures/repair-timeline/u320170.js';

const H = 3600e3;
const at = (d, h, m = 0) => new Date(2026, 10, d, h, m).getTime();   // November 2026, local
const iso = (ms) => new Date(ms).toISOString();
const NOW = at(28, 12);
const EP = { startMs: at(10, 8) };
const off = (o) => Object.assign({ id: 'o' + Math.random(), source: 'decisiv', side: 'dealer', via: 'note' }, o);
const rel = (o) => Object.assign({ id: 'r' + Math.random(), source: 'relaygarage/vendor', side: 'vendor', via: 'comment' }, o);
const etr = (ymd, t, o) => Object.assign({ kind: 'etcMention', etcKind: 'repairCompletion', value: ymd, at: iso(t) }, o);
const parts = (v, t, o) => Object.assign({ kind: 'partStatus', value: v, at: iso(t) }, o);
function mkRow(offFacts, relFacts, extra) {
  return Object.assign({
    equipmentId: 'U100', workRequestId: 'wr-1', created: iso(EP.startMs), lifecycleState: 'Unavailable',
    offsiteFacts: { facts: offFacts || [], events: [] }, relayFacts: { facts: relFacts || [], events: [] },
  }, extra || {});
}
const resolve = (row, o = {}) => OT.resolveOffsiteTruth(Object.assign({ row, now: NOW, episode: EP }, o));
// An Amazon-side Relay comment (fullConversation line + its relayFacts event) for the echo rule.
function withComment(row, t, text, author = 'fasuser1') {
  const d = new Date(t);
  row.fullConversation = (row.fullConversation ? row.fullConversation + '\n' : '') + (d.getMonth() + 1) + '/' + d.getDate() + ' - ' + author + ': ' + text;
  row.relayFacts.events.push({ at: iso(t), author, side: 'amazon', role: null, internal: false, via: 'comment' });
  return row;
}

describe('field rule (O / R / U / RU)', () => {
  it('off-site only and Relay only', () => {
    expect(resolve(mkRow([off(parts('ordered', at(25, 9)))], [])).fields.parts).toMatchObject({ value: 'ordered', source: 'offsite' });
    expect(resolve(mkRow([], [rel(parts('arrived', at(25, 9)))])).fields.parts).toMatchObject({ value: 'arrived', source: 'relay' });
  });
  it('Relay 6 h newer than Decisiv wins (AC14) and records the override', () => {
    const r = resolve(mkRow([off(parts('ordered', at(25, 9)))], [rel(parts('arrived', at(25, 15)))]));
    expect(r.fields.parts).toMatchObject({ value: 'arrived', source: 'relay', conflict: false });
    expect(r.overrides).toEqual([{ field: 'parts', from: 'offsite', to: 'relay' }]);
  });
  it('off-site newer wins', () => {
    const r = resolve(mkRow([off(parts('backorder', at(25, 15)))], [rel(parts('arrived', at(25, 9)))]));
    expect(r.fields.parts).toMatchObject({ value: 'backorder', source: 'offsite' });
  });
  it('within 4 h: equal -> both; different -> conflict with the exact confirm text', () => {
    expect(resolve(mkRow([off(parts('ordered', at(25, 9)))], [rel(parts('ordered', at(25, 11)))])).fields.parts.source).toBe('both');
    const r = resolve(mkRow([off(parts('ordered', at(27, 9)))], [rel(parts('arrived', at(27, 11)))]));
    expect(r.fields.parts).toMatchObject({ value: null, conflict: true });
    expect(r.confirmAsks).toHaveLength(1);
    expect(r.confirmAsks[0].text).toBe('DECISIV SHOWS PARTS ORDERED, OUR NOTES SHOW PARTS ARRIVED (11/27)');
  });
  it('cfg absent -> 4 h threshold; cfg.closeThresholdHours 8 turns a 6 h gap into a conflict', () => {
    const row = mkRow([off(parts('ordered', at(25, 9)))], [rel(parts('arrived', at(25, 15)))]);
    expect(OT.CLOSE_MS).toBe(4 * H);
    expect(resolve(row).fields.parts.source).toBe('relay');
    expect(resolve(row, { cfg: { closeThresholdHours: 8 } }).fields.parts.conflict).toBe(true);
  });
  it('an Amazon-side Decisiv fact newer than everything changes nothing', () => {
    const base = mkRow([off(parts('ordered', at(25, 9)))], []);
    const amz = mkRow([off(parts('ordered', at(25, 9))), off(parts('arrived', at(26, 9), { side: 'amazon' }))], []);
    expect(resolve(amz).fields).toEqual(resolve(base).fields);
  });
  it('real extractDecisivNotes on our rendered CONFIRMATION NEEDED text keeps conflict: true', () => {
    const row = mkRow([off(parts('ordered', at(27, 9)))], [rel(parts('arrived', at(27, 11)))]);
    const r1 = resolve(row);
    const text = RAD.renderUpdateRequest({ unit: 'U100', dealerName: 'EXAMPLE TRUCK' }, {}, {
      followUp: { templateId: 'CONFIRMATION_NEEDED', confirmAsks: r1.confirmAsks, asks: [{ key: 'CONFIRM_PARTS', text: 'PLEASE CONFIRM PARTS STATUS' }] },
    }).text;
    const blk = X.extractDecisivNotes([{ id: 1, created_at: iso(at(27, 13)), from: { name: 'Sam Coordinator', location: 'Amazon Logistics', groupId: -2 }, message: text }],
      { now: NOW, wrCreatedAt: iso(EP.startMs) });
    expect(blk.facts.length).toBeGreaterThan(0);
    expect(blk.facts.every((f) => f.side === 'amazon')).toBe(true);
    row.offsiteFacts.facts.push(...blk.facts);
    expect(resolve(row).fields.parts.conflict).toBe(true);
  });
  it('OEM-side ETR fact counts; DTNA dealer partStatus counts; email and notes facts are ignored', () => {
    expect(resolve(mkRow([off(etr('2026-12-04', at(26, 9), { side: 'oem' }))], [])).fields.etr).toMatchObject({ value: '2026-12-04', source: 'offsite' });
    expect(resolve(mkRow([off(parts('backorder', at(26, 9), { source: 'dtna' }))], [])).fields.parts).toMatchObject({ value: 'backorder', source: 'offsite' });
    const ign = mkRow([off(parts('arrived', at(26, 9), { source: 'email', side: 'amazon' })), off(parts('arrived', at(26, 9), { source: 'notes', side: 'amazon' }))], []);
    expect(resolve(ign).fields.parts.value).toBe(null);
  });
  it('decisivCase.etr is dated by a matching dealer fact, else undated; an undated portal ETR vs a different Relay ETR -> conflict', () => {
    const dated = resolve(mkRow([off(etr('2026-12-04', at(26, 9)))], []), { decisivCase: { etr: '2026-12-04' } });
    expect(dated.fields.etr).toMatchObject({ value: '2026-12-04', at: at(26, 9) });
    const undated = resolve(mkRow([], []), { decisivCase: { etr: '2026-12-04' } });
    expect(undated.fields.etr).toMatchObject({ value: '2026-12-04', source: 'offsite', at: null });
    const vs = resolve(mkRow([], [rel(etr('2026-12-09', at(26, 9)))]), { decisivCase: { etr: '2026-12-04' } });
    expect(vs.fields.etr.conflict).toBe(true);
    expect(vs.confirmAsks[0].text).toBe('DECISIV SHOWS ETR 12/04, OUR NOTES SHOW ETR 12/09 (11/26)');
  });
  it('repairStatus-only ready is undated; actualCompletionDateTime (marker met) never becomes the ETR', () => {
    expect(resolve(mkRow([], []), { decisivCase: { repairStatus: 'Repair Completed' } }).fields.stage).toMatchObject({ value: 'ready', at: null });
    const met = { kind: 'etcMention', etcKind: 'repairCompletion', marker: 'met', value: '2026-11-26', at: iso(at(26, 9)), source: 'relay', side: 'system', via: 'structured' };
    expect(resolve(mkRow([], [met])).fields.etr.value).toBe(null);
  });
  it('Relay met 6 h newer than Decisiv repair -> stage ready, source relay; within 4 h -> REPAIR STATUS conflict', () => {
    const metC = (t) => rel({ kind: 'etcMention', marker: 'met', chain: 'repairCompletion', value: null, at: iso(t) });
    const r = resolve(mkRow([], [metC(at(26, 16))], { offsiteStage: 'repair', offsiteStageSince: iso(at(26, 9)) }));
    expect(r.fields.stage).toMatchObject({ value: 'ready', source: 'relay' });
    const c = resolve(mkRow([], [metC(at(26, 11))], { offsiteStage: 'repair', offsiteStageSince: iso(at(26, 9)) }));
    expect(c.fields.stage.conflict).toBe(true);
    expect(c.confirmAsks[0].text).toBe('DECISIV SHOWS IN REPAIR, OUR NOTES SHOW READY (11/26)');
  });
  it('sync times never change results', () => {
    const row = mkRow([off(parts('ordered', at(25, 9)))], [rel(parts('arrived', at(25, 15)))]);
    const a = resolve(row, { decisivCase: { etr: '2026-12-04' } });
    const row2 = Object.assign({}, row, { asistScrapedAt: iso(NOW), _stageReadAt: iso(NOW), extractedAt: iso(NOW) });
    const b = resolve(row2, { decisivCase: { etr: '2026-12-04', scrapedAt: iso(NOW), updatedAt: iso(NOW) } });
    expect(b).toEqual(a);
  });
  it('prior-episode facts are ignored (episode prior, or dated before WR start - 3 d)', () => {
    const r = resolve(mkRow([off(parts('arrived', at(26, 9), { episode: 'prior' })), off(parts('ordered', at(2, 9)))], []));
    expect(r.fields.parts.value).toBe(null);
  });
  it('row.repairEtc: decisiv source alone -> undated off-site ETR; relay source with an off-site claim -> ignored; alone -> relay', () => {
    expect(resolve(mkRow([], [], { repairEtc: '2026-12-03', repairEtcSource: 'decisiv' })).fields.etr).toMatchObject({ value: '2026-12-03', source: 'offsite', at: null });
    expect(resolve(mkRow([off(etr('2026-12-05', at(26, 9)))], [], { repairEtc: '2026-12-03', repairEtcSource: 'relay' })).fields.etr.value).toBe('2026-12-05');
    expect(resolve(mkRow([], [], { repairEtc: '2026-12-03T00:00:00', repairEtcSource: 'relaygarage' })).fields.etr).toMatchObject({ value: '2026-12-03', source: 'relay' });
  });
});

describe('echoes (rev 5 a-g)', () => {
  const portal = () => mkRow([off(etr('2026-12-01', at(26, 9)))], []);
  it('(a) an Amazon OFFSITE comment repeating the portal ETR 6 h later is an echo', () => {
    const row = withComment(portal(), at(26, 15), 'OFFSITE - EXAMPLE TRUCK - U100 - ENGINE - EST APPROVED AS OF 11/26 | ETR: 12/01');
    row.relayFacts.facts.push(etr('2026-12-01', at(26, 15), { source: 'relaygarage/fas', side: 'amazon', via: 'comment' }));
    const r = resolve(row);
    expect(r.fields.etr).toMatchObject({ value: '2026-12-01', source: 'offsite' });
    expect(r.overrides).toEqual([]);
    expect(r.lastRelayClaimAt).toBe(null);
  });
  it('(b) the same comment with a different ETR 6 h later is a claim; (c) 2 h later a conflict', () => {
    const row = withComment(portal(), at(26, 15), 'OFFSITE - EXAMPLE TRUCK - U100 - ENGINE | ETR: 12/04');
    row.relayFacts.facts.push(etr('2026-12-04', at(26, 15), { source: 'relaygarage/fas', side: 'amazon', via: 'comment' }));
    const r = resolve(row);
    expect(r.fields.etr).toMatchObject({ value: '2026-12-04', source: 'relay' });
    expect(r.overrides).toHaveLength(1);
    expect(r.lastRelayClaimAt).toBe(at(26, 15));
    const row2 = withComment(portal(), at(26, 11), 'OFFSITE - EXAMPLE TRUCK - U100 - ENGINE | ETR: 12/04');
    row2.relayFacts.facts.push(etr('2026-12-04', at(26, 11), { source: 'relaygarage/fas', side: 'amazon', via: 'comment' }));
    const c = resolve(row2);
    expect(c.fields.etr.conflict).toBe(true);
    expect(c.confirmAsks).toHaveLength(1);
  });
  it('a non-template Amazon "Per dealer" comment 6 h newer overrides (never an echo candidate)', () => {
    const row = withComment(mkRow([off(parts('ordered', at(26, 9)))], []), at(26, 15), 'Per Example Truck 11/26: parts arrived');
    row.relayFacts.facts.push(parts('arrived', at(26, 15), { source: 'relaygarage/fas', side: 'amazon', via: 'comment' }));
    expect(resolve(row).fields.parts).toMatchObject({ value: 'arrived', source: 'relay' });
  });
  it('(d) one OFFSITE comment repeats the stage and changes the ETR -> stage echo, ETR claim', () => {
    const row = withComment(mkRow([off(etr('2026-12-01', at(26, 9)))], [], { offsiteStage: 'ready', offsiteStageSince: iso(at(26, 9)) }),
      at(26, 15), 'OFFSITE - EXAMPLE TRUCK - U100 - repairs are complete | ETR: 12/04');
    row.relayFacts.facts.push(
      { kind: 'etcMention', marker: 'met', chain: 'repairCompletion', value: null, at: iso(at(26, 15)), source: 'relaygarage/fas', side: 'amazon', via: 'comment' },
      etr('2026-12-04', at(26, 15), { source: 'relaygarage/fas', side: 'amazon', via: 'comment' }));
    const r = resolve(row);
    expect(r.fields.stage).toMatchObject({ value: 'ready', source: 'offsite' });
    expect(r.fields.etr).toMatchObject({ value: '2026-12-04', source: 'relay' });
  });
  it('(e) an OFFSITE comment written with the 10:00 portal value stays an echo after the 12:00 portal change', () => {
    const row = withComment(mkRow([off(etr('2026-12-01', at(26, 10))), off(etr('2026-12-03', at(26, 12)))], []), at(26, 10), 'OFFSITE - X - U100 | ETR: 12/01');
    row.relayFacts.facts.push(etr('2026-12-01', at(26, 10), { source: 'relaygarage/fas', side: 'amazon', via: 'comment' }));
    expect(resolve(row).fields.etr).toMatchObject({ value: '2026-12-03', source: 'offsite', conflict: false });
  });
  it('(f) a structured vendor-WO ETC 6 h newer with a different date wins; an equal date is an echo', () => {
    const s = (ymd) => etr(ymd, at(26, 15), { source: 'relay', side: 'system', via: 'structured' });
    expect(resolve(mkRow([off(etr('2026-12-01', at(26, 9)))], [s('2026-12-05')])).fields.etr).toMatchObject({ value: '2026-12-05', source: 'relay' });
    const eq = resolve(mkRow([off(etr('2026-12-01', at(26, 9)))], [s('2026-12-01')]));
    expect(eq.fields.etr.source).toBe('offsite');
    expect(eq.lastRelayClaimAt).toBe(null);
  });
  it('(g) a RelayGarage system comment fact (via comment) is not a claim', () => {
    const f = parts('arrived', at(26, 15), { source: 'relay', side: 'system', via: 'comment' });
    expect(resolve(mkRow([], [f])).fields.parts.value).toBe(null);
  });
});

describe('MF-5: Relay history facts (via history) from the real extractRelay', () => {
  const det = (field, oldValue, newValue) => ({ field, description: field.toLowerCase(), oldValue, newValue, displayType: 'DATE_TIME' });
  const log = (t, requester, details) => ({ serviceEntityId: 'wo-1', eventDateTime: iso(t), requester, operation: 'EDIT', message: 'Work order edited', status: 'SUCCESS', serviceChangeDetails: details });
  const sd = { workRequest: { id: 'wr-1', createdDateTime: iso(EP.startMs) }, workOrders: [{ expectedCompletionDateTime: '2026-12-04T17:00:00Z' }] };
  const block = (requester) => X.extractRelay(sd, {
    now: NOW, collect: () => [],
    history: [log(at(26, 15), requester, [det('Expected completion date time', '2026-12-01T17:00:00Z', '2026-12-04T17:00:00Z')])],
  });
  it('an AAP ETC edit 6 h after the portal ETR -> resolved ETR = the AAP date, source relay', () => {
    const rf = block('fasuser1');
    const h = rf.facts.find((f) => f.kind === 'etcMention' && f.via === 'history');
    expect(h).toMatchObject({ value: '2026-12-04', side: 'amazon' });
    const row = mkRow([off(etr('2026-12-01', at(26, 9)))], []);
    row.relayFacts = rf;
    const r = resolve(row);
    expect(r.fields.etr).toMatchObject({ value: '2026-12-04', source: 'relay' });
    expect(r.lastRelayClaimAt).toBe(at(26, 15));
  });
  it('a requester classified side unknown still counts', () => {
    const rf = block('Jane Q Example');
    expect(rf.facts.find((f) => f.via === 'history').side).toBe('unknown');
    const row = mkRow([off(etr('2026-12-01', at(26, 9)))], []);
    row.relayFacts = rf;
    expect(resolve(row).fields.etr).toMatchObject({ value: '2026-12-04', source: 'relay' });
  });
  it('a history ETC equal to the portal value is an echo', () => {
    const rf = block('fasuser1');
    const row = mkRow([off(etr('2026-12-04', at(26, 9)))], []);
    row.relayFacts = rf;
    const r = resolve(row);
    expect(r.fields.etr.source).toBe('offsite');
    expect(r.lastRelayClaimAt).toBe(null);
  });
  it('history ESTIMATE_APPROVED newer than a dealer approval request -> approved', () => {
    const rf = X.extractRelay({ workRequest: { id: 'wr-1' }, workOrders: [] }, {
      now: NOW, collect: () => [],
      history: [log(at(27, 11), 'fasuser1', [{ field: 'State', oldValue: 'ESTIMATE_PENDING', newValue: 'ESTIMATE_APPROVED', displayType: 'ENUM_TEXT' }])],
    });
    const row = mkRow([], [], { asistNotes: '2026-11-27 15:00 Pat Advisor (Example Truck Center): Approval Requested for the Estimate Version 2' });
    row.relayFacts = rf;
    expect(OT.resolveApproval({ row, now: NOW, episode: EP })).toMatchObject({ state: 'approved' });
    const before = mkRow([], [], { asistNotes: '2026-11-27 17:00 Pat Advisor (Example Truck Center): Approval Requested for the Estimate Version 2' });
    before.relayFacts = rf;
    expect(OT.resolveApproval({ row: before, now: NOW, episode: EP }).state).toBe('pending');
  });
});

describe('resolveApproval', () => {
  const appr = (row, dc) => OT.resolveApproval({ row, decisivCase: dc, now: NOW, episode: EP });
  it('9010424 pattern: AUTH_HOLD stage detail + fleetStatus Approved at the same stageSince + AAP approved -> approved', () => {
    const row = mkRow([], [], { offsiteStage: 'approval', offsiteStageDetail: 'Hold (Auth)', offsiteStageSince: iso(at(26, 9)), estimateStatus: 'approved' });
    expect(appr(row, { fleetStatus: 'Approved', stage: 'approval', stageSince: iso(at(26, 9)) }).state).toBe('approved');
  });
  it('a newer dealer "Approval Requested ... version 2" note -> pending', () => {
    const row = mkRow([], [], { estimateStatus: 'approved', asistNotes: '2026-11-27 15:00 Pat Advisor (Example Truck Center): Approval Requested for the Estimate Version 2' });
    expect(appr(row, { fleetStatus: 'Approved', stage: 'approval', stageSince: iso(at(26, 9)) }).state).toBe('pending');
  });
  it('39351 pattern: fleetStatus Approved on a repair stage is dated at stageSince and beats an older approval request', () => {
    const row = mkRow([], [], { asistNotes: '2026-11-09 16:56 Pat Agent (Originator: Uptime Center): Approval Requested for the Estimate Version 1' });
    const dc = { fleetStatus: 'Approved', stage: 'repair', stageSince: iso(at(10, 7, 35)) };
    const early = { startMs: at(1, 8) };
    // the older request is current evidence in this episode; without the repair-stage date it would win
    expect(OT.resolveApproval({ row, decisivCase: { stage: 'repair' }, now: NOW, episode: early }).state).toBe('pending');
    expect(OT.resolveApproval({ row, decisivCase: dc, now: NOW, episode: early })).toMatchObject({ state: 'approved', source: 'fleetStatus', at: at(10, 7, 35) });
    // a newer approval request still wins; a pending fleetStatus on a repair stage stays undated
    const newer = mkRow([], [], { asistNotes: '2026-11-27 15:00 Pat Advisor (Example Truck Center): Approval Requested for the Estimate Version 2' });
    expect(appr(newer, { fleetStatus: 'Approved', stage: 'repair', stageSince: iso(at(10, 7, 35)) }).state).toBe('pending');
    expect(appr(mkRow([], [], {}), { fleetStatus: 'Pending', stage: 'repair', stageSince: iso(at(10, 7, 35)) })).toMatchObject({ state: 'pending', at: null });
  });
  it('pendingCost always wins; "Not Approved" is not approved', () => {
    expect(appr(mkRow([], [], { estimatePendingCost: '$1,200.00', estimateStatus: 'approved' }), { fleetStatus: 'Approved' })).toMatchObject({ state: 'pending', source: 'pendingCost' });
    expect(appr(mkRow([], [], { estimatePendingCost: '$0.00' }), { fleetStatus: 'Not Approved' }).state).toBe('none');
  });
  it('(h) structured AAP APPROVED at 11:00 after a dealer request at 10:00 -> approved; reversed -> pending', () => {
    const aap = (t) => ({ kind: 'estimate', value: 1200, amountStatus: 'approved', at: iso(t), source: 'relaygarage/approver', side: 'system', via: 'structured' });
    const note = '2026-11-27 15:00 Pat Advisor (Example Truck Center): Approval Requested for the Estimate Version 2';
    expect(appr(mkRow([], [aap(at(27, 11))], { asistNotes: note })).state).toBe('approved');
    expect(appr(mkRow([], [aap(at(27, 9))], { asistNotes: note })).state).toBe('pending');
  });
});

describe('derived times', () => {
  it('lastOffsiteAt counts dealer notes, OEM dealer updates, stage changes; OEM pings do not count', () => {
    const notes = [
      '2026-11-25 14:00 Pat Advisor (Example Truck Center): Unit is in the bay',
      '2026-11-26 14:00 Agent (Originator: Uptime Center): Good morning, is there an ETR?',
    ].join('\n');
    const r = resolve(mkRow([], [], { asistNotes: notes }));
    expect(r.lastOffsiteAt).toBe(Date.parse('2026-11-25T14:00:00Z'));
    const r2 = resolve(mkRow([], [], { asistNotes: notes + '\n2026-11-27 14:00 Agent (Originator: Uptime Center): DEALER UPDATE parts ordered' }));
    expect(r2.lastOffsiteAt).toBe(Date.parse('2026-11-27T14:00:00Z'));
  });
});

describe('repair timeline §11.2: completion claims pass the shared rule (completionConflicts)', () => {
  const met = (t, o) => off(Object.assign({ kind: 'etcMention', marker: 'met', chain: 'repairCompletion', value: null, at: iso(t) }, o));
  it('no ready claim -> completionConflicts: []', () => {
    expect(resolve(mkRow([off(parts('ordered', at(25, 9)))], [])).completionConflicts).toEqual([]);
  });
  it('320170: the tow-template met fact is not a ready stage; it is returned as a conflict', () => {
    const row = U320170.row();
    const r = OT.resolveOffsiteTruth({ row, now: U320170.NOW, episode: { startMs: Date.parse(row.created) } });
    expect(r.fields.stage.value).toBe(null);
    expect(r.completionConflicts).toEqual([{ at: Date.parse('2026-11-26T16:02:00Z'), side: 'dealer', reasons: ['TOW_TEMPLATE', 'TOW_PENDING', 'NO_ARRIVAL'] }]);
  });
  it('39351-shaped ask quoted in a dealer-side note -> no ready, ASK', () => {
    const t = at(27, 9);
    const note = iso(t).slice(0, 16).replace('T', ' ') + ' Pat Advisor (Example Truck Center): PLEASE CONFIRM WHETHER REPAIRS ARE COMPLETE, UNIT IS READY FOR PICKUP.';
    const row = mkRow([met(t, { author: 'Pat Advisor' })], [], { asistNotes: note, offsiteStage: 'repair', offsiteStageSince: iso(at(20, 9)) });
    const r = resolve(row);
    expect(r.fields.stage.value).toBe('repair');
    expect(r.completionConflicts).toEqual([{ at: Date.parse(iso(t).slice(0, 16) + ':00Z'), side: 'dealer', reasons: ['ASK'] }]);
  });
  it('a dealer "repairs are complete" note with the case in repair -> ready, no conflict', () => {
    const t = at(27, 9);
    const note = iso(t).slice(0, 16).replace('T', ' ') + ' Pat Advisor (Example Truck Center): The repairs are complete and the unit is ready for pickup.';
    const r = resolve(mkRow([met(t, { author: 'Pat Advisor' })], [], { asistNotes: note, offsiteStage: 'repair', offsiteStageSince: iso(at(20, 9)) }));
    expect(r.fields.stage).toMatchObject({ value: 'ready', source: 'offsite' });
    expect(r.completionConflicts).toEqual([]);
  });
});
