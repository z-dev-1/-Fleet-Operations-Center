// tests/offsite-followup.test.js — the per-unit follow-up evaluation (design §B5): predicate,
// reply ref, case number, every gate, ground-truth shapes, LINE_RE over real formatActivityLogs
// output, question rules, facts hygiene, MF-3 (inputs), MF-8 (episode start / downtime),
// MF-9 (DTNA ownership) and the MF-1 SQL self-check. Synthetic units and people only.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const OF = require('../src/autopilot/offsite-followup');
const L = require('../src/autopilot/fu-ledger');
const RAD = require('../src/writes/relay-action-draft');
const api = require('../src/scrapers/decisiv_api');
const F = require('./helpers/autopilot-fakes.cjs');
import * as U320170 from './fixtures/repair-timeline/u320170.js';
import * as TOWASSIGNED from './fixtures/repair-timeline/u320170-towassigned.js';
import * as U321908 from './fixtures/repair-timeline/u321908.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const H = 3600e3;
const at = (d, h = 10, m = 0) => new Date(2026, 10, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const utcLine = (ms, who, text) => iso(ms).slice(0, 16).replace('T', ' ') + ' ' + who + ': ' + text;
const NOW = at(28, 12);   // Sat 11/28/2026
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';
const DTNA_URL = 'https://dtna.my.site.com/Servicetracker/s/case/500AbCdEfGhIjKlMnO';
const DEALER = 'Pat Advisor (Example Truck Center)';
const OEM = 'Agent Uptime (Originator: Uptime Center)';
const US = 'Sam Coordinator (Amazon Logistics)';
const dfact = (o) => Object.assign({ source: 'decisiv', side: 'dealer', via: 'note' }, o);
const etrFact = (ymd, t) => dfact({ kind: 'etcMention', etcKind: 'repairCompletion', value: ymd, at: iso(t) });
function mkRow(extra) {
  return Object.assign({
    equipmentId: 'U100', workRequestId: 'wr-1', created: iso(at(10, 8)), lifecycleState: 'Unavailable', lifecycleReason: 'Offsite Shop Repair',
    dealerName: 'Example Truck Center', savedPrimaryComponent: 'Engine', asistSrUrl: EST_URL, vendorWorkOrderId: '55',
    offsiteStage: 'repair', offsiteStageSince: iso(at(24, 9)), offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] },
  }, extra || {});
}
const input = (row, o) => Object.assign({ row, canonicalUnit: {}, decisivCase: null, ledger: [], commitments: [], partsEtas: [],
  caseReasons: [], aiVendorFollowUp: false, now: NOW, cfg: {} }, o || {});
const ev = (row, o) => OF.evaluate(input(row, o));
const dealerItem = (e) => e.items.find((i) => i.action === 'updateRequest' || i.action === 'updateRequestRelay' || i.action === 'proposalText');
const render = (spec, refMode) => RAD.renderUpdateRequest(spec.facts, {}, {
  followUp: { templateId: spec.template, asks: spec.asks, confirmAsks: spec.confirmAsks, repeat: spec.repeat, commitment: spec.commitment, escalate: spec.escalate, refMode },
}).text;

describe('isOffsite (FR-1 truth table)', () => {
  const p = (row, cu) => OF.isOffsite(Object.assign({ lifecycleState: 'Unavailable', workRequestId: 'wr-1' }, row), cu);
  it('URL, reason, canonical offsite -> off-site; not down -> never', () => {
    expect(p({ asistSrUrl: EST_URL }).offsite).toBe(true);
    expect(p({ lifecycleReason: 'Offsite Shop Repair' }).offsite).toBe(true);
    expect(p({}, { location: 'offsite' }).offsite).toBe(true);
    expect(p({ asistSrUrl: EST_URL, lifecycleState: 'Active' }).offsite).toBe(false);
  });
  it('at_vendor alone is not off-site', () => {
    expect(p({ vendor: 'Rental Co' }, { location: 'at_vendor' })).toMatchObject({ offsite: false, towHint: false });
  });
  it('in_transit + towRefs + current-WR dealer -> off-site; alone or without a dealer -> towHint only', () => {
    expect(p({ towRefs: ['amz-abc'], dealerName: 'Example Truck Center' }, { location: 'in_transit' }).offsite).toBe(true);
    expect(p({}, { location: 'in_transit' })).toMatchObject({ offsite: false, towHint: true });
    expect(p({ towRefs: ['amz-abc'] }, { location: 'in_transit' })).toMatchObject({ offsite: false, towHint: true });
    expect(p({ towRefs: ['amz-abc'], dealerName: 'X', _offsiteWrId: 'wr-0' }, { location: 'in_transit' }).offsite).toBe(false);
    expect(p({ towRefs: ['amz-abc'] }, {})).toMatchObject({ offsite: false, towHint: true });
  });
});

describe('replyRefOf / caseNumberOf', () => {
  it('https reply hosts with /fleet/estimates/<id>; _offsiteWrId mismatch, volvo.asist and http: rejected', () => {
    expect(OF.replyRefOf({ asistSrUrl: EST_URL + '/notes' })).toEqual({ estimateId: '900100', srUrl: EST_URL });
    expect(OF.replyRefOf({ savedOffsiteUrl: 'https://PSSMFLEET.decisiv.net/fleet/estimates/77' }).srUrl).toBe('https://pssmfleet.decisiv.net/fleet/estimates/77');
    expect(OF.replyRefOf({ asistSrUrl: EST_URL, workRequestId: 'wr-2', _offsiteWrId: 'wr-1' })).toBe(null);
    expect(OF.replyRefOf({ asistSrUrl: 'https://volvo.asist.decisiv.net/fleet/estimates/900100' })).toBe(null);
    expect(OF.replyRefOf({ asistSrUrl: 'http://volvopg.asist.decisiv.net/fleet/estimates/900100' })).toBe(null);
  });
  it('decisivCaseId (7-9 digits, not the estimate id), else the newest current-episode "Case #" subject', () => {
    expect(OF.caseNumberOf(mkRow({ decisivCaseId: '21500001' }))).toBe('21500001');
    expect(OF.caseNumberOf(mkRow({ decisivCaseId: '900100' }))).toBe(null);
    const notes = utcLine(at(20), DEALER, 'Case #21500002 opened — checked in');
    expect(OF.caseNumberOf(mkRow({ asistNotes: notes }), { episode: { startMs: at(10) } })).toBe('21500002');
  });
});

describe('LINE_RE over real decisiv_api.formatActivityLogs output', () => {
  const json = { notes: [
    { created_at: '2026-11-25T15:04:00Z', from: { name: 'Agent Uptime', location: 'Originator: Uptime Center' }, subject: 'DEALER UPDATE', body: 'Parts ordered\nETR 12/04' },
    { created_at: '2026-11-25T16:10:00Z', from: { name: 'No Location Person' }, body: 'Checking in' },
    { created_at: '2026-11-26T13:00:00Z', from: { name: 'Sam Coordinator', location: 'Amazon Logistics' }, body: 'Please provide an ETR' },
  ] };
  const text = api.formatActivityLogs(json).text;
  const notes = L.parseNotes({ asistNotes: text });
  it('three author forms: author, side, time and content', () => {
    expect(notes).toHaveLength(3);
    expect(notes[0]).toMatchObject({ author: 'Agent Uptime', location: 'Originator: Uptime Center', side: 'oem', at: Date.parse('2026-11-25T15:04:00Z') });
    expect(notes[0].text).toBe('DEALER UPDATE — Parts ordered\nETR 12/04');
    expect(notes[1]).toMatchObject({ author: 'No Location Person', location: '', side: 'unknown', text: 'Checking in' });
    expect(notes[2]).toMatchObject({ side: 'amazon', text: 'Please provide an ETR' });
  });
  it('a no-location note does not merge into the previous entry; side unknown is not evidence', () => {
    expect(notes[0].text).not.toMatch(/Checking in/);
    const row = mkRow({ created: iso(at(20)), offsiteStageSince: '', offsiteStage: '', asistNotes: utcLine(at(25), 'Someone', 'random text') });
    expect(ev(row).gate).toBe('NO_EPISODE_EVIDENCE');
  });
});

