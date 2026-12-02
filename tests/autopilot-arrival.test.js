// tests/autopilot-arrival.test.js — autopilot defects item 7 (defect 4): no false "just arrived" on a unit already
// at the dealer (321838), one routed ARRIVAL_DIAG_ETA request on a genuine first arrival, and a journey handoff
// (324040: dealer WR created, unit still at the yard) is never an arrival. Synthetic people only.
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ARR = require('../src/autopilot/arrival');
const OF = require('../src/autopilot/offsite-followup');
const L = require('../src/autopilot/fu-ledger');

const H = 3600e3;
const at = (mo, d, h = 10, m = 0) => new Date(2026, mo - 1, d, h, m).getTime();
const iso = (ms) => new Date(ms).toISOString();
const utcLine = (ms, who, text) => iso(ms).slice(0, 16).replace('T', ' ') + ' ' + who + ': ' + text;
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/900100';
const UPTIME = 'Agent Uptime (Originator: Uptime Center)';
const DEALER = 'Pat Advisor (Example Truck Center)';
const etrFact = (ymd, t) => ({ source: 'decisiv', side: 'dealer', via: 'note', kind: 'etcMention', etcKind: 'repairCompletion', value: ymd, at: iso(t) });

// 321838: GPS "arrived" 11/30 11:14 AM after a flap; WO 10/26; 11/24 Uptime note says the unit is actively in repair.
const ARR_321838 = Date.parse('2026-11-30T16:14:59Z');
const NOW_321838 = Date.parse('2026-11-30T18:55:00Z');
function row321838(extra) {
  return Object.assign({
    equipmentId: '321838', workRequestId: 'wr-321838', created: iso(at(10, 26, 9)), lifecycleState: 'Unavailable', lifecycleReason: 'Offsite Shop Repair',
    dealerName: "Bergey's Truck Centers", vendor: 'Volvo (ASIST)', vendorIntegrationType: 'None', savedPrimaryComponent: 'Engine', asistSrUrl: EST_URL,
    offsiteStage: '', offsiteStageSince: null, offsiteFacts: { facts: [etrFact('2026-12-04', at(11, 24, 9))], events: [] }, relayFacts: { facts: [], events: [] },
    asistNotes: utcLine(at(11, 24, 11), UPTIME, 'spoke to Brad unit is actively in repair, parts arrived'),
    rtLocation: { cls: 'AT_DEALER', source: 'AAP GPS', fixAt: ARR_321838, everAtDealer: true, arrivedAt: ARR_321838 },
  }, extra || {});
}
const input = (row, o) => Object.assign({ row, canonicalUnit: {}, decisivCase: null, ledger: [], commitments: [], partsEtas: [],
  caseReasons: [], aiVendorFollowUp: false, now: NOW_321838, cfg: {} }, o || {});
const arrivals = (e) => e.items.filter((i) => /^arrival/.test(i.action));

