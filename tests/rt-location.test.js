// tests/rt-location.test.js — location classifier and row stamp (design §16; plan item 12; MF-4, MF-5, MF-9).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { createRequire } from 'module';
import * as u320170 from './fixtures/repair-timeline/u320170.js';
import { freshDb, engine, rtStore } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const LOC = require('../src/repair-timeline/location');
const B = require('../src/repair-timeline/build');
const CFG = require('../src/repair-timeline/config');
const CE = require('../src/autopilot/completion-evidence');

const MIN = 60e3;
const H = 60 * MIN;
const NOW = Date.parse('2026-11-29T15:00:00Z');
const ABE = { lat: 40.6593, lng: -75.4902 };
const DUNMORE = { lat: 41.4198, lng: -75.6324 };
const EST = '20945735';
const EST_URL = 'https://volvopg.asist.decisiv.net/fleet/estimates/' + EST;
const cfg = CFG.resolve({});

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('loc'); });

function row(over) {
  return Object.assign({
    equipmentId: 'U1', lifecycleState: 'Unavailable', lifecycleReason: 'Offsite Shop Repair', domicileSite: 'ABE40',
    dealerName: 'M & K Truck Centers - Dunmore, PA (Volvo)', vendor: 'Volvo (ASIST)', offsiteShopEventUrl: EST_URL,
  }, over || {});
}
const stores = { decisivCaseCache: { [EST]: { estimateId: EST, dealerName: 'M & K Truck Centers - Dunmore, PA (Volvo)', dealerShortName: 'M & K Truck Centers', dealerCity: 'Dunmore', dealerState: 'PA' } } };
function deps(over) {
  return Object.assign({
    reverseGeocodeGps: vi.fn(async () => ({ locCity: 'Dunmore', locState: 'PA' })),
    aperiaSession: { status: vi.fn(() => ({ ok: true, state: 'connected' })) },
    aperiaClient: { lookupUnit: vi.fn(async () => ({ ok: false, code: 'APERIA_UNIT_NOT_FOUND' })) },
    log: { info() {}, warn() {}, debug() {} },
  }, over || {});
}
const gps = (p, at) => ({ assetLatLng: { lat: p.lat, lng: p.lng }, assetGeofenceAt: new Date(at).toISOString(), assetGeofence: '' });
const geo = (name, at) => ({ assetGeofence: name, assetGeofenceAt: new Date(at).toISOString(), assetLatLng: null });
const locOf = (id) => (rtStore.getUnitState(id) || {}).location || {};
async function cycles(list, d, extra) {
  let t = NOW;
  let last = null;
  for (const over of list) {
    last = await LOC.refresh({ rows: [row(typeof over === 'function' ? over(t) : over)], now: t, cfg, stores, deps: d, ...(extra || {}) });
    t += 5 * MIN;
  }
  return last;
}

describe('AAP source', () => {
  it('a fresh AAP geofence wins and AAP assetLatLng with a fresh time is a GPS fix (no Aperia call)', async () => {
    const d = deps();
    expect(LOC.aapFix(row(geo('ABE40', NOW - H)), NOW, 24 * H)).toMatchObject({ kind: 'geofence', source: 'AAP geofence' });
    expect(LOC.aapFix(row(gps(ABE, NOW - H)), NOW, 24 * H)).toMatchObject({ kind: 'gps', source: 'AAP GPS', lat: ABE.lat });
    await cycles([(t) => geo('ABE40', t - MIN), (t) => geo('ABE40', t - MIN)], d);
    expect(locOf('U1')).toMatchObject({ cls: 'AT_YARD', source: 'AAP geofence' });
    await cycles([(t) => gps(ABE, t - MIN)], d);
    expect(d.aperiaClient.lookupUnit).not.toHaveBeenCalled();
    expect(d.reverseGeocodeGps).not.toHaveBeenCalled();
  });
  it('no timestamp -> stale; a fix older than staleHours -> stale; placeholder / 0,0 GPS rejected', () => {
    expect(LOC.aapFix(row({ assetGeofence: 'ABE40', assetGeofenceAt: '' }), NOW, 24 * H)).toEqual({ stale: true, at: null });
    expect(LOC.aapFix(row(geo('ABE40', NOW - 25 * H)), NOW, 24 * H).stale).toBe(true);
    expect(LOC.aapFix(row({ assetLatLng: { lat: -11.11111, lng: 11.11111 }, assetGeofenceAt: new Date(NOW).toISOString() }), NOW, 24 * H)).toBe(null);
    expect(LOC.aapFix(row({ assetLatLng: { lat: 0, lng: 0 }, assetGeofenceAt: new Date(NOW).toISOString() }), NOW, 24 * H)).toBe(null);
    expect(LOC.validGps(ABE.lat, ABE.lng)).toBe(true);
  });
  it('epoch ms and ISO fix times both read as a fresh fix (epoch seconds are normalised in aap_api, see aap-api-build-fleet)', () => {
    const at = NOW - H;
    for (const v of [Math.floor(at / 1000) * 1000, new Date(at).toISOString()]) {
      expect(LOC.aapFix(row({ assetGeofence: 'ABE40', assetGeofenceAt: v }), NOW, 24 * H).kind).toBe('geofence');
    }
  });
});

