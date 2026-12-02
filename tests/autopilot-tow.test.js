// tests/autopilot-tow.test.js — tow WOs and the tow clock (autopilot defects FIX-PLAN item 6, ALIGNMENT FEAT-3):
// towWoOf direction on captured tow WRs (trimmed WO history, mapped through toSecondaryWR), FN TRACKING is not a
// tow, the 20 h nudge / 24 h breach clock, done on back_at_yard / dealer arrival / WR completion / Relay lines,
// the breach ref = routeOf on the tow WR (relay for Direct and None), tow-logistics comments tagged phase 'tow',
// and the G0 TOW_WO gate.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const TOW = require('../src/autopilot/tow');
const OF = require('../src/autopilot/offsite-followup');
const L = require('../src/autopilot/fu-ledger');
const mapper = require('../src/scrapers/aap_api_mapper');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const H = 3600e3;
const HIST = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/fleet-wo-history-trim.json'), 'utf8'));
// A trimmed history WR -> the raw WO search item -> the mapper's secondary WR card (the shape evaluate sees).
const card = (unit, prefix, over) => {
  const w = HIST.units.find((u) => u.unit === unit).wrs.find((x) => x.wrId.startsWith(prefix));
  const wo = {
    id: w.wrId, workRequestId: w.wrId, vendor: w.vendor, category: w.category, title: w.title, vendorIntegrationType: w.vendorIntegrationType,
    createdDateTime: Date.parse(w.created), scheduledDateTime: Date.parse(w.created), status: { description: { value: 'SCHEDULED' } },
    suggestedItems: w.level1.map((l1, i) => ({ level1: l1, level2: w.level2[i] || null })), destination: w.destination || null,
  };
  return Object.assign(mapper.toSecondaryWR(wo, null, { wrType: 'unplanned' }), over || {});
};
const T0 = Date.parse('2026-11-27T14:00:00Z');
const towCard = (over) => Object.assign({
  workRequestId: 'tow-750793ca', vendor: 'FLEETNET', vendorCode: 'FLEETNET', vendorIntegrationType: 'Direct', level1: 'Tow', level2: 'Mechanical Issue',
  wrTitle: 'TOW 321908 to Example Truck Center', serviceCategory: 'UNPLANNED', _wrType: 'unplanned', serviceState: 'Scheduled', completed: '',
  wrCreatedAt: new Date(T0).toISOString(), created: new Date(T0).toISOString(), destinationStreet: '125 Example St', destinationCity: 'Dunmore',
}, over || {});
const repairRow = (over) => Object.assign({
  equipmentId: 'U321908', workRequestId: '983a3fb5', vendor: 'Volvo (ASIST)', vendorCode: 'VOLVO', vendorIntegrationType: 'None', level1: 'Electrical',
  wrTitle: 'DEALER EVENT: WIPERS', serviceCategory: 'UNPLANNED', serviceState: 'Scheduled', created: '2026-11-24T15:44:32Z', lifecycleState: 'Unavailable',
  lifecycleReason: 'Offsite Shop Repair', asistSrUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/21503087', dealerName: 'Example Truck Center',
  offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] }, _secondaryWRs: [towCard()],
}, over || {});
const towPrimary = (over) => Object.assign({}, towCard(), {
  equipmentId: 'U321908', lifecycleState: 'Unavailable', lifecycleReason: 'Offsite Shop Repair', asistSrUrl: 'https://volvopg.asist.decisiv.net/fleet/estimates/21503087',
  dealerName: 'Example Truck Center', offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] }, _secondaryWRs: [],
}, over || {});
const evAt = (row, hours, o) => OF.evaluate(Object.assign({ row, canonicalUnit: {}, decisivCase: null, ledger: [], commitments: [], partsEtas: [],
  caseReasons: [], aiVendorFollowUp: false, now: T0 + hours * H, cfg: {} }, o || {}));
const towItem = (e) => e.items.find((i) => i.action === 'towCheck') || null;

