import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createAutoPick } = require('../src/dealers/auto-pick');
const { createFlagsStore } = require('../src/dealers/flags-store');
const { createLocator, DATA_URL, COUNTS_URL } = require('../src/dealers/locator');
const { rawData, rawCounts, clone } = require('./fixtures/dealers/make-raw.cjs');

function memStore() {
  const m = new Map();
  return { load: (k, d) => (m.has(k) ? clone(m.get(k)) : (d !== undefined ? d : null)), save: (k, v) => { m.set(k, clone(v)); }, _m: m };
}

let t; let store; let net; let rows; let ap; let calls; let auto; let flags; let primary; let fuel;
function build() {
  calls = [];
  const httpGet = async (url) => {
    calls.push(url);
    if (net.fail) throw new Error('down');
    return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(url === DATA_URL ? net.data : net.counts) };
  };
  flags = createFlagsStore({ store, now: () => t.now });
  const locator = createLocator({
    httpGet, now: () => t.now, store, fleetRows: () => rows, flags: () => flags.getFlags(), settings: () => flags.getSettings(),
  });
  auto = createAutoPick({
    store, locator, flags, now: () => t.now, fleetRows: () => rows,
    siteVendors: { primaryFor: () => primary }, vinFuel: { resolve: () => fuel }, journeyKeyOf: (r) => (r.journey ? 'J:' + r.journey.id : ''),
  });
}
beforeEach(() => {
  t = { now: 1_700_000_000_000 }; store = memStore(); net = { data: rawData(), counts: rawCounts(), fail: false };
  primary = null; fuel = { value: 'diesel', source: 'AAP' };
  rows = [
    { equipmentId: 'T100', manufacturer: 'Kenworth', assetType: 'Tractor', domicileSite: 'ABE40', assetLatLng: { lat: 40.62, lng: -75.44 }, lifecycleState: 'Unavailable', journey: { id: 'j1' }, vendor: 'Amerit' },
    { equipmentId: 'T200', manufacturer: 'Volvo', assetType: 'Tractor', domicileSite: 'NOSITE9', lifecycleState: 'Unavailable' },
  ];
  ap = { unitRow: (id) => { const r = rows.find((x) => x.equipmentId === id); return r ? { ok: true, row: r } : { ok: false, code: 'NOT_FOUND' }; } };
  build();
});
const item = (o) => Object.assign({ id: 'fu1', unit_id: 'T100', fingerprint: 'fp1', action: 'mcsBuddyEscalation', status: 'pending' }, o);