describe('gates', () => {
  it('G1: down but not off-site -> none NOT_OFFSITE', () => {
    expect(ev(mkRow({ asistSrUrl: '', lifecycleReason: 'Damaged-Moderate' }))).toMatchObject({ decision: 'none', gate: 'NOT_OFFSITE', items: [] });
  });
  it('G2: F.baseRow() shape (only undated claims, no created) -> NO_EPISODE_EVIDENCE', () => {
    expect(ev(F.baseRow())).toMatchObject({ decision: 'none', gate: 'NO_EPISODE_EVIDENCE', items: [] });
    expect(ev(mkRow({ offsiteStageSince: '', repairEtc: '2026-11-15', repairEtcSource: 'decisiv' })).gate).toBe('NO_EPISODE_EVIDENCE');
  });
  it('FLD260900 new WR: old link not owned, prior-episode ready evidence -> NO_EPISODE_EVIDENCE, no complete flag', () => {
    const row = mkRow({ workRequestId: 'wr-new', _offsiteWrId: 'wr-old', created: iso(at(26)), offsiteStageSince: iso(at(5)), offsiteStage: 'ready',
      offsiteFacts: { facts: [dfact({ kind: 'etcMention', marker: 'met', chain: 'repairCompletion', value: null, at: iso(at(6)), episode: 'prior' })], events: [] } });
    expect(ev(row)).toMatchObject({ gate: 'NO_EPISODE_EVIDENCE', items: [] });
  });
  it('AC1: approved, ETR passed, no recent ask -> UPDATE_REQUEST_REVISED with ETR <MM/DD> MISSED. and 1. REVISED ETR', () => {
    const row = mkRow({ offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] }, estimateStatus: 'approved' });
    const e = ev(row);
    expect(e.decision).toBe('stage');
    const it0 = dealerItem(e);
    expect(it0).toMatchObject({ action: 'updateRequest', template: 'UPDATE_REQUEST_REVISED' });
    const text = render(it0);
    expect(text).toContain('ETR 11/26 MISSED.');
    expect(text).toContain(' 1. REVISED ETR');
    expect(text).toContain('REF: ' + EST_URL + ' \u00B7 RO 55');
  });
  it('G3b before G3: approval pending + OEM "STILL WAITING ON APPROVAL PLEASE ADVISE" -> [dealerQuestion], gate WE_OWE_APPROVAL', () => {
    const row = mkRow({ estimatePendingCost: '$1,200.00', asistNotes: utcLine(at(27), OEM, 'DEALERSHIP IS STILL WAITING ON APPROVAL PLEASE ADVISE') });
    const e = ev(row);
    expect(e.gate).toBe('WE_OWE_APPROVAL');
    expect(e.items.map((i) => i.action)).toEqual(['dealerQuestion']);
    expect(e.items[0]).toMatchObject({ side: 'oem', noteAt: Date.parse(iso(at(27)).slice(0, 16) + ':00Z') });
  });
  it('G3: estimatePendingCost $1,200.00 -> none / WE_OWE_APPROVAL (AC4)', () => {
    expect(ev(mkRow({ estimatePendingCost: '$1,200.00' }))).toMatchObject({ decision: 'none', gate: 'WE_OWE_APPROVAL' });
  });
  it('question rules: dealer approval request -> DM; OEM "Is there an ETR?" -> not; contractor "?" -> not; dealer-location "?" -> yes', () => {
    const q = (who, text) => ev(mkRow({ asistNotes: utcLine(at(27), who, text) }));
    expect(q(DEALER, 'Please approve the estimate so we can proceed').gate).toBe('WE_OWE_REPLY');
    expect(q(OEM, 'Good morning, is there an ETR?').items.some((i) => i.action === 'dealerQuestion')).toBe(false);
    expect(q('Joe Contractor (Fleet Repair Partners)', 'Do you have the part number?').items.some((i) => i.action === 'dealerQuestion')).toBe(false);
    expect(q(DEALER, 'Do you want us to also do the PM?').gate).toBe('WE_OWE_REPLY');
  });
  it('canonical-only question: one fingerprint across two decisionQuestion wordings; a new note changes it', () => {
    const row = mkRow({ asistNotes: utcLine(at(26), DEALER, 'Unit is in the bay') });
    const a = ev(row, { canonicalUnit: { decisionRequired: true, decisionQuestion: 'Approve the extra work?' } });
    const b = ev(row, { canonicalUnit: { decisionRequired: true, decisionQuestion: 'Should we OK the supplement?' } });
    expect(a.gate).toBe('WE_OWE_DECISION');
    expect(a.items[0].fingerprint).toBe(b.items[0].fingerprint);
    const row2 = mkRow({ asistNotes: [utcLine(at(26), DEALER, 'Unit is in the bay'), utcLine(at(27), DEALER, 'Tech started')].join('\n') });
    expect(ev(row2, { canonicalUnit: { decisionRequired: true } }).items[0].fingerprint).not.toBe(a.items[0].fingerprint);
  });
  it('G4: off-site repair complete (211022 type) -> completeFlag only, no dealer item, no DM', () => {
    const row = mkRow({ offsiteFacts: { facts: [dfact({ kind: 'etcMention', marker: 'met', chain: 'repairCompletion', value: null, at: iso(at(27, 9)) })], events: [] } });
    const e = ev(row);
    expect(e).toMatchObject({ decision: 'flag', gate: 'REPAIR_COMPLETE' });
    expect(e.items.map((i) => i.action)).toEqual(['completeFlag', 'offsiteUpdate']);
    expect(e.items[0].facts).toMatchObject({ readyAt: '2026-11-27', readySource: 'dealer' });
  });
  it('G4b: only the fresh record says ready -> RECORD_READY_UNVERIFIED, no dealer item', () => {
    const row = mkRow({ offsiteFacts: { facts: [etrFact('2026-12-10', at(27, 9))], events: [] } });
    const e = ev(row, { caseReasons: [{ recordRepairPhase: 'ready_for_pickup' }] });
    expect(e.gate).toBe('RECORD_READY_UNVERIFIED');
    expect(e.items.filter((i) => i.action !== 'offsiteUpdate')).toEqual([]);
  });
  it('G5: a DTNA-only off-site unit without a pulled case, WR set -> one updateRequestRelay spec, why DTNA case not pulled', () => {
    const row = mkRow({ asistSrUrl: '', offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567', vendorWorkOrderId: '',
      offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } });
    const e = ev(row);
    expect(e).toMatchObject({ decision: 'stage', gate: 'NO_REPLY_REF', gateDetail: 'dtna' });
    const p = dealerItem(e);
    expect(p).toMatchObject({ action: 'updateRequestRelay', template: 'UPDATE_REQUEST_REVISED', escalate: false });
    expect(p.ref).toMatchObject({ refMode: 'relay', wrId: 'wr-1' });
    expect(p.why).toContain('DTNA case not pulled');
  });
  it('G5: the same DTNA-only unit with no Relay Garage WR -> one proposalText spec, REF DTNA CASE <#>', () => {
    const row = mkRow({ workRequestId: '', asistSrUrl: '', offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567', vendorWorkOrderId: '',
      offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } });
    const e = ev(row);
    expect(e).toMatchObject({ decision: 'proposal', gate: 'NO_REPLY_REF', gateDetail: 'dtna' });
    const p = dealerItem(e);
    expect(p).toMatchObject({ action: 'proposalText', template: 'UPDATE_REQUEST_REVISED' });
    expect(p.why).toEqual(expect.arrayContaining(['DTNA case not pulled', 'no Relay Garage work order']));
    expect(render(p, 'proposal')).toMatch(/^REF: DTNA CASE 1234567$/m);
  });
  it('G5 with a fresh dealer note -> watch, no spec', () => {
    const row = mkRow({ asistSrUrl: '', offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567',
      offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [{ at: iso(NOW - 2 * H), side: 'dealer', via: 'note', author: 'Pat' }] } });
    const e = ev(row);
    expect(e).toMatchObject({ decision: 'watch', gate: 'NO_REPLY_REF' });
    expect(e.watch.reason).toBe('DEALER_FRESH');
    expect(dealerItem(e)).toBeUndefined();
  });
  it('G1 with scope all + aiVendorFollowUp -> updateRequestRelay, gate NOT_OFFSITE, no DM even with a dealer question; scope offsite -> nothing', () => {
    const row = mkRow({ asistSrUrl: '', lifecycleReason: 'Damaged-Moderate', asistNotes: utcLine(at(27, 9), DEALER, 'Please approve the estimate'),
      offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } });
    const e = ev(row, { aiVendorFollowUp: true, cfg: { followUp: { scope: 'all' } } });
    expect(e.gate).toBe('NOT_OFFSITE');
    expect(e.items.map((i) => i.action)).toEqual(['updateRequestRelay']);
    expect(ev(row, { aiVendorFollowUp: true }).items).toEqual([]);
  });
  it('G6: far ETR, last dealer update yesterday -> watch FAR_ETR_QUIET', () => {
    const row = mkRow({ offsiteStageSince: iso(at(27, 9)), offsiteFacts: { facts: [etrFact('2026-12-10', at(27, 9))], events: [] } });
    expect(ev(row)).toMatchObject({ decision: 'watch', gate: 'FAR_ETR_QUIET' });
  });
  it('G7 holds UPDATE_REQUEST_REVISED and CONFIRMATION_NEEDED (dealer note 2 h ago) but not FOLLOW_UP', () => {
    const note = utcLine(NOW - 2 * H, DEALER, 'Still working on it');
    const r1 = mkRow({ asistNotes: note, offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } });
    const e1 = ev(r1);
    expect(e1).toMatchObject({ decision: 'watch', gate: 'DEALER_FRESH' });
    expect(e1.watch.revisitAt).toBe(Date.parse(iso(NOW - 2 * H).slice(0, 16) + ':00Z') + 24 * H);
    const r2 = mkRow({ asistNotes: note, offsiteFacts: { facts: [dfact({ kind: 'partStatus', value: 'ordered', at: iso(at(27, 9)) })], events: [] },
      relayFacts: { facts: [{ kind: 'partStatus', value: 'arrived', at: iso(at(27, 10)), source: 'relaygarage/vendor', side: 'vendor', via: 'comment' }], events: [] } });
    expect(ev(r2).gate).toBe('DEALER_FRESH');
    const commit = [{ at: at(24, 10), due_at: at(26, 17), side: 'dealer', source: 'decisiv', kind: 'update' }];
    const r3 = mkRow({ offsiteStageSince: iso(at(24, 10)), asistNotes: utcLine(at(24, 10), DEALER, 'will update Thursday') });
    expect(dealerItem(ev(r3, { commitments: commit }))).toMatchObject({ template: 'FOLLOW_UP' });
  });
  it('G8: an overlapping ask of ours < 48 h old -> OUR_NOTE_COOLDOWN; a pending write-gate row with the same asks -> DUPLICATE_PENDING', () => {
    const row = mkRow({ asistNotes: utcLine(at(27, 9), US, 'NEED: REVISED ETR'), offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } });
    expect(ev(row).gate).toBe('OUR_NOTE_COOLDOWN');
    const row2 = mkRow({ offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } });
    const keys = dealerItem(ev(row2)).asks.map((a) => a.key);
    const led = [{ channel: 'decisiv', what: 'asks', fp: L.asksFp(keys), keys_json: JSON.stringify(keys), status: 'pending', source: 'write_gate', source_ref: 'w1', at: at(26), episode_key: 'wr-1:900100' }];
    expect(ev(row2, { ledger: led }).gate).toBe('DUPLICATE_PENDING');
  });
  it('relayGate: NO_NEW_OFFSITE_FACTS / RELAY_CURRENT / null', () => {
    const base = { offsiteFacts: { facts: [etrFact('2026-12-10', at(26, 9))], events: [] }, offsiteStage: '', offsiteStageSince: iso(at(26, 9)) };
    const withComment = (t, etr) => mkRow(Object.assign({}, base, {
      fullConversation: (new Date(t).getMonth() + 1) + '/' + new Date(t).getDate() + ' - fasuser1: OFFSITE - X - U100 | ETR: ' + etr,
      relayFacts: { facts: [], events: [{ at: iso(t), author: 'fasuser1', side: 'amazon', via: 'comment' }] } }));
    expect(ev(withComment(at(27, 9), '12/10')).relayGate).toBe('NO_NEW_OFFSITE_FACTS');
    expect(ev(withComment(at(25, 9), '12/10')).relayGate).toBe('RELAY_CURRENT');
    const fresh = ev(withComment(at(25, 9), '12/01'));
    expect(fresh.relayGate).toBe(null);
    expect(fresh.items.some((i) => i.action === 'offsiteUpdate')).toBe(true);
  });
});