describe('MF-5: AT_DEALER by geofence only with the dealer token or the dealer city', () => {
  const info = (o) => Object.assign({ domicile: 'ABE40', tokens: LOC.dealerTokens(['M & K Truck Centers - Dunmore, PA (Volvo)', 'Volvo (ASIST)']), city: 'Dunmore' }, o || {});
  it('tow yard / truck stop / other vendor -> not a dealer; the dealer token or city -> dealer; Amazon site -> yard', () => {
    expect(LOC.dealerTokens(['M & K Truck Centers - Dunmore, PA (Volvo)', 'Volvo (ASIST)'])).toEqual([]);
    expect(LOC.geofenceKind('Mechanics Plus Towing Yard', info())).toBe('');
    expect(LOC.geofenceKind('Pilot Travel Center 123', info())).toBe('');
    expect(LOC.geofenceKind('Volvo Truck Center Allentown', info())).toBe('');
    expect(LOC.geofenceKind('Dunmore Service Lot', info())).toBe('dealer');
    expect(LOC.geofenceKind("Bergey's Truck Centers", { tokens: LOC.dealerTokens(["Bergey's Truck Centers - Avon, MA"]) })).toBe('dealer');
    expect(LOC.geofenceKind('ABE40', info())).toBe('yard');
    expect(LOC.geofenceKind('ROC5', info())).toBe('yard');
  });
  it('end to end: a tow-yard geofence confirms ELSEWHERE, a dealer-token geofence confirms AT_DEALER', async () => {
    await cycles([(t) => geo('Mechanics Plus Towing Yard', t - MIN), (t) => geo('Mechanics Plus Towing Yard', t - MIN)], deps());
    expect(locOf('U1').cls).toBe('ELSEWHERE');
    expect(locOf('U1').everAtDealer).toBeFalsy();
    freshDb('loc2');
    const r2 = { dealerName: "Bergey's Truck Centers - Avon, MA" };
    await cycles([(t) => ({ ...r2, ...geo("Bergey's Truck Centers", t - MIN) }), (t) => ({ ...r2, ...geo("Bergey's Truck Centers", t - MIN) })], deps());
    expect(locOf('U1')).toMatchObject({ cls: 'AT_DEALER', everAtDealer: true });
  });
});