describe('towWoOf on the captured tow WRs', () => {
  it('ABE40 / EOFE01 AMAZON_FACILITY destinations -> return-to-yard; "125 Monahan St, Dunmore" (type/code null) -> to-dealer', () => {
    expect(TOW.towWoOf(card('321963', 'e719ccb4'))).toMatchObject({ isTow: true, direction: 'return-to-yard', to: 'ABE40' });
    expect(TOW.towWoOf(card('321963', '328c1258'))).toMatchObject({ isTow: true, direction: 'return-to-yard', to: 'EOFE01' });
    const dealer = TOW.towWoOf(card('39351', '2d1e4c76'));
    expect(dealer).toMatchObject({ isTow: true, direction: 'to-dealer' });
    expect(dealer.to).toMatch(/Monahan|Dunmore/i);
    expect(dealer.createdAt).toBe(Date.parse('2026-10-20T00:09:46.636Z'));
  });
  it('both ends Amazon facilities -> yard-to-yard; no destination -> unknown', () => {
    expect(TOW.towWoOf(Object.assign(card('324040', 'd0a342cc'), { reportedLocationType: 'AMAZON_FACILITY', reportedLocationName: 'ABE40' })))
      .toMatchObject({ direction: 'yard-to-yard', from: 'ABE40', to: 'MIMY01' });
    expect(TOW.towWoOf({ level1: 'Tow' })).toMatchObject({ isTow: true, direction: 'unknown', createdAt: null });
  });
  it('"FN TRACKING" (FLEETNET, None, Body) is not a tow', () => {
    expect(TOW.towWoOf(card('B12263', 'a85cb32e')).isTow).toBe(false);
    expect(TOW.towWrOf({ workRequestId: 'x', vendor: 'FLEETNET', level1: 'Body', wrTitle: 'FN TRACKING', serviceState: 'Scheduled' })).toBe(null);
  });
  it('towWrOf: the open tow primary first, else the newest open tow secondary; a completed tow never counts', () => {
    expect(TOW.towWrOf(towPrimary())).toMatchObject({ primary: true });
    const r = repairRow({ _secondaryWRs: [towCard({ workRequestId: 'old', wrCreatedAt: new Date(T0 - 5 * H).toISOString() }), towCard(), towCard({ workRequestId: 'done', completed: new Date(T0).toISOString() })] });
    expect(TOW.towWrOf(r)).toMatchObject({ primary: false, wr: { workRequestId: 'tow-750793ca' } });
    expect(TOW.towWrOf(repairRow({ _secondaryWRs: [] }))).toBe(null);
  });
});

describe('tow clock (towNudgeHours 20, towBreachHours 24, wall clock from the tow WR creation)', () => {
  const clock = (h, row, w) => TOW.towClock({ row: row || repairRow(), towWr: w || towCard(), now: T0 + h * H, cfg: {} });
  it('19 h -> nothing; 21 h -> nudge; 25 h -> breach', () => {
    expect(clock(19).stage).toBe(null);
    expect(clock(21)).toMatchObject({ stage: 'nudge', hours: 21 });
    expect(clock(25)).toMatchObject({ stage: 'breach', hours: 25 });
    expect(TOW.towClock({ row: repairRow(), towWr: towCard(), now: T0 + 7 * H, cfg: { towNudgeHours: 6, towBreachHours: 12 } }).stage).toBe('nudge');
  });
  it('done: back_at_yard for a yard tow, a genuine dealer arrival for a to-dealer tow, WR completed / retired, Relay tow-done or "confirm all repairs" lines', () => {
    const yard = towCard({ destinationType: 'AMAZON_FACILITY', destinationName: 'ABE40', destinationStreet: undefined, destinationCity: undefined });
    expect(TOW.towProgress({ row: repairRow({ rtLocation: { cls: 'AT_YARD', fixAt: T0 + 3 * H } }), towWr: yard, now: T0 + 25 * H })).toMatchObject({ done: true, doneBasis: 'back_at_yard' });
    expect(TOW.towProgress({ row: repairRow({ rtLocation: { cls: 'AT_YARD', fixAt: T0 - 3 * H } }), towWr: yard, now: T0 + 25 * H }).done).toBe(false);
    expect(TOW.towProgress({ row: repairRow({ rtLocation: { cls: 'AT_DEALER', arrivedAt: T0 + 4 * H } }), towWr: towCard(), now: T0 + 25 * H }).doneBasis).toBe('arrived_dealer');
    expect(TOW.towProgress({ row: repairRow({ rtLocation: { cls: 'AT_DEALER', everAtDealer: true, arrivedAt: null } }), towWr: towCard(), now: T0 + 25 * H }).done).toBe(false);
    expect(TOW.towProgress({ row: repairRow(), towWr: towCard({ completed: new Date(T0 + H).toISOString() }), now: T0 + 25 * H }).doneBasis).toBe('wr_closed');
    expect(TOW.towProgress({ row: repairRow({ journey: { id: 'j', members: [{ wrId: 'tow-750793ca', retiredAt: T0 + H }] } }), towWr: towCard(), now: T0 + 25 * H }).doneBasis).toBe('wr_closed');
    expect(TOW.towProgress({ row: repairRow(), towWr: towCard({ fullConversation: 'Conversation\n11/27 - FLEETNET: Tow completed, unit dropped off at dealer' }), now: T0 + 25 * H }).doneBasis).toBe('relay_tow_done');
    expect(TOW.towProgress({ row: repairRow({ fullConversation: 'Conversation\n11/28 - RelayGarage: Please confirm that all repairs on this work request are complete' }), towWr: towCard(), now: T0 + 25 * H }).doneBasis).toBe('relay_confirm_repairs');
    expect(clock(25, repairRow({ rtLocation: { cls: 'AT_DEALER', arrivedAt: T0 + 4 * H } })).stage).toBe(null);
  });
});