describe('ground-truth shapes', () => {
  it('9010424: AUTH_HOLD stage + fleetStatus Approved + AAP approved, parts arrived, no ETR -> chase REPAIR_START / ETR', () => {
    const row = mkRow({ offsiteStage: 'approval', offsiteStageDetail: 'Hold (Auth)', offsiteStageSince: iso(at(26, 9)), estimateStatus: 'approved',
      offsiteFacts: { facts: [dfact({ kind: 'partStatus', value: 'arrived', at: iso(at(24, 9)) })], events: [] } });
    const e = ev(row, { decisivCase: { fleetStatus: 'Approved', stage: 'approval', stageSince: iso(at(26, 9)) } });
    expect(e.approval.state).toBe('approved');
    const it0 = dealerItem(e);
    expect(it0.template).toBe('UPDATE_REQUEST');
    expect(it0.asks.map((a) => a.key)).toEqual(['REPAIR_START', 'ETR']);
    expect(it0.asks[0].text).toBe('REPAIR START DATE (PARTS ARRIVED 11/24)');
  });
  it('39351: fleetStatus Approved, ETR 11/26 passed -> UPDATE_REQUEST_REVISED', () => {
    const row = mkRow({ offsiteFacts: { facts: [etrFact('2026-11-26', at(23, 9))], events: [] } });
    expect(dealerItem(ev(row, { decisivCase: { fleetStatus: 'Approved' } })).template).toBe('UPDATE_REQUEST_REVISED');
  });
  it('212163 rental and B13014 DSP-owned off-site units are evaluated (no skip rule)', () => {
    const facts = { facts: [etrFact('2026-11-26', at(23, 9))], events: [] };
    expect(dealerItem(ev(mkRow({ vendor: 'Rental Fleet Co', offsiteFacts: facts })))).toBeTruthy();
    expect(dealerItem(ev(mkRow({ offsiteFacts: facts }), { canonicalUnit: { responsible_party: 'dsp_carrier' } }))).toBeTruthy();
  });
  it('321946 / B62060 / 321838 shape: a fresh dealer update and a far ETR -> nothing staged', () => {
    const row = mkRow({ offsiteStageSince: iso(NOW - 3 * H), offsiteFacts: { facts: [etrFact('2026-12-15', NOW - 3 * H)], events: [] } });
    expect(dealerItem(ev(row))).toBeUndefined();
  });
  it('R1-LOW-1 321364: stage B/O read 11/18, Relay re-confirms backorder 11/19 and 11/25 -> parts line AS OF 11/25', () => {
    const row = mkRow({ offsiteStage: 'repair', offsiteStageDetail: 'Parts on B/O', offsiteStageSince: iso(at(18, 12)), partNumbers: '4389554' });
    const comment = (t, text) => {
      const d = new Date(t);
      row.fullConversation = (row.fullConversation ? row.fullConversation + '\n' : '') + (d.getMonth() + 1) + '/' + d.getDate() + ' - fasuser1: ' + text;
      row.relayFacts.events.push({ at: iso(t), author: 'fasuser1', side: 'amazon', role: null, internal: false, via: 'comment' });
      row.relayFacts.facts.push({ kind: 'partStatus', value: 'backorder', at: iso(t), source: 'relaygarage/fas', side: 'amazon', via: 'comment' });
    };
    comment(at(19, 14), 'Per Example Truck 11/19: parts still on backorder');
    comment(at(25, 18), 'Per Example Truck 11/25: parts still on backorder');
    const e = ev(row);
    expect(e.resolver.fields.parts).toMatchObject({ value: 'backorder', source: 'relay', at: at(25, 18) });
    const it0 = dealerItem(e);
    expect(it0.template).toBe('PARTS_UPDATE_REQUEST');
    expect(it0.facts).toMatchObject({ stageAsOf: at(18, 12), stageSource: 'offsite', partsAsOf: at(25, 18), partsStatus: 'backorder' });
    const text = render(it0, 'dealer');
    expect(text.split('\n')[1]).toBe('LAST STATUS: PARTS ON BACKORDER AS OF 11/25');
    expect(text).not.toMatch(/AS OF 11\/18/);
  });
  it('caseReasons [] (no case) evaluates normally', () => {
    const row = mkRow({ offsiteFacts: { facts: [etrFact('2026-11-26', at(23, 9))], events: [] } });
    expect(dealerItem(ev(row, { caseReasons: [] }))).toBeTruthy();
  });
});