describe('MF-4: dealer by reverse-geocoded city / state (aap_api.reverseGeocodeGps)', () => {
  it('locCity / locState equal to the dealer city -> AT_DEALER; cached per cell (one lookup)', async () => {
    const d = deps();
    await cycles([(t) => gps(DUNMORE, t - MIN), (t) => gps(DUNMORE, t - MIN)], d);
    expect(locOf('U1').cls).toBe('AT_DEALER');
    expect(d.reverseGeocodeGps).toHaveBeenCalledTimes(1);
    expect(d.reverseGeocodeGps.mock.calls[0]).toEqual([DUNMORE.lat, DUNMORE.lng]);
    expect(rtStore.getGeocode(DUNMORE.lat.toFixed(3) + ',' + DUNMORE.lng.toFixed(3))).toMatchObject({ city: 'Dunmore', state: 'PA' });
  });
  it('another city -> ELSEWHERE; a geocode timeout -> no city match, cell not cached', async () => {
    await cycles([(t) => gps(DUNMORE, t - MIN), (t) => gps(DUNMORE, t - MIN)], deps({ reverseGeocodeGps: vi.fn(async () => ({ locCity: 'Scranton', locState: 'PA' })) }));
    expect(locOf('U1').cls).toBe('ELSEWHERE');
    freshDb('loc3');
    const hang = vi.fn(() => new Promise(() => {}));
    await LOC.refresh({ rows: [row(gps(DUNMORE, NOW - MIN))], now: NOW, cfg, stores, deps: deps({ reverseGeocodeGps: hang, geocodeTimeoutMs: 20 }) });
    expect(hang).toHaveBeenCalledTimes(1);
    expect(locOf('U1').pending.cls).toBe('ELSEWHERE');
    expect(rtStore.getGeocode(DUNMORE.lat.toFixed(3) + ',' + DUNMORE.lng.toFixed(3))).toBe(null);
  });
  it('a GPS fix within the yard radius of the domicile -> AT_YARD without a geocode', async () => {
    const d = deps();
    await cycles([(t) => gps({ lat: ABE.lat + 0.002, lng: ABE.lng }, t - MIN), (t) => gps(ABE, t - MIN)], d);
    expect(locOf('U1').cls).toBe('AT_YARD');
    expect(d.reverseGeocodeGps).not.toHaveBeenCalled();
  });
});

describe('MF-9: Aperia fallback only with a connected session', () => {
  const stale = (t) => gps(ABE, t - 30 * H);
  it('session not connected -> no lookup at all', async () => {
    const d = deps({ aperiaSession: { status: vi.fn(() => ({ ok: true, state: 'expired' })) } });
    await cycles([stale, stale], d);
    expect(d.aperiaSession.status).toHaveBeenCalled();
    expect(d.aperiaClient.lookupUnit).not.toHaveBeenCalled();
    expect(locOf('U1').current.cls).toBe('UNKNOWN');
  });
  it('connected + stale AAP -> Aperia; APERIA_UNIT_NOT_FOUND -> no second lookup within 24 h', async () => {
    const d = deps();
    await LOC.refresh({ rows: [row(stale(NOW))], now: NOW, cfg, stores, deps: d });
    await LOC.refresh({ rows: [row(stale(NOW))], now: NOW + 40 * MIN, cfg, stores, deps: d });
    await LOC.refresh({ rows: [row(stale(NOW))], now: NOW + 23 * H, cfg, stores, deps: d });
    expect(d.aperiaClient.lookupUnit).toHaveBeenCalledTimes(1);
    expect(Number.isFinite(locOf('U1').aperiaMissAt)).toBe(true);
    await LOC.refresh({ rows: [row(stale(NOW))], now: NOW + 25 * H, cfg, stores, deps: d });
    expect(d.aperiaClient.lookupUnit).toHaveBeenCalledTimes(2);
  });
  it('an Aperia fix gives the class; outsideUs is rejected; at most 30 min per unit', async () => {
    const fix = (p, at, extra) => vi.fn(async () => ({ ok: true, unit: { gps: Object.assign({ lat: p.lat, lng: p.lng, at: new Date(at).toISOString(), outsideUs: false }, extra || {}) } }));
    const d = deps({ aperiaClient: { lookupUnit: fix(ABE, NOW - MIN) } });
    await LOC.refresh({ rows: [row(stale(NOW))], now: NOW, cfg, stores, deps: d });
    expect(locOf('U1').current).toMatchObject({ cls: 'AT_YARD', source: 'Aperia GPS' });
    await LOC.refresh({ rows: [row(stale(NOW))], now: NOW + 10 * MIN, cfg, stores, deps: d });
    expect(d.aperiaClient.lookupUnit).toHaveBeenCalledTimes(1);          // reused inside the 30-min gap
    freshDb('loc4');
    const d2 = deps({ aperiaClient: { lookupUnit: fix({ lat: 51.5, lng: -0.12 }, NOW - MIN, { outsideUs: true }) } });
    await LOC.refresh({ rows: [row(stale(NOW))], now: NOW, cfg, stores, deps: d2 });
    expect(locOf('U1').current.cls).toBe('UNKNOWN');
  });
  it('the source comments the hidden reauth and checks status().state === "connected"', () => {
    const src = require('fs').readFileSync(require.resolve('../src/repair-timeline/location.js'), 'utf8');
    expect(src).toMatch(/st\.state === 'connected'/);
    expect(src).toMatch(/client\._get does one[\s/]+hidden reauth on a 401/);
  });
});