describe('arrivalState (pure)', () => {
  const A0 = at(11, 27, 14, 5);
  const loc = (o) => Object.assign({ cls: 'AT_DEALER', fixAt: A0, everAtDealer: true, arrivedAt: A0 }, o || {});
  const st = (o) => ARR.arrivalState(Object.assign({ row: {}, notes: [], relayMsgs: [], loc: loc(), episode: { startMs: at(11, 20) } }, o || {}));
  it('no GPS arrival -> nothing; no prior evidence -> a first arrival at arrivedAt', () => {
    expect(st({ loc: loc({ arrivedAt: null }) })).toEqual({ firstArrivalAt: null, alreadyPresent: false, since: null, basis: [] });
    expect(st()).toEqual({ firstArrivalAt: A0, alreadyPresent: false, since: null, basis: [] });
  });
  it('an earlier GPS dealer presence in the episode (firstAtDealerAt) -> already present since then', () => {
    expect(st({ loc: loc({ firstAtDealerAt: A0 - 5 * H }) })).toMatchObject({ alreadyPresent: true, firstArrivalAt: null, since: A0 - 5 * H, basis: ['earlier GPS arrival'] });
  });
  it('dealer notes and dealer stage text count only after the last tow-request template; Amazon / Uptime "in repair" reports count; questions do not', () => {
    const tow = { at: A0 - 30 * H, side: 'oem', location: 'Originator: Uptime Center', text: 'FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP. Please assign to tow' };
    const dealerBefore = { at: A0 - 40 * H, side: 'dealer', location: 'Example Truck Center', text: 'We can take the unit tomorrow' };
    expect(st({ notes: [dealerBefore, tow] }).alreadyPresent).toBe(false);
    // Pinned (plan: CE.arrivalEvidence counts any dealer-authored note after the last tow template): with no tow
    // template, a dealer note before the GPS arrival, even a scheduling one, counts as presence.
    expect(st({ notes: [dealerBefore] })).toMatchObject({ alreadyPresent: true, basis: ['dealer note'] });
    const dealerAfter = { at: A0 - 2 * H, side: 'dealer', location: 'Example Truck Center', text: 'Unit is in our bay, starting diag' };
    expect(st({ notes: [tow, dealerAfter] })).toMatchObject({ alreadyPresent: true, basis: ['dealer note'] });
    expect(st({ notes: [{ at: A0 + H, side: 'dealer', location: 'Example Truck Center', text: 'checked in' }] }).alreadyPresent).toBe(false);
    const us = { at: A0 - 72 * H, side: 'amazon', location: 'Amazon Logistics', text: 'Called the dealer, the unit is actively in repair.' };
    expect(st({ notes: [us] })).toMatchObject({ alreadyPresent: true, basis: ['note reports unit in repair'] });
    const ask = { at: A0 - 72 * H, side: 'amazon', location: 'Amazon Logistics', text: 'Can you confirm the unit is in the shop?' };
    expect(st({ notes: [ask] }).alreadyPresent).toBe(false);
    const towLogistics = { at: A0 - 3 * H, side: 'oem', location: 'Originator: Uptime Center', text: 'ABC Towing will be towing unit, it is still at the dealer' };
    expect(st({ notes: [towLogistics] }).alreadyPresent).toBe(false);
  });
  it('Relay: an external vendor comment before the arrival counts; Internal Only, tow-phase, tow wording and later comments do not', () => {
    const v = (o) => Object.assign({ at: A0 - 6 * H, side: 'vendor', author: 'Shop Advisor', text: 'Diag started', internal: false }, o);
    expect(st({ relayMsgs: [v()] })).toMatchObject({ alreadyPresent: true, basis: ['vendor comment'] });
    expect(st({ relayMsgs: [v({ internal: true })] }).alreadyPresent).toBe(false);
    expect(st({ relayMsgs: [v({ internal: null })] }).alreadyPresent).toBe(false);
    expect(st({ relayMsgs: [v({ phase: 'tow', text: 'Driver en route' })] }).alreadyPresent).toBe(false);
    expect(st({ relayMsgs: [v({ text: 'Tow ETA 2 hours' })] }).alreadyPresent).toBe(false);
    expect(st({ relayMsgs: [v({ at: A0 + H })] }).alreadyPresent).toBe(false);
    // A thread row with a synthetic noon time counts only from an earlier local day.
    expect(st({ relayMsgs: [v({ at: at(11, 27, 12), atFallback: true })] }).alreadyPresent).toBe(false);
    expect(st({ relayMsgs: [v({ at: at(11, 26, 12), atFallback: true })] }).alreadyPresent).toBe(true);
    const ours = { at: A0 - 20 * H, side: 'amazon', author: 'zsantiag', text: 'unit is actively in repair per dealer', internal: true };
    expect(st({ relayMsgs: [ours] })).toMatchObject({ alreadyPresent: true, basis: ['comment reports unit in repair'] });
  });
  it('check-in, a dealer stage, the resolved stage at diagnosis or later, an estimate or approval; case creation never', () => {
    expect(st({ dcEntry: { checkedInAt: iso(A0 - 2 * H) } }).basis).toEqual(['Decisiv checked in']);
    expect(st({ dcEntry: { checkedInAt: iso(A0 + 2 * H) } }).alreadyPresent).toBe(false);
    expect(st({ row: { offsiteStage: 'diagnosis', offsiteStageSince: iso(A0 - 24 * H) } }).basis).toEqual(['dealer stage diagnosis']);
    expect(st({ row: { offsiteStage: 'arrival', offsiteStageSince: iso(A0 + H) } }).alreadyPresent).toBe(false);
    expect(st({ row: { offsiteStage: 'arrival' } }).alreadyPresent).toBe(false);        // undated check-in may follow this arrival
    expect(st({ row: { offsiteStage: 'repair' } })).toMatchObject({ alreadyPresent: true, since: null, basis: ['dealer stage repair'] });
    expect(st({ stage: { value: 'repair', at: A0 - 48 * H } }).basis).toEqual(['stage repair']);
    expect(st({ stage: { value: 'arrival', at: A0 - 48 * H } }).alreadyPresent).toBe(false);
    expect(st({ approval: { state: 'approved', at: null } }).basis).toEqual(['estimate approved']);
    expect(st({ approval: { state: 'none' }, estimates: [{ at: A0 - 3 * H }] }).basis).toEqual(['estimate on the case']);
    expect(st({ approval: { state: 'none' }, estimates: [{ at: null }] }).basis).toEqual(['estimate on the case']);
    // An estimate the dealer submits after this arrival answers the ask; it is not prior presence.
    expect(st({ approval: { state: 'none' }, estimates: [{ at: A0 + 3 * H }] }).alreadyPresent).toBe(false);
    expect(st({ row: { created: iso(at(10, 26)), wrCreatedAt: iso(at(11, 25)) } }).alreadyPresent).toBe(false);
    // Evidence from before the episode window does not count.
    expect(st({ dcEntry: { checkedInAt: iso(at(11, 1)) } }).alreadyPresent).toBe(false);
  });
});