describe('facts block and escalation', () => {
  const row = mkRow({ dealerCallAttempts: 2, etcSlipCount: 1, serviceUrl: 'https://aap.example/wr-1', issueSummary: 'Call Pat at 555-123-4567, $900',
    asistNotes: utcLine(at(20), DEALER, 'Contact pat@example.com or 555-123-4567'),
    offsiteFacts: { facts: [etrFact('2026-11-26', at(23, 9))], events: [] } });
  const it0 = dealerItem(ev(row));
  it('facts have no @, $, phone, note text or internal keys; callAttempts and etcSlipCount present', () => {
    const s = JSON.stringify(it0.facts);
    expect(s).not.toMatch(/@|\$|555-123|Contact pat/);
    for (const k of OF.INTERNAL_FACT_KEYS) expect(Object.prototype.hasOwnProperty.call(it0.facts, k), k).toBe(false);
    expect(it0.facts).toMatchObject({ callAttempts: 2, etcSlipCount: 1 });
    expect(it0.internal.serviceUrl).toBe('https://aap.example/wr-1');
  });
  it('dealerCallAttempts 2 -> escalate (call_attempts) and the NOTE line', () => {
    expect(it0).toMatchObject({ escalate: true, escalateReason: 'call_attempts' });
    expect(render(it0)).toContain('NOTE: WE CALLED 2 TIMES WITHOUT AN ANSWER.');
  });
});

describe('MF-3: evaluate inputs', () => {
  it('follow-up item rows are not an input: an extra followUps key changes nothing and two calls agree', () => {
    const row = mkRow({ offsiteFacts: { facts: [etrFact('2026-11-26', at(23, 9))], events: [] } });
    const a = ev(row);
    const b = ev(row, { followUps: [{ fingerprint: dealerItem(a).fingerprint, status: 'pending', action: 'updateRequest' }] });
    expect(JSON.stringify(b)).toBe(JSON.stringify(a));
    expect(dealerItem(b).fingerprint).toBe(dealerItem(a).fingerprint);
  });
  it('the source names exactly the eleven documented input keys', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/autopilot/offsite-followup.js'), 'utf8');
    const used = new Set([...src.matchAll(/\bx\.([a-zA-Z]+)\b/g)].map((m) => m[1]));
    expect([...used].sort()).toEqual(['aiVendorFollowUp', 'canonicalUnit', 'caseReasons', 'cfg', 'commitments', 'decisivCase', 'dtnaCase', 'ledger', 'now', 'partsEtas', 'row']);
  });
});

describe('MF-8: episode start and downtime', () => {
  it('created empty with offsiteStageSince -> the episode starts there and the unit is evaluated', () => {
    const row = mkRow({ created: '', offsiteStageSince: iso(at(20, 9)), offsiteFacts: { facts: [etrFact('2026-11-26', at(21, 9))], events: [] } });
    expect(OF.episodeOf(row)).toEqual({ startMs: at(20, 9), from: 'evidence' });
    expect(ev(row).gate).not.toBe('NO_EPISODE_EVIDENCE');
  });
  it('the first relayFacts event of the WR counts; none -> NO_EPISODE_EVIDENCE', () => {
    const row = mkRow({ created: '', offsiteStageSince: '', relayFactsWr: 'wr-1', relayFacts: { facts: [], events: [{ at: iso(at(19)), via: 'comment' }, { at: iso(at(22)), via: 'comment' }] } });
    expect(OF.episodeOf(row).startMs).toBe(at(19));
    expect(OF.episodeOf(Object.assign({}, row, { relayFactsWr: 'wr-0' })).startMs).toBe(null);
    expect(ev(mkRow({ created: '', offsiteStageSince: '' })).gate).toBe('NO_EPISODE_EVIDENCE');
  });
  it('downtimeDays from created, else workDuration "5d 2h 0m" -> 5, else omitted', () => {
    expect(OF.downtimeDaysOf({ created: iso(at(18, 12)) }, NOW)).toBe(10);
    expect(OF.downtimeDaysOf({ workDuration: '5d 2h 0m' }, NOW)).toBe(5);
    expect(OF.downtimeDaysOf({}, NOW)).toBe(null);
    const row = mkRow({ created: '', workDuration: '5d 2h 0m', offsiteStageSince: iso(at(20, 9)), offsiteFacts: { facts: [etrFact('2026-11-26', at(21, 9))], events: [] } });
    expect(dealerItem(ev(row)).facts.downtimeDays).toBe(5);
    const row2 = mkRow({ created: '', workDuration: '', offsiteStageSince: iso(at(20, 9)), offsiteFacts: { facts: [etrFact('2026-11-26', at(21, 9))], events: [] } });
    const f2 = dealerItem(ev(row2)).facts;
    expect('downtimeDays' in f2).toBe(false);
    expect(render(dealerItem(ev(row2)))).toMatch(/^REASON: UNIT DOWN$/m);
  });
});