describe('confirmation and transitions', () => {
  it('a new class needs two consecutive cycles with different fix times; repeated class -> no transition', async () => {
    const d = deps();
    const fixed = NOW - MIN;
    await LOC.refresh({ rows: [row(geo('ABE40', fixed))], now: NOW, cfg, stores, deps: d });
    expect(locOf('U1').cls).toBeUndefined();
    await LOC.refresh({ rows: [row(geo('ABE40', fixed))], now: NOW + 5 * MIN, cfg, stores, deps: d });
    expect(locOf('U1').cls).toBeUndefined();                          // same fix time twice: not confirmed
    await LOC.refresh({ rows: [row(geo('ABE40', NOW + 4 * MIN))], now: NOW + 10 * MIN, cfg, stores, deps: d });
    expect(locOf('U1').cls).toBe('AT_YARD');
    expect(locOf('U1').transitions || []).toEqual([]);               // baseline: no event
    await LOC.refresh({ rows: [row(geo('ABE40', NOW + 9 * MIN))], now: NOW + 15 * MIN, cfg, stores, deps: d });
    expect(locOf('U1').transitions || []).toEqual([]);
  });
  it('one noisy fix does not create a transition; a stale fix -> UNKNOWN and keeps the class', async () => {
    const d = deps({ reverseGeocodeGps: vi.fn(async () => ({ locCity: 'Scranton', locState: 'PA' })) });
    await cycles([(t) => geo('ABE40', t - MIN), (t) => geo('ABE40', t - MIN), (t) => gps(DUNMORE, t - MIN), (t) => geo('ABE40', t - MIN)], d);
    expect(locOf('U1').cls).toBe('AT_YARD');
    expect(locOf('U1').transitions || []).toEqual([]);
    await LOC.refresh({ rows: [row(geo('ABE40', NOW - 30 * H))], now: NOW + H, cfg, stores, deps: deps({ aperiaSession: { status: () => ({ state: 'expired' }) } }) });
    expect(locOf('U1')).toMatchObject({ cls: 'AT_YARD', current: { cls: 'UNKNOWN' } });
  });
  it('yard -> dealer: left_yard + arrived_dealer; arrival sets everAtDealer and arrivedAt; build turns them into events', async () => {
    const r = u320170.row({ offsiteShopEventUrl: EST_URL, dealerName: 'M & K Truck Centers - Dunmore, PA (Volvo)' });
    const now0 = u320170.NOW - 2 * H;
    B.buildUnit(r, { now: now0, stores: { notesStore: { [u320170.UNIT]: u320170.notesStore() } } });
    const d = deps();
    let t = now0;
    for (const p of [ABE, ABE, DUNMORE, DUNMORE]) {
      await LOC.refresh({ rows: [Object.assign({}, r, gps(p, t - MIN))], now: t, cfg, stores, deps: d });
      t += 5 * MIN;
    }
    const loc = locOf(u320170.UNIT);
    expect(loc.cls).toBe('AT_DEALER');
    expect(loc.transitions.map((x) => x.kind)).toEqual(['left_yard', 'arrived_dealer']);
    expect(loc).toMatchObject({ everAtDealer: true, arrivedAt: t - 6 * MIN, leftYardAt: t - 6 * MIN });
    const res = B.buildUnit(r, { now: t, stores: { notesStore: { [u320170.UNIT]: u320170.notesStore() } } });
    const evs = rtStore.eventsOfEpisode(u320170.UNIT, res.episodeId).filter((e) => e.source === 'location');
    expect(evs.map((e) => e.kind).sort()).toEqual(['arrived_dealer', 'left_yard']);
    expect(evs.find((e) => e.kind === 'arrived_dealer')).toMatchObject({ owner: 'dealer', verification: 'Confirmed' });
    expect(evs.find((e) => e.kind === 'arrived_dealer').headline).toMatch(/^Arrived at dealer/);
  });
});