describe('ensurePick', () => {
  it('computes once, stores the record under dealerPickResults and reuses it for the same fingerprint', async () => {
    const r = await auto.ensurePick({ ap, item: item() });
    expect(r.ok).toBe(true);
    expect(r.reused).toBe(false);
    expect(r.record).toMatchObject({ followupId: 'fu1', fingerprint: 'fp1', unit: 'T100', computedAt: t.now, origin: { kind: 'gps' }, fuel: { value: 'diesel', source: 'AAP' }, override: false });
    expect(r.record.result.status).toBe('picked');
    expect(r.record.dealerSnapshot).toMatchObject({ key: expect.any(String), name: expect.any(String), route: expect.any(Object) });
    expect(store.load('dealerPickResults').byFollowup.fu1.result.reason).toBe(r.record.result.reason);
    const before = calls.length;
    const again = await auto.ensurePick({ ap, item: item() });
    expect(again.reused).toBe(true);
    expect(calls.length).toBe(before);
  });

  it('a new fingerprint or force recomputes; recompute is the only way a stored result changes', async () => {
    await auto.ensurePick({ ap, item: item() });
    t.now += 1000;
    expect((await auto.ensurePick({ ap, item: item({ fingerprint: 'fp2' }) })).reused).toBe(false);
    t.now += 1000;
    const r = await auto.recompute({ ap, item: item({ fingerprint: 'fp2' }) });
    expect(r.reused).toBe(false);
    expect(r.record.computedAt).toBe(t.now);
  });

  it('flag changes do not change a stored result until recompute', async () => {
    const a = await auto.ensurePick({ ap, item: item() });
    flags.setFlag({ key: a.record.dealerSnapshot.key, name: 'x', st: 'dnu' });
    expect(auto.getResult('fu1').dealerSnapshot.key).toBe(a.record.dealerSnapshot.key);
    const b = await auto.recompute({ ap, item: item() });
    expect(b.record.dealerSnapshot ? b.record.dealerSnapshot.key : null).not.toBe(a.record.dealerSnapshot.key);
  });

  it('excludes the site primary vendor and the rejecting vendor via sameVendor', async () => {
    const a = await auto.ensurePick({ ap, item: item() });
    primary = { vendor: a.record.dealerSnapshot.name };
    const b = await auto.recompute({ ap, item: item() });
    expect(b.record.dealerSnapshot.key).not.toBe(a.record.dealerSnapshot.key);
    primary = null;
    const c = await auto.recompute({ ap, item: item({ facts: { vendor: a.record.dealerSnapshot.name } }) });
    expect(c.record.dealerSnapshot.key).not.toBe(a.record.dealerSnapshot.key);
  });

  it('fuel unknown makes it CNG-only with the context note; an offline copy adds its note', async () => {
    fuel = { value: 'unknown', source: '' };
    const r = await auto.ensurePick({ ap, item: item() });
    expect(r.record.result.notes).toContain('fuel type unknown, CNG dealer required to be safe');
    net.fail = true; t.now += 11 * 60_000;
    const o = await auto.recompute({ ap, item: item() });
    expect(o.record.offline).toBe(true);
    expect(o.record.result.notes.join(' ')).toContain('offline copy');
  });

  it('a failure before the rule stores nothing', async () => {
    const r = await auto.ensurePick({ ap, item: item({ id: 'fu2', unit_id: 'T200' }) });
    expect(r.ok).toBe(false);
    expect(auto.getResult('fu2')).toBeNull();
    expect((await auto.ensurePick({ ap, item: item({ id: 'fu3', unit_id: 'NOPE' }) })).ok).toBe(false);
    expect((await auto.ensurePick({ ap, item: null })).code).toBe('INVALID_INPUT');
    expect(store._m.has('dealerPickResults')).toBe(false);
  });

  it('keeps at most 500 stored results (oldest computedAt evicted)', async () => {
    const byFollowup = {};
    for (let i = 0; i < 500; i++) byFollowup['old' + i] = { followupId: 'old' + i, computedAt: i + 1 };
    store.save('dealerPickResults', { version: 1, byFollowup });
    await auto.ensurePick({ ap, item: item() });
    const doc = store.load('dealerPickResults');
    expect(Object.keys(doc.byFollowup)).toHaveLength(500);
    expect(doc.byFollowup.old0).toBeUndefined();
    expect(doc.byFollowup.fu1).toBeDefined();
  });
});

describe('isStale (pickMaxAgeMin boundary)', () => {
  it('exactly pickMaxAgeMin minutes is fresh, one millisecond more is stale', async () => {
    const r = await auto.ensurePick({ ap, item: item() });
    flags.saveSettings({ pickMaxAgeMin: 120 });
    t.now = r.record.computedAt + 120 * 60000;
    expect(auto.isStale(r.record)).toBe(false);
    t.now += 1;
    expect(auto.isStale(r.record)).toBe(true);
    expect(auto.isStale(null)).toBe(true);
    expect(auto.PICK_STALE).toBe('PICK_STALE');
  });
});

describe('pickForUnit (live, not stored)', () => {
  it('returns the dealer and reason without storing', async () => {
    const r = await auto.pickForUnit({ unitId: 'T100' });
    expect(r).toMatchObject({ ok: true, status: 'picked' });
    expect(r.dealer.name).toBeTruthy();
    expect(store._m.has('dealerPickResults')).toBe(false);
    expect(await auto.pickForUnit({ unitId: 'NOPE' })).toMatchObject({ ok: false, code: 'UNIT_NOT_FOUND' });
  });
});