describe('evaluate: the towCheck item', () => {
  it('21 h: an internal card (no asks, no escalation, nothing vendor-visible); 19 h: no item', () => {
    expect(towItem(evAt(repairRow(), 19))).toBe(null);
    const it = towItem(evAt(repairRow(), 21));
    expect(it).toMatchObject({ action: 'towCheck', template: 'TOW_CHECK', asks: [], escalate: false, escalateReason: null,
      ref: { refMode: 'internal', wrId: 'tow-750793ca' }, facts: { unit: 'U321908', towWrId: 'tow-750793ca', towDirection: 'to-dealer', towHours: 21, towStage: 'nudge' } });
    expect(it.why[0]).toMatch(/^tow WR created 11\/27 9:00 AM, 21 h ago, no pickup\/completion seen$/);
    expect(it.fingerprint).toBe(L.sha1(OF.journeyKeyOf(repairRow()) + '|towCheck|tow-750793ca|nudge'));
  });
  it('25 h, Direct FLEETNET tow WR: escalates (tow_overdue) with a relay ref on the tow WR, vendor_system', () => {
    const it = towItem(evAt(repairRow(), 25));
    expect(it).toMatchObject({ escalate: true, escalateReason: 'tow_overdue', asks: [{ key: 'CURRENT_STATUS', text: 'PLEASE CONFIRM TOW ETA / PICKUP STATUS' }],
      ref: { refMode: 'relay', wrId: 'tow-750793ca', vendorSync: 'vendor_system', vendor: 'FLEETNET' } });
    expect(it.why).not.toContain('tow vendor not integrated: also call the tow provider');
    expect(it.fingerprint).not.toBe(towItem(evAt(repairRow(), 21)).fingerprint);
  });
  it('25 h, None tow WR: still relay (rg_only), never proposal, with "also call the tow provider"', () => {
    const it = towItem(evAt(repairRow({ _secondaryWRs: [towCard({ vendorIntegrationType: 'None' })] }), 25));
    expect(it.ref).toMatchObject({ refMode: 'relay', wrId: 'tow-750793ca', vendorSync: 'rg_only' });
    expect(it.why).toContain('tow vendor not integrated: also call the tow provider');
  });
  it('the item rides along with the repair WR outcome (AWAITING_TOW etc.) and stops once the tow is done', () => {
    const e = evAt(repairRow(), 25);
    expect(e.gate).not.toBe('TOW_WO');
    expect(e.items.filter((i) => i.action === 'towCheck')).toHaveLength(1);
    expect(towItem(evAt(repairRow({ rtLocation: { cls: 'AT_DEALER', arrivedAt: T0 + 4 * H } }), 25))).toBe(null);
    // A not-offsite unit keeps its NOT_OFFSITE gate and still gets the tow clock.
    const ns = evAt(repairRow({ asistSrUrl: '', lifecycleReason: '' }), 25);
    expect(ns.gate).toBe('NOT_OFFSITE');
    expect(towItem(ns)).toBeTruthy();
  });
});

describe('G0 TOW_WO', () => {
  it('a tow primary with no open repair WR -> watch TOW_WO with only the tow-clock item', () => {
    const e = evAt(towPrimary(), 25, { canonicalUnit: { decisionRequired: true } });
    expect(e).toMatchObject({ decision: 'watch', gate: 'TOW_WO', watch: { reason: 'TOW_WO' } });
    expect(e.items.map((i) => i.action)).toEqual(['towCheck']);
    expect(evAt(towPrimary(), 2).items).toEqual([]);
  });
  it('a tow primary with an open repair secondary or an open journey member is not TOW_WO', () => {
    const rep = Object.assign({}, repairRow(), { _secondaryWRs: undefined });
    expect(evAt(towPrimary({ _secondaryWRs: [rep] }), 25).gate).not.toBe('TOW_WO');
    expect(evAt(towPrimary({ journey: { id: 'U321908:x', members: [{ wrId: '983a3fb5', kind: 'dealer', role: 'tracked', status: 'Scheduled' }, { wrId: 'tow-750793ca', kind: 'tow', role: 'tow' }] } }), 25).gate)
      .not.toBe('TOW_WO');
    expect(evAt(towPrimary({ journey: { id: 'U321908:x', members: [{ wrId: '983a3fb5', kind: 'dealer', role: 'context', retiredAt: 1 }] } }), 25).gate).toBe('TOW_WO');
  });
});