describe('FEAT-4 item 7.1: an AT_DEALER unit never flaps to ELSEWHERE when the dealer cannot be placed (321838)', () => {
  const BERGEY = { lat: 42.1385, lng: -71.0417 };
  const FAR = { lat: 42.6, lng: -71.6 };                        // ~35 mi away
  const bergey = (over) => row(Object.assign({ dealerName: "Bergey's Truck Centers - Avon, MA" }, over));
  const atDealer = (at) => ({ assetGeofence: "Bergey's Truck Centers", assetGeofenceAt: new Date(at).toISOString(), assetLatLng: { lat: BERGEY.lat, lng: BERGEY.lng } });
  async function replay(list, d) {
    let t = NOW;
    for (const f of list) {
      await LOC.refresh({ rows: [bergey(f(t))], now: t, cfg, stores: {}, deps: d });   // no Decisiv entry: dealer city ''
      t += 5 * MIN;
    }
    return t;
  }
  it('321838 replay: geofence drops out twice (10:38 / 15:15 flaps), GPS at the same spot -> UNKNOWN, no left_dealer / arrived_dealer', async () => {
    const d = deps();
    const fence = (t) => atDealer(t - MIN);
    const noFence = (t) => gps(BERGEY, t - MIN);
    await replay([fence, fence, noFence, noFence, fence, fence, noFence, noFence, fence, fence], d);
    const loc = locOf('U1');
    expect(loc.cls).toBe('AT_DEALER');
    expect(loc.transitions || []).toEqual([]);
    expect(loc.current.cls).toBe('AT_DEALER');
    expect(d.reverseGeocodeGps).not.toHaveBeenCalled();
    const rows = [bergey()];
    LOC.stampRows(rows, { now: NOW + H, cfg });
    expect(rows[0].rtLocation).toMatchObject({ cls: 'AT_DEALER', arrivedAt: null });
    expect(rows[0].rtLocation.firstAtDealerAt).toBeUndefined();
  });
  it('a positive signal still confirms left_dealer: GPS far from the last dealer fix, or an AT_YARD fix', async () => {
    await replay([(t) => atDealer(t - MIN), (t) => atDealer(t - MIN), (t) => gps(FAR, t - MIN), (t) => gps(FAR, t - MIN)], deps());
    expect(locOf('U1')).toMatchObject({ cls: 'ELSEWHERE' });
    expect(locOf('U1').transitions.map((x) => x.kind)).toEqual(['left_dealer']);
    freshDb('loc-left-yard');
    await replay([(t) => atDealer(t - MIN), (t) => atDealer(t - MIN), (t) => geo('ABE40', t - MIN), (t) => geo('ABE40', t - MIN)], deps());
    expect(locOf('U1').transitions.map((x) => x.kind)).toEqual(['left_dealer', 'back_at_yard']);
    expect(locOf('U1').dealerFix || null).toBeNull();                 // cleared on left_dealer
  });
  it('dealerFix lifecycle: cleared on left_dealer; a unit confirmed at the dealer without one is seeded from its first GPS fix', async () => {
    await replay([(t) => atDealer(t - MIN), (t) => atDealer(t - MIN), (t) => gps(FAR, t - MIN), (t) => gps(FAR, t - MIN)], deps());
    expect(locOf('U1').dealerFix || null).toBeNull();
    freshDb('loc-seed');
    const fenceOnly = (t) => ({ assetGeofence: "Bergey's Truck Centers", assetGeofenceAt: new Date(t - MIN).toISOString() });
    await replay([fenceOnly, fenceOnly], deps());
    expect(locOf('U1')).toMatchObject({ cls: 'AT_DEALER' });
    expect(locOf('U1').dealerFix || null).toBeNull();
    // First GPS fix without a geofence: no leave signal (UNKNOWN), and it seeds the dealer point.
    freshDb('loc-seed-gps');
    await replay([fenceOnly, fenceOnly, (t) => gps(BERGEY, t - MIN)], deps());
    expect(locOf('U1')).toMatchObject({ cls: 'AT_DEALER', current: { cls: 'UNKNOWN' }, dealerFix: BERGEY });
    freshDb('loc-seed-left');
    await replay([fenceOnly, fenceOnly, (t) => gps(BERGEY, t - MIN), (t) => gps(FAR, t - MIN), (t) => gps(FAR, t - MIN)], deps());
    expect(locOf('U1').transitions.map((x) => x.kind)).toEqual(['left_dealer']);
  });
  it('a dealer with a known city: a geocode in another city is a positive signal; a failed geocode is not', async () => {
    const d = deps({ reverseGeocodeGps: vi.fn(async (lat) => (lat === DUNMORE.lat ? { locCity: 'Dunmore', locState: 'PA' } : { locCity: 'Wilkes-Barre', locState: 'PA' })) });
    const near = { lat: DUNMORE.lat + 0.01, lng: DUNMORE.lng };       // < 1 mi: only the geocode can say it left
    await cycles([(t) => gps(DUNMORE, t - MIN), (t) => gps(DUNMORE, t - MIN), (t) => gps(near, t - MIN), (t) => gps(near, t - MIN)], d);
    expect(locOf('U1').transitions.map((x) => x.kind)).toEqual(['left_dealer']);
    freshDb('loc-geo-fail');
    const d2 = deps({ reverseGeocodeGps: vi.fn(async (lat) => (lat === DUNMORE.lat ? { locCity: 'Dunmore', locState: 'PA' } : null)) });
    await cycles([(t) => gps(DUNMORE, t - MIN), (t) => gps(DUNMORE, t - MIN), (t) => gps(near, t - MIN), (t) => gps(near, t - MIN)], d2);
    expect(locOf('U1')).toMatchObject({ cls: 'AT_DEALER', current: { cls: 'UNKNOWN' } });
    expect(locOf('U1').transitions || []).toEqual([]);
  });
  it('rtLocation.firstAtDealerAt carries the first dealer presence of the episode once a transition exists', async () => {
    await replay([(t) => atDealer(t - MIN), (t) => atDealer(t - MIN), (t) => gps(FAR, t - MIN), (t) => gps(FAR, t - MIN), (t) => atDealer(t - MIN), (t) => atDealer(t - MIN)], deps());
    const loc = locOf('U1');
    expect(loc.transitions.map((x) => x.kind)).toEqual(['left_dealer', 'arrived_dealer']);
    const rl = LOC.rtLocationOf(loc, NOW + H, 24 * H);
    expect(rl.firstAtDealerAt).toBe(loc.transitions[0].at);
    expect(rl.arrivedAt).toBe(loc.transitions[1].at);
    expect(rl.firstAtDealerAt).toBeLessThan(rl.arrivedAt);
  });
});