describe('override', () => {
  it('setOverride validates, stores per journey, and the next pick uses it; clear removes it', async () => {
    const base = await auto.pickForUnit({ unitId: 'T100' });
    const far = 'Wichita Kenworth';
    expect(base.dealer.name).not.toBe(far);
    expect(await auto.setOverride({ unitId: 'T100', dealerName: far })).toMatchObject({ ok: true, dealer: far });
    expect(store.load('dealerPicks').picks.T100).toMatchObject({ name: far, journeyKey: 'J:j1' });
    const r = await auto.ensurePick({ ap, item: item() });
    expect(r.record.override).toBe(true);
    expect(r.record.dealerSnapshot.name).toBe(far);
    expect(auto.clearOverride({ unitId: 'T100' })).toEqual({ ok: true });
    expect((await auto.pickForUnit({ unitId: 'T100' })).dealer.name).not.toBe(far);
  });

  it('an override is ignored (and removed) once the journey changes', async () => {
    await auto.setOverride({ unitId: 'T100', dealerName: 'Wichita Kenworth' });
    rows[0].journey = { id: 'j2' };
    expect((await auto.pickForUnit({ unitId: 'T100' })).dealer.name).not.toBe('Wichita Kenworth');
    expect(store.load('dealerPicks').picks.T100).toBeUndefined();
  });

  it('refuses unknown, ambiguous, flagged, and non-CNG dealers for a CNG unit', async () => {
    expect(await auto.setOverride({ unitId: 'NOPE', dealerName: 'x' })).toMatchObject({ code: 'UNIT_NOT_FOUND' });
    expect(await auto.setOverride({ unitId: 'T100', dealerName: 'Zzz Nothing' })).toMatchObject({ code: 'DEALER_NOT_LISTED' });
    expect(await auto.setOverride({ unitId: 'T100', dealerName: 'Bergey' })).toMatchObject({ code: 'AMBIGUOUS' });
    flags.setFlag({ key: 'wichita kenworth', name: 'Wichita Kenworth', st: 'dnu' });
    expect(await auto.setOverride({ unitId: 'T100', dealerName: 'Wichita Kenworth' })).toMatchObject({ code: 'DEALER_NOT_ALLOWED' });
    fuel = { value: 'cng', source: 'AAP' };
    expect(await auto.setOverride({ unitId: 'T100', dealerName: 'Coopersburg Kenworth' })).toMatchObject({ code: 'NOT_CNG_DEALER' });
    expect(auto.clearOverride({}).code).toBe('INVALID_INPUT');
  });
});

describe('prepareForItems', () => {
  it('prepares only pending/shadow mcsBuddyEscalation rows with no stored result, capped at 10', async () => {
    const items = [
      item({ id: 'a', fingerprint: 'x' }), item({ id: 'b', status: 'shadow' }), item({ id: 'c', status: 'sent' }),
      item({ id: 'd', action: 'mcsHveEscalation' }), item({ id: 'e', unit_id: 'NOPE' }),
    ];
    const r = await auto.prepareForItems(ap, items);
    expect(r.prepared).toBe(3);
    expect(auto.getResult('a')).not.toBeNull();
    expect(auto.getResult('b')).not.toBeNull();
    expect(auto.getResult('c')).toBeNull();
    expect(auto.getResult('d')).toBeNull();
    expect(auto.getResult('e')).toBeNull();
    expect((await auto.prepareForItems(ap, items)).prepared).toBe(1);
    const many = Array.from({ length: 15 }, (_, i) => item({ id: 'm' + i }));
    expect((await auto.prepareForItems(ap, many)).prepared).toBe(10);
  });
});

describe('flags-store', () => {
  it('validates flags, drops default entries, caps and trims notes', () => {
    expect(flags.setFlag({ key: 'k1', name: 'K1', stars: 6 })).toMatchObject({ code: 'INVALID_INPUT', field: 'stars' });
    expect(flags.setFlag({ key: 'k1', st: 'bogus' }).field).toBe('st');
    expect(flags.setFlag({ key: 'k1', extra: 1 }).field).toBe('extra');
    const r = flags.setFlag({ key: 'k1', name: 'K1', stars: 4, note: 'a\u0000b' + 'x'.repeat(300) });
    expect(r.flag).toMatchObject({ on: true, st: 'normal', stars: 4 });
    expect(r.flag.note.length).toBe(200);
    expect(flags.getFlags().byKey.k1.stars).toBe(4);
    flags.setFlag({ key: 'k1', stars: null, note: '' });
    expect(flags.getFlags().byKey.k1).toBeUndefined();
  });
  it('settings: defaults, clamps out-of-range, rejects extras and non-numbers', () => {
    expect(flags.getSettings()).toEqual({ capacity: 4, lessBy: 2, starsUp: 2, tieMi: 5, pickMaxAgeMin: 120 });
    expect(flags.saveSettings({ capacity: 99, tieMi: 5.55 }).settings).toMatchObject({ capacity: 20, tieMi: 5.6 });
    expect(flags.saveSettings({}).code).toBe('INVALID_INPUT');
    expect(flags.saveSettings({ capacity: 'x' }).field).toBe('capacity');
    expect(flags.saveSettings({ nope: 1 }).field).toBe('nope');
    expect(store.load('dealerSettings').version).toBe(1);
  });
});