describe('tow-logistics comments are phase tow (never an external vendor question)', () => {
  it('isTowLogistics: ETA / driver / pickup wording while a tow WR is open, or any vendor comment on a tow WR', () => {
    expect(TOW.isTowLogistics({ side: 'vendor', text: 'Driver is en route, tow ETA 3 PM' }, { openTow: true })).toBe(true);
    // No open tow WR on the row: the wording rule does not apply.
    expect(TOW.isTowLogistics({ side: 'vendor', text: 'Driver is en route, tow ETA 3 PM' })).toBe(false);
    // A question on a non-tow WR is never tow logistics, even with a tow WR open.
    expect(TOW.isTowLogistics({ side: 'vendor', text: 'Estimate attached, please approve. Towing company dropped it off yesterday.' }, { openTow: true, question: true })).toBe(false);
    expect(TOW.isTowLogistics({ side: 'vendor', text: 'Can you approve the estimate?' })).toBe(false);
    expect(TOW.isTowLogistics({ side: 'vendor', text: 'Can you approve the estimate?' }, { towWr: true })).toBe(true);
    expect(TOW.isTowLogistics({ side: 'amazon', text: 'please send it' }, { towWr: true })).toBe(false);
  });
  it('fu-ledger.relayMessages tags them phase tow, so isExternalVendorMsg is false', () => {
    const at = Date.parse('2026-11-27T15:00:00Z');
    const d = new Date(at);
    const md = (d.getMonth() + 1) + '/' + d.getDate();
    const row = repairRow({
      fullConversation: 'Conversation\n' + md + ' - Example Truck Center: Waiting on the tow truck, tow ETA tomorrow\n' + md + ' - Example Truck Center: Can you approve the estimate?',
      relayFacts: { facts: [], events: [
        { via: 'comment', at: new Date(at).toISOString(), author: 'Example Truck Center', side: 'vendor', internal: false },
        { via: 'comment', at: new Date(at + 60e3).toISOString(), author: 'Example Truck Center', side: 'vendor', internal: false },
      ] },
    });
    const msgs = L.relayMessages(row, { now: at + H });
    const tow = msgs.find((m) => /tow truck/.test(m.text));
    const ask = msgs.find((m) => /approve/.test(m.text));
    expect([tow.phase, L.isExternalVendorMsg(tow)]).toEqual(['tow', false]);
    expect([ask.phase, L.isExternalVendorMsg(ask)]).toEqual([undefined, true]);
  });
  it('review fix: a dealer approval question on a repair WR that mentions a tow or a pickup still stages dealerQuestion', () => {
    const at = Date.parse('2026-11-27T15:00:00Z');
    const d = new Date(at);
    const md = (d.getMonth() + 1) + '/' + d.getDate();
    const ASKS = [
      'Repairs complete, ready for pick up the unit. Please advise',
      'Can you approve the estimate? Unit is ready to pick up the truck after.',
      'Estimate attached, please approve. Towing company dropped it off yesterday.',
      'Please advise if you want us to proceed, the tow driver left the keys',
    ];
    for (const text of ASKS) {
      // With the open tow secondary (repairRow default) and with no tow WR at all.
      for (const sec of [undefined, []]) {
        const row = repairRow(Object.assign({
          offsiteStage: 'repair', offsiteStageSince: '2026-11-25T14:00:00Z',
          fullConversation: 'Conversation\n' + md + ' - Example Truck Center: ' + text,
          relayFacts: { facts: [], events: [{ via: 'comment', at: new Date(at).toISOString(), author: 'Example Truck Center', side: 'vendor', internal: false }] },
        }, sec ? { _secondaryWRs: sec } : {}));
        const m = L.relayMessages(row, { now: at + H })[0];
        expect([text, m.phase, L.isExternalVendorMsg(m)]).toEqual([text, undefined, true]);
        expect(evAt(row, 2).items.map((i) => i.action)).toContain('dealerQuestion');
      }
    }
    // Tow wording with no question and no open tow WR is not tagged either.
    const plain = repairRow({
      _secondaryWRs: [],
      fullConversation: 'Conversation\n' + md + ' - Example Truck Center: Towing company dropped it off yesterday',
      relayFacts: { facts: [], events: [{ via: 'comment', at: new Date(at).toISOString(), author: 'Example Truck Center', side: 'vendor', internal: false }] },
    });
    expect(L.relayMessages(plain, { now: at + H })[0].phase).toBeUndefined();
  });
});