describe('stampRows (synchronous, before the fleetData save)', () => {
  it('copies the stored class onto down rows only; stale -> UNKNOWN; left_yard -> leftYard for the canonical guard', async () => {
    const d = deps({ reverseGeocodeGps: vi.fn(async () => ({ locCity: 'Scranton', locState: 'PA' })) });
    const r = u320170.row();
    const now0 = u320170.NOW - 2 * H;
    B.buildUnit(r, { now: now0, stores: { notesStore: { [u320170.UNIT]: u320170.notesStore() } } });
    let t = now0;
    for (const p of [ABE, ABE, DUNMORE, DUNMORE]) {
      await LOC.refresh({ rows: [Object.assign({}, r, gps(p, t - MIN))], now: t, cfg, stores, deps: d });
      t += 5 * MIN;
    }
    const rows = [u320170.row(), { equipmentId: 'ACT1', lifecycleState: 'Active' }];
    expect(LOC.stampRows(rows, { now: t, cfg })).toBe(1);
    expect(rows[0].rtLocation).toEqual({ cls: 'IN_TRANSIT', source: 'AAP GPS', fixAt: t - 6 * MIN, everAtDealer: false, arrivedAt: null, leftYard: true, leftYardAt: t - 6 * MIN });
    expect(rows[1].rtLocation).toBeUndefined();
    expect(CE.leftYardEvidence(rows[0], [])).toBe(true);
    const later = [u320170.row()];
    LOC.stampRows(later, { now: t + 30 * H, cfg });
    expect(later[0].rtLocation.cls).toBe('UNKNOWN');
  });
  it('review #4: tow pending at a yard with no known coordinates (ROC5), GPS fix, empty geofence -> ELSEWHERE, never IN_TRANSIT; canonical stays down / Awaiting tow', async () => {
    const canonical = require('../src/orcha/canonical_state');
    const ROC = { lat: 43.1, lng: -77.6 };
    const r = u320170.row({ domicileSite: 'ROC5', geofence: 'ROC5' });
    const now0 = u320170.NOW - 2 * H;
    B.buildUnit(r, { now: now0, stores: { notesStore: { [u320170.UNIT]: u320170.notesStore() } } });
    const d = deps({ reverseGeocodeGps: vi.fn(async () => ({ locCity: 'Rochester', locState: 'NY' })) });
    let t = now0;
    for (let i = 0; i < 3; i++) {
      await LOC.refresh({ rows: [Object.assign({}, r, gps(ROC, t - MIN))], now: t, cfg, stores, deps: d });
      t += 5 * MIN;
    }
    expect(locOf(u320170.UNIT).cls).toBe('ELSEWHERE');
    expect(locOf(u320170.UNIT).transitions || []).toEqual([]);
    const rows = [u320170.row({ domicileSite: 'ROC5', geofence: 'ROC5' })];
    LOC.stampRows(rows, { now: t, cfg });
    expect(rows[0].rtLocation).toMatchObject({ cls: 'ELSEWHERE', leftYard: false, leftYardAt: null });
    expect(CE.leftYardEvidence(rows[0], [])).toBe(false);
    const decision = { currentStatus: 'Uptime Center confirmed unit ready for pickup. Unit non-driveable; return tow coordination required.', nextStep: '', confidence: 0.7 };
    const rec = canonical.reconcileCanonical(rows[0], { decision });
    expect(rec.status).toBe('down');
    expect(rec.situation).toBe('Awaiting tow / at yard');
    const res = B.buildUnit(rows[0], { now: t, stores: { notesStore: { [u320170.UNIT]: u320170.notesStore() } } });
    expect(res.ok).toBe(true);
    expect(rtStore.getUnitState(u320170.UNIT).status.stage).toBe('Awaiting tow / at yard');
  });
  it('disabled by settings -> no stamp; never throws', () => {
    const rows = [u320170.row()];
    expect(LOC.stampRows(rows, { cfg: CFG.resolve({ location: { enabled: false } }) })).toBe(0);
    expect(LOC.stampRows(null, { cfg })).toBe(0);
    expect(LOC.stampRows(rows, { cfg, rtStore: { ready() { throw new Error('boom'); } }, log: { warn() {} } })).toBe(0);
  });
  it('src/window/index.js stamps right before the API-load fleetData save, inside try/catch', () => {
    const src = require('fs').readFileSync(require.resolve('../src/window/index.js'), 'utf8');
    const stamp = src.indexOf("require('../repair-timeline/location').stampRows(rows)");
    const save = src.indexOf("store.save('fleetData', payload);", stamp);
    expect(stamp).toBeGreaterThan(0);
    expect(save - stamp).toBeGreaterThan(0);
    expect(save - stamp).toBeLessThan(300);
    expect(src.slice(src.indexOf('await api.buildFleetDataset('), stamp)).toContain('isEmptyBuildOverGood(');
    expect(src.slice(stamp - 10, stamp)).toMatch(/try \{ $/);
  });
});