describe('MF-9: DTNA case number ownership', () => {
  const dtna = (extra) => mkRow(Object.assign({ asistSrUrl: '', vendorWorkOrderId: '', dtnaCaseNumber: '1234567',
    offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } }, extra));
  it('a DTNA number without an owned DTNA URL -> no DTNA CASE in the proposal REF', () => {
    const p = dealerItem(ev(dtna({ offsiteShopEventUrl: 'https://example.com/case/1' })));
    expect(p.facts.dtnaCaseNo).toBe(null);
    expect(render(p, 'proposal')).not.toMatch(/DTNA CASE/);
  });
  it('a WR mismatch -> no DTNA CASE', () => {
    const p = dealerItem(ev(dtna({ offsiteShopEventUrl: DTNA_URL, workRequestId: 'wr-2', _offsiteWrId: 'wr-1' })));
    expect(p.facts.dtnaCaseNo).toBe(null);
  });
  it('parity with the writes-layer rule on shared fixtures (collectFacts vendorWo uses _ownedDtnaCaseNumber)', () => {
    const fixtures = [
      { offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567' },
      { offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567', workRequestId: 'wr-2', _offsiteWrId: 'wr-1' },
      { savedOffsiteUrl: 'https://example.com/x', dtnaCaseNumber: '1234567' },
      { asistSrUrl: DTNA_URL + ' "x"', dtnaCaseNumber: '1234567' },
      { offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '' },
      { offsiteShopEventUrl: 'https://dtna.my.site.com/Servicetracker/s/case/400AbCdEfGhIjKlMnO', dtnaCaseNumber: '99' },
    ];
    for (const f of fixtures) {
      const r = Object.assign({ workRequestId: 'wr-1' }, f);
      expect(OF._ownedDtnaCaseNumber(r), JSON.stringify(f)).toBe(RAD.collectFacts(r, { now: NOW }).vendorWo);
    }
  });
});

describe('repair timeline §11.2: AWAITING_TOW gate (320170, MF-1) and credible completion (321908)', () => {
  const evAt = (row, o) => OF.evaluate(Object.assign({ row, canonicalUnit: {}, decisivCase: null, ledger: [], commitments: [], partsEtas: [],
    caseReasons: [], aiVendorFollowUp: false, now: U320170.NOW, cfg: {} }, o || {}));
  const actions = (e) => e.items.map((i) => i.action);
  it('GATES has AWAITING_TOW', () => {
    expect(OF.GATES.AWAITING_TOW).toBe('AWAITING_TOW');
  });
  it('u320170: watch / AWAITING_TOW, no COMPLETE_FLAG, episode key <WR>:none (the pending fu_9ba49916a12c57ad row\'s key)', () => {
    const row = U320170.row();
    const e = evAt(row);
    expect(e).toMatchObject({ decision: 'watch', gate: 'AWAITING_TOW', watch: { reason: 'awaiting tow to dealer' } });
    expect(actions(e)).not.toContain('completeFlag');
    expect(e.resolver.fields.stage.value).not.toBe('ready');
    expect(e.resolver.completionConflicts.length).toBeGreaterThan(0);
    const pending = U320170.followups().find((f) => f.followup_id === 'fu_9ba49916a12c57ad');
    expect(pending).toMatchObject({ action: 'completeFlag', status: 'pending' });
    expect(e.episodeKey).toBe(pending.episode_key);
    // Also when the canonical record (not AI-reconciled) says ready_for_pickup.
    expect(evAt(row, { canonicalUnit: { status: 'ready_for_pickup', aiReconciled: false } }).gate).toBe('AWAITING_TOW');
  });
  it('MF-1: u320170-towassigned (Uptime "… will be towing unit") is still AWAITING_TOW', () => {
    for (const row of [TOWASSIGNED.row(), TOWASSIGNED.rowOriginator()]) {
      const e = evAt(row);
      expect(e.gate).toBe('AWAITING_TOW');
      expect(actions(e)).not.toContain('completeFlag');
    }
  });
  it('tow pending + an Uptime question to us still stages dealerQuestion (G3b runs first)', () => {
    const row = U320170.row();
    row.asistNotes = row.asistNotes.replace('--- Estimate page comments ---\n', '--- Estimate page comments ---\n'
      + '2026-11-28 15:00 Uptime Agent 98 (Originator: Uptime Center): Current Case \u2014 Dealer needs the PO, please advise how to proceed\n');
    const e = evAt(row);
    expect(e.gate).toBe('WE_OWE_REPLY');
    expect(actions(e)).toEqual(['dealerQuestion']);
  });
  it('tow pending + a pending approval still returns WE_OWE_APPROVAL', () => {
    expect(evAt(U320170.row({ estimatePendingCost: '500.00' })).gate).toBe('WE_OWE_APPROVAL');
  });
  it('u321908: credible dealer completion -> REPAIR_COMPLETE with a completeFlag, not AWAITING_TOW', () => {
    const e = evAt(U321908.row(), { decisivCase: U321908.decisivCase(), now: U321908.NOW });
    expect(e).toMatchObject({ decision: 'flag', gate: 'REPAIR_COMPLETE' });
    expect(actions(e)[0]).toBe('completeFlag');
    expect(e.resolver.fields.stage).toMatchObject({ value: 'ready', source: 'offsite' });
  });
  it('FEAT-3 item 6: u321908 with the tow WR 750793ca primary and no open repair WR -> TOW_WO: no dealerQuestion, no completeFlag', () => {
    const towAt = U321908.NOW - 22 * H;
    const tow = U321908.row({
      workRequestId: '750793ca-0000-4000-8000-000000000002', vendor: 'FLEETNET', vendorCode: 'FLEETNET', vendorIntegrationType: 'Direct',
      level1: 'Tow', level2: 'Mechanical Issue', wrTitle: 'TOW 321908 to the dealer', serviceState: 'Scheduled', completed: '',
      wrCreatedAt: iso(towAt), created: iso(towAt), _secondaryWRs: [],
    });
    const e = evAt(tow, { decisivCase: U321908.decisivCase(), now: U321908.NOW, canonicalUnit: { decisionRequired: true } });
    expect(e).toMatchObject({ decision: 'watch', gate: 'TOW_WO' });
    expect(actions(e)).toEqual(['towCheck']);
    expect(e.items[0]).toMatchObject({ escalate: false, ref: { refMode: 'internal' }, facts: { towHours: 22, towStage: 'nudge' } });
    // The same row with the repair WR still open as a secondary is evaluated as before (no TOW_WO).
    const withRepair = Object.assign({}, tow, { _secondaryWRs: [{ workRequestId: '983a3fb5-0eff-4380-a18f-07b836ddd53e', vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO',
      level1: 'Electrical; Body', serviceState: 'Scheduled', completed: '', _wrType: 'unplanned', serviceCategory: 'UNPLANNED' }] });
    expect(evAt(withRepair, { decisivCase: U321908.decisivCase(), now: U321908.NOW }).gate).not.toBe('TOW_WO');
  });
});
describe('FEAT-4 item 7: one arrival request on a genuine first arrival (replaces the arrivalOffsiteUpdate / arrivalDealerNote pair)', () => {
  const ARR = at(27, 14, 5);
  // A fresh unit: no dealer stage yet, no estimate, no dealer notes; only a dealer ETR fact for episode evidence.
  const arrived = (extra) => mkRow(Object.assign({ offsiteStage: '', offsiteStageSince: null, level1: 'Engine', level2: 'Check engine light',
    offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] },
    rtLocation: { cls: 'AT_DEALER', source: 'AAP GPS', fixAt: ARR, everAtDealer: true, arrivedAt: ARR } }, extra || {}));
  const arrivals = (e) => e.items.filter((i) => /^arrival/.test(i.action));
  const lrow = (o) => Object.assign({ unit_id: 'U100', episode_key: 'wr-1:900100', status: 'sent', fp: 'x' }, o);
  it('one arrivalRequest (ARRIVAL_DIAG_ETA, DIAGNOSIS + ESTIMATE_ETA), fingerprint sha1(journeyKey|arrival) with no arrivedAt in it', () => {
    const e = ev(arrived());
    const a = arrivals(e);
    expect(a.map((i) => i.action)).toEqual(['arrivalRequest']);
    expect(a[0]).toMatchObject({ template: 'ARRIVAL_DIAG_ETA', escalate: false, ref: { refMode: 'dealer' },
      facts: { arrivedAt: ARR, unit: 'U100', dealerName: 'Example Truck Center', complaint: 'Engine / Check engine light', wrId: 'wr-1', ro: '55' },
      fingerprint: L.sha1('wr-1:900100|arrival') });
    expect(a[0].asks).toEqual([{ key: 'DIAGNOSIS', text: 'DIAGNOSIS ETA' }, { key: 'ESTIMATE_ETA', text: 'DIAGNOSTIC ESTIMATE' }]);
    expect(e.items.map((i) => i.action)).not.toContain('arrivalOffsiteUpdate');
    expect(e.items.map((i) => i.action)).not.toContain('arrivalDealerNote');
    // A later arrivedAt (a flap the location debounce missed) keeps the same fingerprint, so it cannot re-stage.
    const flap = arrived({ rtLocation: { cls: 'AT_DEALER', fixAt: ARR + 5 * H, everAtDealer: true, arrivedAt: ARR + 5 * H } });
    expect(arrivals(ev(flap, { now: NOW + H })).map((i) => i.fingerprint)).toEqual([a[0].fingerprint]);
    // With a journey the key is the journey key.
    expect(arrivals(ev(arrived({ journey: { id: 'ep-7', members: [] } })))[0].fingerprint).toBe(L.sha1('J:ep-7|arrival'));
    expect(render(a[0], 'dealer').split('\n')).toContain('UNIT ARRIVED 11/27 2:05 PM PER GPS');
  });
  it('no arrivedAt, an arrival before the episode, or a unit that is not off-site -> no arrival item', () => {
    expect(arrivals(ev(arrived({ rtLocation: { cls: 'AT_DEALER', arrivedAt: null, everAtDealer: true } })))).toEqual([]);
    expect(arrivals(ev(arrived({ rtLocation: { cls: 'AT_DEALER', arrivedAt: at(9, 9) } })))).toEqual([]);
    expect(arrivals(ev(arrived({ lifecycleReason: '', asistSrUrl: '' })))).toEqual([]);
  });
  it('already at the dealer before the GPS arrival -> nothing, and the gate summary says since when', () => {
    // mkRow's dealer stage 'repair' since 11/24 predates the 11/27 GPS arrival.
    const e = ev(arrived({ offsiteStage: 'repair', offsiteStageSince: iso(at(24, 9)) }));
    expect(arrivals(e)).toEqual([]);
    expect(e.summary.why).toEqual(['already at dealer since 11/24']);
    // An earlier GPS arrival in this episode (the location stamp's firstAtDealerAt).
    const again = ev(arrived({ rtLocation: { cls: 'AT_DEALER', fixAt: ARR, everAtDealer: true, arrivedAt: ARR, firstAtDealerAt: at(25, 8) } }));
    expect(arrivals(again)).toEqual([]);
    expect(again.summary.why).toEqual(['already at dealer since 11/25']);
  });
  it('MF-11: only a post of ours on the routed channel after the arrival stops it; a Relay thread row counts from the next local day', () => {
    // Relay-routed (RG WR, no Decisiv ref).
    const relay = (ledger) => arrivals(ev(arrived({ asistSrUrl: '' }), { ledger })).map((i) => i.action);
    expect(relay([lrow({ channel: 'relay', source: 'thread', what: 'facts', at: at(27, 12) + 4 * H })])).toEqual(['arrivalRequest']);
    expect(relay([lrow({ channel: 'relay', source: 'thread', what: 'facts', at: at(28, 12) })])).toEqual([]);
    expect(relay([lrow({ channel: 'relay', source: 'write_gate', what: 'facts', at: ARR + 60000 })])).toEqual([]);
    expect(relay([lrow({ channel: 'decisiv', source: 'thread', what: 'asks', at: ARR + 60000 })])).toEqual(['arrivalRequest']);
    expect(relay([lrow({ channel: 'relay', source: 'autopilot', status: 'dismissed', what: 'facts', at: at(29, 9) })])).toEqual(['arrivalRequest']);
    // Decisiv-routed: our Relay comments (Internal Only included) never cover the dealer ask; a Decisiv / DTNA post does.
    const one = (ledger) => arrivals(ev(arrived(), { ledger })).map((i) => i.action);
    expect(one([lrow({ channel: 'relay', source: 'thread', what: 'facts', at: at(28, 12) })])).toEqual(['arrivalRequest']);
    expect(one([lrow({ channel: 'relay', source: 'write_gate', what: 'facts', at: ARR + 60000 })])).toEqual(['arrivalRequest']);
    expect(one([lrow({ channel: 'decisiv', source: 'thread', what: 'asks', at: ARR + 60000 })])).toEqual([]);
    expect(one([lrow({ channel: 'dtna', source: 'thread', what: 'asks', at: ARR + 60000 })])).toEqual([]);
    expect(one([lrow({ channel: 'decisiv', source: 'thread', what: 'asks', at: ARR - 60000 })])).toEqual(['arrivalRequest']);
  });
  it('routeOf: Decisiv -> dealer, usable DTNA -> dtna, any RG WR -> relay (vendor_system / rg_only), no WR -> proposal', () => {
    const one = (row, o) => arrivals(ev(row, o))[0];
    expect(one(arrived()).ref.refMode).toBe('dealer');
    expect(one(arrived({ asistSrUrl: '', vendor: 'Amerit', vendorIntegrationType: 'Direct' })).ref)
      .toMatchObject({ refMode: 'relay', wrId: 'wr-1', vendorSync: 'vendor_system', vendor: 'Amerit' });
    expect(one(arrived({ asistSrUrl: '', vendorIntegrationType: 'None' })).ref).toMatchObject({ refMode: 'relay', vendorSync: 'rg_only' });
    const noWr = one(arrived({ asistSrUrl: '', workRequestId: '' }));
    expect(noWr.ref.refMode).toBe('proposal');
    expect(noWr.why).toContain('no Relay Garage work order');
    const dtna = arrived({ asistSrUrl: '', offsiteShopEventUrl: DTNA_URL, dtnaCaseNumber: '1234567', vendorWorkOrderId: '' });
    expect(one(dtna, { dtnaCase: { caseId: '500AbCdEfGhIjKlMnO', caseNumber: '1234567', repairOrderId: 'RO1', comments: [] } }).ref)
      .toMatchObject({ refMode: 'dtna', dtnaCaseId: '500AbCdEfGhIjKlMnO' });
    expect(one(dtna).ref).toMatchObject({ refMode: 'relay' });   // DTNA case not pulled -> the Relay WR
  });
  it('never in the G3b dealer-question return; a pending estimate means the unit is already there (G3 return, no arrival item)', () => {
    const q = ev(arrived({ estimatePendingCost: '$1,200.00', asistNotes: utcLine(at(27, 16), OEM, 'DEALERSHIP IS STILL WAITING ON APPROVAL PLEASE ADVISE') }));
    expect(q.items.map((i) => i.action)).toEqual(['dealerQuestion']);
    const g3 = ev(arrived({ estimatePendingCost: '$1,200.00' }));
    expect(g3.gate).toBe('WE_OWE_APPROVAL');
    expect(arrivals(g3)).toEqual([]);
    expect(g3.summary.why[0]).toMatch(/^already at dealer/);
  });
});
describe('MF-1: no SQL-looking text in the new autopilot modules', () => {
  // Copied verbatim from tests/autopilot-no-write.test.js item 4.
  const SQL_RE = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|REPLACE\s+INTO)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  const FILES = ['offsite-truth', 'offsite-followup', 'fu-timing', 'fu-commitments', 'fu-ledger', 'fu-asks', 'completion-evidence'];
  it('every captured table name starts with ap_ (there are none in the pure modules)', () => {
    for (const f of FILES) {
      const src = fs.readFileSync(path.join(ROOT, 'src/autopilot', f + '.js'), 'utf8');
      const names = [...src.matchAll(SQL_RE)].map((m) => m[1]).filter((t) => !/^(OR|SET)$/.test(t));
      expect(names.filter((t) => !t.startsWith('ap_')), f).toEqual([]);
      expect(names, f).toEqual([]);
    }
  });
  it('the title regex still recognizes our titles', () => {
    for (const t of ['UPDATE REQUEST - X', 'X — PARTS UPDATE REQUEST - Y', 'STATUS CHECK - U1', 'FOLLOW-UP - U1', 'CONFIRMATION NEEDED - U1', 'ETR CONFIRMATION - U1']) {
      expect(L.OUR_TITLE_RE.test(t), t).toBe(true);
    }
    expect(L.OUR_TITLE_RE.test('Please send an update request')).toBe(false);
  });
  it('the new modules require only ./* and crypto', () => {
    for (const f of FILES) {
      const src = fs.readFileSync(path.join(ROOT, 'src/autopilot', f + '.js'), 'utf8');
      const reqs = [...src.matchAll(/require\(\s*(['"])([^'"]+)\1\s*\)/g)].map((m) => m[2]);
      expect(reqs.filter((r) => !r.startsWith('./') && r !== 'crypto'), f).toEqual([]);
    }
  });
});

describe('routeOf (autopilot defects item 2, user decision 3)', () => {
  const DTNA_ID = '500AbCdEfGhIjKlMnO';
  // 521008 shape: an Amerit WR, not off-site, no Decisiv or DTNA link, reached through scope 'all' + an AI vendor case.
  const r521008 = (extra) => mkRow(Object.assign({ equipmentId: '521008', vendor: 'Amerit', vendorIntegrationType: 'Direct', workRequestId: '81739702-aaaa',
    asistSrUrl: '', lifecycleReason: 'Damaged-Moderate', offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } }, extra || {}));
  const evAll = (row, o) => ev(row, Object.assign({ aiVendorFollowUp: true, cfg: { followUp: { scope: 'all' } } }, o || {}));
  it('521008 Amerit Direct -> updateRequestRelay, refMode relay, vendor_system, stage, NOT_OFFSITE, no escalation', () => {
    const e = evAll(r521008());
    expect(e).toMatchObject({ decision: 'stage', gate: 'NOT_OFFSITE' });
    expect(e.items.map((i) => i.action)).toEqual(['updateRequestRelay']);
    const it0 = e.items[0];
    expect(it0).toMatchObject({ escalate: false, escalateReason: null });
    expect(it0.ref).toMatchObject({ refMode: 'relay', wrId: '81739702-aaaa', vendorSync: 'vendor_system', vendor: 'Amerit' });
    expect(e.summary.refMode).toBe('relay');
    expect(it0.why).not.toContain('vendor integration unknown');
  });
  it('Reach -> vendor_system; None and VendorUi -> rg_only; all still updateRequestRelay', () => {
    for (const [t, sync] of [['Reach', 'vendor_system'], ['None', 'rg_only'], ['VendorUi', 'rg_only']]) {
      const it0 = evAll(r521008({ vendorIntegrationType: t })).items[0];
      expect(it0.action, t).toBe('updateRequestRelay');
      expect(it0.ref, t).toMatchObject({ refMode: 'relay', vendorSync: sync });
    }
  });
  it("'' (unknown) with a WR -> updateRequestRelay, rg_only, why vendor integration unknown", () => {
    const it0 = evAll(r521008({ vendorIntegrationType: '' })).items[0];
    expect(it0.action).toBe('updateRequestRelay');
    expect(it0.ref).toMatchObject({ refMode: 'relay', vendorSync: 'rg_only' });
    expect(it0.why).toContain('vendor integration unknown');
  });
  it('not-integrated vendors (CEI, Ryder, DSP_ENTERED) with a WR -> updateRequestRelay, rg_only', () => {
    for (const v of ['CEI (CEI)', 'Ryder', 'DSP_ENTERED']) {
      const it0 = evAll(r521008({ vendor: v, vendorIntegrationType: 'None' })).items[0];
      expect(it0.action, v).toBe('updateRequestRelay');
      expect(it0.ref, v).toMatchObject({ refMode: 'relay', vendorSync: 'rg_only', vendor: v });
    }
  });
  it('no Relay Garage WR -> proposalText, refMode proposal, decision proposal, why no Relay Garage work order', () => {
    const e = evAll(r521008({ workRequestId: '' }));
    expect(e.decision).toBe('proposal');
    expect(e.items.map((i) => i.action)).toEqual(['proposalText']);
    expect(e.items[0].ref.refMode).toBe('proposal');
    expect(e.items[0].ref.vendorSync).toBeUndefined();
    expect(e.items[0].why).toContain('no Relay Garage work order');
  });
  it('a Decisiv ref (even with Direct) -> updateRequest, refMode dealer, unchanged', () => {
    const e = ev(mkRow({ vendorIntegrationType: 'Direct', offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } }));
    expect(e.decision).toBe('stage');
    const it0 = dealerItem(e);
    expect(it0.action).toBe('updateRequest');
    expect(it0.ref.refMode).toBe('dealer');
    expect(it0.ref.vendorSync).toBeUndefined();
    expect(render(it0)).toContain('REF: ' + EST_URL + ' \u00B7 RO 55');
  });
  it('DTNA owned + pulled with a repair order -> dtnaUpdateRequest, unchanged', () => {
    const row = mkRow({ asistSrUrl: '', offsiteShopEventUrl: DTNA_URL + '/view', dtnaCaseNumber: '1234567', vendorIntegrationType: 'Direct',
      offsiteFacts: { facts: [etrFact('2026-11-26', at(24, 9))], events: [] } });
    const e = ev(row, { dtnaCase: { caseId: DTNA_ID, caseNumber: '1234567', repairOrderId: 'ro-1', pulledAt: iso(NOW - H), comments: [] } });
    const it0 = e.items.find((i) => i.action === 'dtnaUpdateRequest');
    expect(it0).toBeTruthy();
    expect(it0.ref).toMatchObject({ refMode: 'dtna', dtnaCaseId: DTNA_ID });
  });
  it('routeOf direct: first match wins', () => {
    expect(OF.routeOf({ workRequestId: 'w' }, { ref: { estimateId: '1' } }).route).toBe('decisiv');
    expect(OF.routeOf({ workRequestId: 'w' }, { dtnaOn: true }).route).toBe('dtna');
    expect(OF.routeOf({ workRequestId: 'w', vendorIntegrationType: 'Direct' }, {})).toEqual({ route: 'relay', vendorSync: 'vendor_system', why: [] });
    expect(OF.routeOf({ workRequestId: 'w', vendorIntegrationType: 'None' }, { dtnaWhy: 'DTNA action off' }))
      .toEqual({ route: 'relay', vendorSync: 'rg_only', why: ['DTNA action off'] });
    expect(OF.routeOf({ workRequestId: '  ' }, {})).toEqual({ route: 'proposal', vendorSync: null, why: ['no Relay Garage work order'] });
  });
});

describe('FEAT-2: dealerQuestion only for a verified external message; canonical-only -> decisionNeeded', () => {
  const md = (ms) => { const d = new Date(ms); return (d.getMonth() + 1) + '/' + d.getDate(); };
  // entries: [ms, author, text, side, internal]
  const relayRow = (list, extra) => mkRow(Object.assign({
    fullConversation: list.map(([ms, who, text]) => md(ms) + ' - ' + who + ': ' + text).join('\n'),
    relayFacts: { facts: [], events: list.map(([ms, who, , side, internal]) => ({ at: iso(ms), author: who, side, role: null, internal, via: 'comment' })) },
  }, extra || {}));
  const ASK = 'Please approve the estimate so we can proceed';
  const acts = (e) => e.items.map((i) => i.action);

  it('321908 shape: canonical decisionRequired, only RelayGarage posts + a remalcol Internal Only comment -> decisionNeeded, no dealerQuestion', () => {
    const row = relayRow([
      [at(26, 9), 'RelayGarage', 'Please confirm that all repairs on this unit are complete', 'system', false],
      [at(27, 9), 'remalcol', 'Repair verification results: pending road test', 'amazon', true],
    ]);
    const e = ev(row, { canonicalUnit: { decisionRequired: true, decisionQuestion: 'Approve the road test?' } });
    expect(e).toMatchObject({ decision: 'stage', gate: 'WE_OWE_DECISION' });
    expect(acts(e)).toEqual(['decisionNeeded']);
    expect(e.items[0]).toMatchObject({
      template: 'JUSTME_QUESTION', side: 'internal', trigger: 'decision_required', why: ['canonical decision_required (no vendor message)'],
      noteSha: L.sha1('canonical|decision_required'), escalate: false,
    });
    expect(e.items[0].facts.askedSide).toBe('internal');
  });
  it('a vendor-visible Relay vendor comment that asks us -> dealerQuestion (side vendor); the same text Internal Only -> nothing', () => {
    const ext = ev(relayRow([[at(27, 9), 'COX', ASK, 'vendor', false]]));
    expect(ext.gate).toBe('WE_OWE_REPLY');
    expect(acts(ext)).toEqual(['dealerQuestion']);
    expect(ext.items[0]).toMatchObject({ side: 'vendor', trigger: null, noteAt: at(27, 9), noteSha: L.sha1(ASK), why: ['vendor comment asks us'] });
    expect(ext.items[0].facts.askedSide).toBe('vendor');
    const int = ev(relayRow([[at(27, 9), 'COX', ASK, 'vendor', true]]));
    expect(acts(int)).not.toContain('dealerQuestion');
    expect(acts(int)).not.toContain('decisionNeeded');
    // Unknown visibility (no matching relayFacts event) fails closed.
    const unk = ev(mkRow({ fullConversation: md(at(27, 9)) + ' - COX: ' + ASK }));
    expect(acts(unk)).not.toContain('dealerQuestion');
  });
  it('an Internal Only vendor comment does not back a canonical trigger -> decisionNeeded', () => {
    const e = ev(relayRow([[at(27, 9), 'COX', 'Need approval on this one', 'vendor', true]]), { canonicalUnit: { nextActionType: 'reply_to_vendor' } });
    expect(acts(e)).toEqual(['decisionNeeded']);
    expect(e.items[0]).toMatchObject({ side: 'internal', trigger: 'reply_to_vendor', gate: 'WE_OWE_REPLY' });
  });
  it('a vendor question older than our latest Relay comment is answered -> no dealerQuestion', () => {
    const e = ev(relayRow([[at(26, 9), 'COX', ASK, 'vendor', false], [at(27, 9), 'fasuser1', 'Approved, go ahead', 'amazon', false]]));
    expect(acts(e)).not.toContain('dealerQuestion');
  });
  it('canonical trigger backed by an external message newer than ours -> dealerQuestion with that side; an older one -> decisionNeeded', () => {
    const backed = ev(relayRow([[at(27, 9), 'COX', 'Unit is on the lift', 'vendor', false]]), { canonicalUnit: { awaitingReply: ['approval'] } });
    expect(acts(backed)).toEqual(['dealerQuestion']);
    expect(backed.items[0]).toMatchObject({ side: 'vendor', trigger: 'awaiting_reply', why: ['canonical awaiting_reply'] });
    const notes = [utcLine(at(26), DEALER, 'Unit is in the bay'), utcLine(at(27), US, 'Thanks, please send the estimate')].join('\n');
    const older = ev(mkRow({ asistNotes: notes }), { canonicalUnit: { decisionRequired: true } });
    expect(acts(older)).toEqual(['decisionNeeded']);
    expect(older.items[0].side).toBe('internal');
    const dq = ev(mkRow({ asistNotes: utcLine(at(26), DEALER, 'Unit is in the bay') }), { canonicalUnit: { decisionRequired: true } });
    expect(acts(dq)).toEqual(['dealerQuestion']);
    expect(dq.items[0]).toMatchObject({ side: 'dealer', trigger: 'decision_required' });
    expect(older.items[0].fingerprint).not.toBe(dq.items[0].fingerprint);
  });
  it('fix: an Internal Only comment of ours after a vendor-visible question does not answer it', () => {
    const e = ev(relayRow([[at(26, 9), 'COX', ASK, 'vendor', false], [at(27, 9), 'remalcol', 'Asked the DSP about the approval', 'amazon', true]]));
    expect(acts(e)).toEqual(['dealerQuestion']);
    expect(e.items[0]).toMatchObject({ side: 'vendor', noteAt: at(26, 9) });
  });
  it('fix: a vendor question names the vendor (row.vendor, else the author) in facts.askedBy', () => {
    expect(ev(relayRow([[at(27, 9), 'COX', ASK, 'vendor', false]])).items[0].facts.askedBy).toBe('COX');
    const named = ev(relayRow([[at(27, 9), 'jdoe', ASK, 'vendor', false]], { vendor: 'Velociti' }));
    expect(named.items[0].facts.askedBy).toBe('Velociti');
    const backed = ev(relayRow([[at(27, 9), 'jdoe', 'Unit is on the lift', 'vendor', false]], { vendor: 'Velociti' }), { canonicalUnit: { awaitingReply: ['approval'] } });
    expect(backed.items[0].facts.askedBy).toBe('Velociti');
    // A dealer note question carries no askedBy.
    expect(ev(mkRow({ asistNotes: utcLine(at(26), DEALER, 'Unit is in the bay') }), { canonicalUnit: { decisionRequired: true } }).items[0].facts.askedBy).toBeUndefined();
  });
  it('fix: a "?" vendor comment whose author matches the vendor name (not the dealer name) -> dealerQuestion', () => {
    const e = ev(relayRow([[at(27, 9), 'Velociti Svc', 'Which PO should we bill this to?', 'vendor', false]], { vendor: 'Velociti' }));
    expect(acts(e)).toEqual(['dealerQuestion']);
    expect(e.items[0]).toMatchObject({ side: 'vendor', why: ['vendor comment asks us'] });
    // Without the vendor-name match the same "?" comment is not a question to us.
    expect(acts(ev(relayRow([[at(27, 9), 'jdoe', 'Which PO should we bill this to?', 'vendor', false]], { vendor: 'Velociti' })))).not.toContain('dealerQuestion');
  });
  it('fix: gateDetail is decision_needed for a canonical-only decision, null for a dealerQuestion', () => {
    expect(ev(relayRow([[at(27, 9), 'remalcol', 'note', 'amazon', true]]), { canonicalUnit: { decisionRequired: true } }).gateDetail).toBe('decision_needed');
    expect(ev(relayRow([[at(27, 9), 'COX', ASK, 'vendor', false]])).gateDetail).toBeNull();
  });
});

// Autopilot defects item 10: retired journey WRs reach evaluate only as the internal fact priorWrs.
describe('item 10: internal.priorWrs (retired journey WRs are context, never a draft target)', () => {
  const COX = 'cox-wr-retired';
  const QUOTE = 'DUE TO INTERNAL ENGINE CONCERNS CAN NOT PROCEED. UNIT NEEDS TO BE TOWED TO A DEALERSHIP';
  const journey = () => ({ id: 'U100:ep', openedAt: at(9, 8), trackedWrId: 'wr-1', handoffs: [{ from: COX, to: 'wr-1', at: at(10, 9), basis: 'copied_from' }],
    members: [
      { wrId: COX, vendor: 'COX', kind: '1P', role: 'context', status: 'Completed', completedAt: iso(at(10, 7)), retiredAt: at(10, 9), isRepairComplete: false,
        wrCreatedAt: iso(at(9, 8)), link: { to: null, basis: 'none' },
        digest: { vendorComment: { at: at(10, 7), author: 'COX', text: QUOTE }, flags: ['AFP_DEALER_REFERRAL', 'REPAIR_COMPLETE_NO', 'REACTIVATION_NOT_ELIGIBLE'] } },
      { wrId: 'wr-1', vendor: 'VOLVO', kind: 'dealer', role: 'tracked', status: 'Scheduled', wrCreatedAt: iso(at(10, 8)), retiredAt: null, link: { to: COX, basis: 'copied_from' } },
    ] });
  const row = (extra) => mkRow(Object.assign({ vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', vendorIntegrationType: 'None', journey: journey(),
    offsiteFacts: { facts: [etrFact('2026-11-26', at(23, 9))], events: [] } }, extra || {}));
  const all = (e) => e.items;

  it('priorWrs lists the retired COX WR (internal only); it is in INTERNAL_FACT_KEYS and never in facts', () => {
    expect(OF.INTERNAL_FACT_KEYS).toContain('priorWrs');
    const e = ev(row());
    expect(all(e).length).toBeGreaterThan(0);
    for (const it of all(e)) {
      expect(it.internal.priorWrs).toEqual([{ wrId: COX, vendor: 'COX', kind: '1P', status: 'Completed', completedAt: iso(at(10, 7)),
        flags: ['AFP_DEALER_REFERRAL', 'REPAIR_COMPLETE_NO', 'REACTIVATION_NOT_ELIGIBLE'], linkBasis: 'none' }]);
      expect(Object.prototype.hasOwnProperty.call(it.facts, 'priorWrs')).toBe(false);
    }
  });
  it('no item targets the retired WR, no MCS Buddy item (dealer successor), and no vendor-facing text names it', () => {
    for (const r of [row(), row({ asistSrUrl: '' }), row({ asistSrUrl: '', workRequestId: '' })]) {
      const e = ev(r);
      expect(all(e).map((i) => i.action)).not.toContain('mcsBuddyEscalation');
      for (const it of all(e)) {
        expect(it.ref && it.ref.wrId).not.toBe(COX);
        expect(JSON.stringify(it.facts)).not.toContain(COX);
        if (it.template && RAD.FU_TEMPLATE_IDS.includes(it.template)) {
          const text = render(it, it.ref && it.ref.refMode);
          expect(text).not.toContain(COX);
          expect(text).not.toMatch(/CAN NOT PROCEED|AFP|priorWrs/);
        }
      }
    }
  });
  it('without a journey priorWrs is empty; the current WR is never listed as prior', () => {
    expect(dealerItem(ev(row({ journey: undefined }))).internal.priorWrs).toEqual([]);
    const j = journey();
    j.members[1].retiredAt = at(11, 9);
    const it = dealerItem(ev(row({ journey: j })));
    expect(it.internal.priorWrs.map((p) => p.wrId)).toEqual([COX]);
  });
});