describe('evaluate: 321838, a fresh first arrival, and a 324040 journey handoff', () => {
  it('321838 (WO 10/26, 11/24 Uptime "actively in repair", canonical repair_in_progress) -> already present, no arrival item', () => {
    for (const r of [row321838(), row321838({ rtLocation: Object.assign({}, row321838().rtLocation, { firstAtDealerAt: Date.parse('2026-11-30T11:38:59Z') }) })]) {
      const e = OF.evaluate(input(r, { canonicalUnit: { repairPhase: 'repair_in_progress' } }));
      expect(arrivals(e)).toEqual([]);
      expect(e.summary.why).toEqual(['already at dealer since 11/24']);
    }
  });
  it('a fresh unit with a confirmed first arrived_dealer and no prior evidence -> one arrivalRequest, routed', () => {
    const fresh = (extra) => row321838(Object.assign({ asistNotes: '' }, extra || {}));
    const one = (r) => { const a = arrivals(OF.evaluate(input(r))); expect(a.length).toBe(1); return a[0]; };
    const dec = one(fresh());
    expect(dec).toMatchObject({ action: 'arrivalRequest', template: 'ARRIVAL_DIAG_ETA', ref: { refMode: 'dealer' }, fingerprint: L.sha1('wr-321838:900100|arrival') });
    expect(dec.asks.map((a) => a.key)).toEqual(['DIAGNOSIS', 'ESTIMATE_ETA']);
    expect(one(fresh({ asistSrUrl: '', vendor: 'Amerit', vendorIntegrationType: 'Direct' })).ref).toMatchObject({ refMode: 'relay', vendorSync: 'vendor_system' });
    expect(one(fresh({ asistSrUrl: '', vendorIntegrationType: 'None' })).ref).toMatchObject({ refMode: 'relay', vendorSync: 'rg_only' });
    expect(one(fresh({ asistSrUrl: '', workRequestId: '' })).ref.refMode).toBe('proposal');
  });
  it('324040: dealer WR d2b97974 created after the COX WR (journey handoff), unit still at MIMY01 -> no arrival', () => {
    const journey = { id: 'ep-324040', openedAt: at(11, 18), trackedWrId: 'd2b97974',
      members: [{ wrId: '3175f2e7', vendor: 'COX', kind: '1P', role: 'context', wrCreatedAt: iso(at(11, 18)) },
        { wrId: 'd2b97974', vendor: 'VOLVO', kind: 'dealer', role: 'tracked', wrCreatedAt: iso(at(11, 28)), copiedFrom: '3175f2e7' }],
      handoffs: [{ from: '3175f2e7', to: 'd2b97974', at: at(11, 28), basis: 'copied_from' }] };
    const r = row321838({ equipmentId: '324040', workRequestId: 'd2b97974', asistNotes: '', domicileSite: 'MIMY01', journey,
      rtLocation: { cls: 'AT_YARD', source: 'AAP geofence', fixAt: NOW_321838 - H, everAtDealer: false, arrivedAt: null, leftYard: false, leftYardAt: null } });
    expect(arrivals(OF.evaluate(input(r)))).toEqual([]);
    expect(ARR.arrivalState({ row: r, notes: [], relayMsgs: [], loc: r.rtLocation, journey })).toEqual({ firstArrivalAt: null, alreadyPresent: false, since: null, basis: [] });
  });
});
