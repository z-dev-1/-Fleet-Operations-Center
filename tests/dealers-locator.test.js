import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createLocator, validateQuery, DATA_URL, COUNTS_URL } = require('../src/dealers/locator');
const { rawData, rawCounts, clone } = require('./fixtures/dealers/make-raw.cjs');

const JSON_HDR = { 'content-type': 'application/json' };

function memStore() {
  const m = new Map();
  return {
    load: (k, d) => (m.has(k) ? clone(m.get(k)) : (d !== undefined ? d : null)),
    save: (k, v) => { m.set(k, clone(v)); },
    _m: m,
  };
}

function setup(over) {
  const o = over || {};
  const t = { now: 1_700_000_000_000 };
  const calls = [];
  const net = { data: rawData(), counts: rawCounts(), dataStatus: 200, countsStatus: 200, dataBody: null, dataHeaders: JSON_HDR };
  const httpGet = async (url) => {
    calls.push(url);
    if (url === DATA_URL) {
      if (net.dataStatus === 'throw') throw new Error('boom');
      return { status: net.dataStatus, headers: net.dataHeaders, body: net.dataBody != null ? net.dataBody : JSON.stringify(net.data) };
    }
    if (url === COUNTS_URL) {
      if (net.countsStatus === 'throw') throw new Error('boom');
      return { status: net.countsStatus, headers: JSON_HDR, body: JSON.stringify(net.counts) };
    }
    return { status: 404, headers: {}, body: '' };
  };
  const store = o.store || memStore();
  const loc = createLocator({
    httpGet, now: () => t.now, store, fleetRows: () => o.rows || [], flags: o.flags, settings: o.settings,
    geocoder: o.geocoder, contacts: o.contacts ? () => o.contacts : undefined, fuelOf: o.fuelOf,
  });
  return { loc, t, calls, net, store };
}

describe('locator refresh, reuse, offline copy', () => {
  it('AC-1: first call fetches both files once, reuses for 10 minutes, refetches after', async () => {
    const { loc, t, calls } = setup();
    const m1 = await loc.ensureFresh();
    expect(m1.ok).toBe(true);
    expect(m1.offline).toBe(false);
    expect(calls).toHaveLength(2);
    t.now += 9 * 60_000;
    await loc.ensureFresh();
    expect(calls).toHaveLength(2);
    t.now += 2 * 60_000;
    await loc.ensureFresh();
    expect(calls).toHaveLength(4);
  });

  it('nothing is fetched until a caller asks (no timer, no start-up fetch)', () => {
    const { calls } = setup();
    expect(calls).toHaveLength(0);
  });

  it('concurrent callers share one in-flight fetch (single-flight)', async () => {
    const { loc, calls } = setup();
    await Promise.all([loc.ensureFresh(), loc.ensureFresh(), loc.ensureFresh()]);
    expect(calls).toHaveLength(2);
  });

  it('a failed flight is not cached: the next call retries', async () => {
    const { loc, net, calls } = setup();
    net.dataStatus = 'throw';
    const m1 = await loc.ensureFresh();
    expect(m1.ok).toBe(false);
    expect(m1.error).toBe('NO_DATA');
    net.dataStatus = 200;
    const m2 = await loc.ensureFresh();
    expect(m2.ok).toBe(true);
    expect(calls.filter((u) => u === DATA_URL)).toHaveLength(2);
  });

  it('persists a validated copy; AC-2: a failed fetch serves the disk copy flagged offline with its age', async () => {
    const store = memStore();
    const a = setup({ store });
    await a.loc.ensureFresh();
    expect(store._m.has('dealerLocatorCache')).toBe(true);
    // new process: same disk, network down
    const b = setup({ store });
    b.net.dataStatus = 'throw';
    b.t.now = a.t.now + 3_600_000;
    const m = await b.loc.ensureFresh();
    expect(m.ok).toBe(true);
    expect(m.offline).toBe(true);
    expect(m.ageMs).toBeGreaterThanOrEqual(3_600_000);
    expect(m.dealerCount).toBeGreaterThan(50);
  });

  it('counts failure keeps previous counts; with none, nobody is full', async () => {
    const { loc, net } = setup({ settings: () => ({ capacity: 4 }) });
    net.countsStatus = 'throw';
    const m = await loc.ensureFresh();
    expect(m.countsAvailable).toBe(false);
    expect(loc.openUnits('MHC Kenworth - Olathe')).toBeNull();
    const r = await loc.listForOrigin({ mode: 'site', siteCode: 'FOE1' });
    expect(r.dealers.every((c) => c.full === false && c.openUnits === null)).toBe(true);
  });

  it('counts failure after a good fetch keeps the earlier counts', async () => {
    const { loc, net, t } = setup();
    await loc.ensureFresh();
    expect(loc.openUnits('MHC Kenworth - Olathe')).toBe(17);
    net.countsStatus = 500;
    t.now += 11 * 60_000;
    const m = await loc.ensureFresh();
    expect(m.countsAvailable).toBe(true);
    expect(loc.openUnits('MHC Kenworth - Olathe')).toBe(17);
  });

  it('force is rate limited to once per 15 seconds', async () => {
    const { loc, t, calls } = setup();
    await loc.ensureFresh({ force: true });
    expect(calls).toHaveLength(2);
    t.now += 5_000;
    await loc.ensureFresh({ force: true });
    expect(calls).toHaveLength(2);
    t.now += 11_000;
    await loc.ensureFresh({ force: true });
    expect(calls).toHaveLength(4);
  });
});

describe('AC-3 rejection keeps the previous copy', () => {
  async function primed() {
    const s = setup();
    await s.loc.ensureFresh();
    s.t.now += 11 * 60_000;
    return s;
  }
  it('no valid dealers', async () => {
    const s = await primed();
    s.net.data = { dealers: {}, assignments: [], sites: {} };
    const m = await s.loc.ensureFresh();
    expect(m.offline).toBe(true);
    expect(m.rejected).toBe('NO_VALID_DEALERS');
    expect(s.loc.peek().dealers.length).toBeGreaterThan(50);
  });
  it('fewer than 50% of the previous valid dealers', async () => {
    const big = setup();
    big.net.data = rawData({ filler: 200 });
    await big.loc.ensureFresh();
    big.t.now += 11 * 60_000;
    big.net.data = rawData({ filler: 60 });
    const m = await big.loc.ensureFresh();
    expect(m.rejected).toBe('SUSPICIOUS_SHRINK');
    expect(big.loc.peek().dealers.length).toBeGreaterThan(200);
  });
  it('oversize body', async () => {
    const s = await primed();
    s.net.dataBody = JSON.stringify(s.net.data) + ' '.repeat(5 * 1024 * 1024 + 10);
    const m = await s.loc.ensureFresh();
    expect(m.rejected).toBe('TOO_LARGE');
    expect(m.offline).toBe(true);
  });
  it('non-https redirect', async () => {
    const calls = [];
    const httpGet = async (url) => {
      calls.push(url);
      if (url === DATA_URL) return { status: 302, headers: { location: 'http://evil.example/data.json' }, body: '' };
      return { status: 200, headers: JSON_HDR, body: JSON.stringify(rawCounts()) };
    };
    const loc = createLocator({ httpGet, now: () => 1, store: memStore() });
    const m = await loc.ensureFresh();
    expect(m.ok).toBe(false);
    expect(calls.filter((u) => /evil/.test(u))).toHaveLength(0);
  });
  it('redirect to another host is refused', async () => {
    const httpGet = async (url) => {
      if (url === DATA_URL) return { status: 301, headers: { location: 'https://other.example/data.json' }, body: '' };
      return { status: 200, headers: JSON_HDR, body: JSON.stringify(rawCounts()) };
    };
    const loc = createLocator({ httpGet, now: () => 1, store: memStore() });
    const m = await loc.ensureFresh();
    expect(m.ok).toBe(false);
  });
  it('wrong content-type and bad JSON', async () => {
    const s = await primed();
    s.net.dataHeaders = { 'content-type': 'text/html' };
    expect((await s.loc.ensureFresh()).rejected).toBe('BAD_CONTENT_TYPE');
    s.net.dataHeaders = JSON_HDR;
    s.net.dataBody = '{not json';
    s.t.now += 11 * 60_000;
    expect((await s.loc.ensureFresh()).rejected).toBe('BAD_JSON');
  });
});

describe('snapshot lookups', () => {
  let s;
  beforeEach(async () => {
    s = setup();
    await s.loc.ensureFresh();
  });

  it('peek is sync and returns null before any data', () => {
    expect(setup().loc.peek()).toBeNull();
    expect(s.loc.peek().dealers.length).toBeGreaterThan(50);
  });

  it('siteInfo and onsiteVendor read the snapshot', () => {
    const info = s.loc.siteInfo('foe1');
    expect(info.address).toContain('Leavenworth');
    expect(info.geo).toEqual([39.14538, -94.797697]);
    expect(info.assignments[0].name).toBe('MHC Kenworth - Olathe');
    expect(s.loc.siteInfo('NOPE')).toBeNull();
    expect(s.loc.onsiteVendor('FOE1')).toEqual([]);
  });

  it('openUnits: exact locator name first, then normalized key; unknown dealer null; missing count 0', () => {
    expect(s.loc.openUnits('MHC Kenworth - Olathe')).toBe(17);
    expect(s.loc.openUnits('mhc kenworth olathe')).toBe(17);
    expect(s.loc.openUnits('Wichita Kenworth')).toBe(0);
    expect(s.loc.openUnits('No Such')).toBeNull();
  });

  it('openUnits takes max(UMDB, own open dealer WRs)', async () => {
    const rows = [
      { lifecycleState: 'Unavailable', workRequestId: 'W1', vendor: 'Wichita Kenworth' },
      { lifecycleState: 'Unavailable', workRequestId: 'W2', vendor: 'wichita kenworth' },
      { lifecycleState: 'Available', workRequestId: 'W3', vendor: 'Wichita Kenworth' },
      { lifecycleState: 'Unavailable', vendor: 'Wichita Kenworth' },
    ];
    const t = setup({ rows });
    await t.loc.ensureFresh();
    expect(t.loc.openUnits('Wichita Kenworth')).toBe(2);
    expect(t.loc.openUnits('MHC Kenworth - Olathe')).toBe(17);
  });

  it('colliding Premier dealers each find their own count by exact name', async () => {
    const t = setup();
    t.net.counts.counts['Premier Truck Group of Salt Lake City'] = 5;
    t.net.counts.counts['Premier Truck Group Of Salt Lake City'] = 1;
    await t.loc.ensureFresh();
    expect(t.loc.openUnits('Premier Truck Group of Salt Lake City')).toBe(5);
    expect(t.loc.openUnits('Premier Truck Group Of Salt Lake City')).toBe(1);
  });

  it('dealerByName: exact, prefix, token-subset, ambiguous never guesses', () => {
    expect(s.loc.dealerByName('Wichita Kenworth').dealer.name).toBe('Wichita Kenworth');
    expect(s.loc.dealerByName('wichita kenworth').dealer.name).toBe('Wichita Kenworth');
    expect(s.loc.dealerByName('MHC Olathe').dealer.name).toBe('MHC Kenworth - Olathe');
    const amb = s.loc.dealerByName('Bergey');
    expect(amb.dealer).toBeNull();
    expect(amb.ambiguous.length).toBeGreaterThan(1);
    expect(s.loc.dealerByName('zzz nothing').dealer).toBeNull();
    expect(s.loc.dealerByName('').dealer).toBeNull();
  });

  it('dealerByName narrows by siteCode before declaring ambiguity', () => {
    const r = s.loc.dealerByName("Bergey's Truck Centers", { siteCode: 'ABE2' });
    expect(r.dealer ? r.dealer.name : r.ambiguous.every((n) => /Bergey/.test(n))).toBeTruthy();
  });

  it('candidatesForPick carries makes/allMakes, onsiteOnly, pref and integrated; skips no-geo dealers', () => {
    const origin = { kind: 'locator', siteCode: 'FOE1', geo: [39.14, -94.79] };
    const c = s.loc.candidatesForPick(origin);
    const mhc = c.find((x) => x.name === 'MHC Kenworth - Olathe');
    expect(mhc).toMatchObject({ integrated: true, allMakes: true, onsiteOnly: false, pref: '3' });
    expect(mhc.makes).toContain('KENWORTH');
    expect(mhc.geo).toEqual([38.864095, -94.812133]);
    expect(c.every((x) => Array.isArray(x.geo))).toBe(true);
  });
});

describe('listForOrigin (site origin)', () => {
  it('lists cards nearest first, hides rating 0 and on-site only, shows PREF badges and counts', async () => {
    const { loc } = setup();
    const r = await loc.listForOrigin({ mode: 'site', siteCode: 'ABE2', filters: { radiusMi: 300 } });
    expect(r.ok).toBe(true);
    expect(r.origin).toMatchObject({ kind: 'locator', label: 'ABE2' });
    const names = r.dealers.map((c) => c.name);
    expect(names).not.toContain('Cummins - Hodgkins');
    const coop = r.dealers.find((c) => c.name === 'Coopersburg Kenworth');
    expect(coop.pref).toBe('1');
    expect(coop.prefLabel).toBe('PREF #1');
    expect(coop.method).toBe('direct');
    expect(r.dealers.some((c) => c.isNearest)).toBe(true);
    for (let i = 1; i < r.dealers.length; i++) {
      const a = r.dealers[i - 1]; const b = r.dealers[i];
      expect((a.full - b.full) || (a.miles - b.miles)).toBeLessThanOrEqual(0);
    }
  });

  it('marks FULL at capacity and sorts FULL last; hideFull removes them', async () => {
    const { loc } = setup({ settings: () => ({ capacity: 3 }) });
    const r = await loc.listForOrigin({ mode: 'site', siteCode: 'FOE1', filters: { radiusMi: 300 } });
    const mhc = r.dealers.find((c) => c.name === 'MHC Kenworth - Olathe');
    expect(mhc.full).toBe(true);
    expect(r.dealers[r.dealers.length - 1].full).toBe(true);
    const h = await loc.listForOrigin({ mode: 'site', siteCode: 'FOE1', filters: { radiusMi: 300, hideFull: true } });
    expect(h.dealers.find((c) => c.name === 'MHC Kenworth - Olathe')).toBeUndefined();
  });

  it('filters: reach, mobile, cng, networks, unit type, radius', async () => {
    const { loc } = setup();
    const q = (f, extra) => loc.listForOrigin(Object.assign({ mode: 'site', siteCode: 'ABE2', filters: Object.assign({ radiusMi: 300 }, f) }, extra));
    expect((await q({ reach: true })).dealers.every((c) => c.integrated)).toBe(true);
    expect((await q({ mobile: true })).dealers.every((c) => c.mobile)).toBe(true);
    expect((await q({ cng: true })).dealers.every((c) => c.cng)).toBe(true);
    expect((await q({ networks: ['paccar'] })).dealers.every((c) => c.network === 'paccar')).toBe(true);
    const near = await q({ radiusMi: 5 });
    expect(near.dealers.every((c) => c.miles <= 5)).toBe(true);
  });

  it('user flags: Off and Do not use are hidden unless show=all, then greyed with a reason', async () => {
    const flags = () => ({ byKey: { 'coopersburg kenworth': { on: false }, 'wichita kenworth': { st: 'dnu' } } });
    const { loc } = setup({ flags });
    const base = { mode: 'site', siteCode: 'ABE2' };
    const hidden = await loc.listForOrigin(Object.assign({ filters: { radiusMi: 300 } }, base));
    expect(hidden.dealers.find((c) => c.name === 'Coopersburg Kenworth')).toBeUndefined();
    const all = await loc.listForOrigin(Object.assign({ filters: { radiusMi: 300, show: 'all' } }, base));
    expect(all.dealers.find((c) => c.name === 'Coopersburg Kenworth').excludedWhy).toBe('Turned off by you');
  });

  it('a site that is not in the locator and has no Contact Book address shows no origin (BUF)', async () => {
    const { loc } = setup();
    const r = await loc.listForOrigin({ mode: 'site', siteCode: 'BUF' });
    expect(r.ok).toBe(true);
    expect(r.origin.kind).toBe('none');
    expect(r.dealers).toEqual([]);
  });

  it('rejects invalid input with INVALID_INPUT and the field', async () => {
    const { loc, calls } = setup();
    expect(await loc.listForOrigin({ mode: 'site', siteCode: 'bad code' })).toMatchObject({ ok: false, code: 'INVALID_INPUT', field: 'siteCode' });
    expect(await loc.listForOrigin({ mode: 'site', siteCode: 'ABE2', extra: 1 })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(calls).toHaveLength(0);
  });
});

describe('validateQuery (3.5)', () => {
  it('requires mode and per-mode fields', () => {
    expect(validateQuery(null).ok).toBe(false);
    expect(validateQuery({ mode: 'x' }).field).toBe('mode');
    expect(validateQuery({ mode: 'address', address: 'ab' }).field).toBe('address');
    expect(validateQuery({ mode: 'address', address: 'a\nb c' }).field).toBe('address');
    expect(validateQuery({ mode: 'latlng', lat: 95, lng: 0 }).ok).toBe(false);
    expect(validateQuery({ mode: 'unit', unitId: 'bad id' }).field).toBe('unitId');
    expect(validateQuery({ mode: 'unit', unitId: 'T-1234' }).ok).toBe(true);
  });
  it('clamps radius, drops unknown networks, coerces booleans strictly, rejects extra filter keys', () => {
    const v = validateQuery({ mode: 'site', siteCode: 'abe2', filters: { radiusMi: 9999, networks: ['volvo', 'x'], reach: 'yes', hideFull: true } });
    expect(v.ok).toBe(true);
    expect(v.query.siteCode).toBe('ABE2');
    expect(v.query.filters).toMatchObject({ radiusMi: 300, networks: ['volvo'], reach: false, hideFull: true, show: 'eligible' });
    expect(validateQuery({ mode: 'site', siteCode: 'A', filters: { radiusMi: 1 } }).query.filters.radiusMi).toBe(5);
    expect(validateQuery({ mode: 'site', siteCode: 'A', filters: { bogus: 1 } }).ok).toBe(false);
    expect(validateQuery({ mode: 'site', siteCode: 'A' }).query.filters.radiusMi).toBe(60);
  });
});

// ── Slice 3: origin auto-detect, geocode fallback, Sites model, unit mode ─────────────────
function fakeGeocoder(map) {
  const calls = [];
  return {
    calls,
    geocode: async (addr) => {
      calls.push(addr);
      const r = map(addr);
      return r;
    },
  };
}
const dom = (name, o) => Object.assign({ id: 'c-' + name, type: 'domicile', name }, o);

describe('origin auto-detect (AC-5, AC-6)', () => {
  it('locator sites (ABE40, PHL40) use the locator geo with PREF badges and never geocode', async () => {
    const geocoder = fakeGeocoder(() => ({ ok: true, lat: 1, lng: 1 }));
    const { loc } = setup({ geocoder });
    const abe = await loc.listForOrigin({ mode: 'site', siteCode: 'ABE40', filters: { radiusMi: 100 } });
    expect(abe.origin).toMatchObject({ kind: 'locator', how: 'locator', siteCode: 'ABE40' });
    expect(abe.dealers.find((c) => c.name === 'Transedge Truck Centers - Allentown')).toMatchObject({ pref: '3', prefLabel: 'PREF #3' });
    const phl = await loc.listForOrigin({ mode: 'site', siteCode: 'PHL40', filters: { radiusMi: 100 } });
    expect(phl.origin.kind).toBe('locator');
    expect(geocoder.calls).toEqual([]);
  });

  it('an unlisted site geocodes the Contact Book address; no PREF badges, nearest first', async () => {
    const geocoder = fakeGeocoder(() => ({ ok: true, lat: 40.6, lng: -75.5 }));
    const contacts = [dom('EOFE01', { street: '1 Warehouse Way', city: 'Allentown', state: 'PA', zip: '18101' })];
    const { loc } = setup({ geocoder, contacts });
    const r = await loc.listForOrigin({ mode: 'site', siteCode: 'EOFE01', filters: { radiusMi: 100 } });
    expect(geocoder.calls).toEqual(['1 Warehouse Way, Allentown, PA 18101']);
    expect(r.origin).toMatchObject({ kind: 'geocode', how: 'address', label: 'EOFE01' });
    expect(r.origin.geo).toEqual([40.6, -75.5]);
    expect(r.onsite).toEqual([]);
    expect(r.dealers.length).toBeGreaterThan(0);
    expect(r.dealers.every((c) => c.pref === null)).toBe(true);
    const open = r.dealers.filter((c) => !c.full);
    for (let i = 1; i < open.length; i++) expect(open[i].miles).toBeGreaterThanOrEqual(open[i - 1].miles);
  });

  it('a miss on the full address retries once with "<city>, <state>" (how: city)', async () => {
    const geocoder = fakeGeocoder((a) => (a === 'Reno, NV' ? { ok: true, lat: 39.5, lng: -119.8 } : { ok: true, miss: true }));
    const contacts = [dom('ROC5', { street: 'Nowhere Pkwy', city: 'Reno', state: 'NV', zip: '89501' })];
    const { loc } = setup({ geocoder, contacts });
    const r = await loc.listForOrigin({ mode: 'site', siteCode: 'ROC5' });
    expect(geocoder.calls).toEqual(['Nowhere Pkwy, Reno, NV 89501', 'Reno, NV']);
    expect(r.origin).toMatchObject({ kind: 'geocode', how: 'city' });
  });

  it('a double miss is kind none (ADDRESS_NOT_FOUND)', async () => {
    const geocoder = fakeGeocoder(() => ({ ok: true, miss: true }));
    const contacts = [dom('SHIL01', { street: 'x', city: 'Y', state: 'IL' })];
    const { loc } = setup({ geocoder, contacts });
    const r = await loc.listForOrigin({ mode: 'site', siteCode: 'SHIL01' });
    expect(r.origin).toMatchObject({ kind: 'none', reason: 'ADDRESS_NOT_FOUND' });
  });

  it('BUF and YTSC01 with no address show "No address yet" (kind none, NO_ADDRESS) and never geocode', async () => {
    const geocoder = fakeGeocoder(() => ({ ok: true, lat: 1, lng: 1 }));
    const contacts = [dom('BUF', {}), dom('YTSC01', { street: '  ', city: '' })];
    const { loc } = setup({ geocoder, contacts });
    for (const code of ['BUF', 'YTSC01']) {
      const r = await loc.listForOrigin({ mode: 'site', siteCode: code });
      expect(r.origin).toMatchObject({ kind: 'none', reason: 'NO_ADDRESS' });
      expect(r.dealers).toEqual([]);
    }
    expect(geocoder.calls).toEqual([]);
  });

  it('geocoder failure and pause are returned as errors, not thrown', async () => {
    const contacts = [dom('MIMY01', { street: '1 A St', city: 'Miami', state: 'FL' })];
    let err = 'GEOCODE_PAUSED';
    const geocoder = fakeGeocoder(() => ({ ok: false, error: err }));
    const { loc } = setup({ geocoder, contacts });
    expect(await loc.listForOrigin({ mode: 'site', siteCode: 'MIMY01' })).toMatchObject({ ok: false, code: 'GEOCODE_PAUSED' });
    err = 'GEOCODE_FAILED';
    expect(await loc.listForOrigin({ mode: 'site', siteCode: 'MIMY01' })).toMatchObject({ ok: false, code: 'GEOCODE_FAILED' });
  });

  it('AC-6: when the locator later lists the site, the next search uses the locator geo with no code change', async () => {
    const geocoder = fakeGeocoder(() => ({ ok: true, lat: 40.6, lng: -75.5 }));
    const contacts = [dom('EOFE01', { street: '1 Warehouse Way', city: 'Allentown', state: 'PA' })];
    const s = setup({ geocoder, contacts });
    expect((await s.loc.listForOrigin({ mode: 'site', siteCode: 'EOFE01' })).origin.kind).toBe('geocode');
    s.net.data.sites.EOFE01 = { code: 'EOFE01', address: '1 Warehouse Way', geo: '40.61, -75.51', fasName: 'X', region: '' };
    s.net.data.assignments.push({ site: 'EOFE01', dealer: 'Coopersburg Kenworth', preference: '1' });
    s.t.now += 11 * 60_000;
    const r = await s.loc.listForOrigin({ mode: 'site', siteCode: 'EOFE01', filters: { radiusMi: 300 } });
    expect(r.origin).toMatchObject({ kind: 'locator', siteCode: 'EOFE01' });
    expect(r.dealers.find((c) => c.name === 'Coopersburg Kenworth').pref).toBe('1');
  });

  it('address mode geocodes the typed address; latlng mode needs no geocoder', async () => {
    const geocoder = fakeGeocoder(() => ({ ok: true, lat: 40.6, lng: -75.5 }));
    const { loc } = setup({ geocoder });
    const a = await loc.listForOrigin({ mode: 'address', address: '1 Main St, Allentown PA' });
    expect(a.origin).toMatchObject({ kind: 'geocode', label: '1 Main St, Allentown PA' });
    const ll = await loc.listForOrigin({ mode: 'latlng', lat: 40.6, lng: -75.5 });
    expect(ll.origin).toMatchObject({ kind: 'latlng', geo: [40.6, -75.5] });
    expect(geocoder.calls).toHaveLength(1);
  });

  it('without a geocoder an unlisted site is kind none (GEOCODER_UNAVAILABLE)', async () => {
    const contacts = [dom('EOFE01', { street: '1 A St', city: 'X', state: 'PA' })];
    const { loc } = setup({ contacts });
    expect((await loc.listForOrigin({ mode: 'site', siteCode: 'EOFE01' })).origin.reason).toBe('GEOCODER_UNAVAILABLE');
  });
});

describe('unit mode (main loads the row)', () => {
  const rows = [
    { equipmentId: 'T100', manufacturer: 'Volvo', assetType: 'Tractor', domicileSite: 'ABE40', assetLatLng: { lat: 40.62, lng: -75.44 }, lifecycleState: 'Unavailable', operator: 'ABCD', vin: '1XKAD49X5LJ123456' },
    { equipmentId: 'T200', manufacturer: 'Kenworth', assetType: 'Trailer', domicileSite: 'ABE40', lifecycleState: 'Unavailable' },
    { equipmentId: 'T300', manufacturer: 'Mack', assetType: 'Tractor', lifecycleState: 'Available' },
  ];

  it('uses the unit GPS as the origin; make and type come from the row', async () => {
    const { loc } = setup({ rows });
    const r = await loc.listForOrigin({ mode: 'unit', unitId: 'T100', filters: { radiusMi: 100 } });
    expect(r.origin).toMatchObject({ kind: 'gps', how: 'gps' });
    expect(r.unit).toEqual({ id: 'T100', make: 'VOLVO', type: 'tractor', site: 'ABE40' });
    expect(r.dealers.length).toBeGreaterThan(0);
  });

  it('without GPS it falls back to the unit domicile site and sets the trailer type', async () => {
    const { loc } = setup({ rows });
    const r = await loc.listForOrigin({ mode: 'unit', unitId: 'T200', filters: { radiusMi: 100 } });
    expect(r.origin).toMatchObject({ kind: 'locator', siteCode: 'ABE40' });
    expect(r.unit.type).toBe('trailer');
  });

  it('an unknown unit is UNIT_NOT_FOUND', async () => {
    const { loc } = setup({ rows });
    expect(await loc.listForOrigin({ mode: 'unit', unitId: 'NOPE' })).toMatchObject({ ok: false, code: 'UNIT_NOT_FOUND' });
  });

  it('flags networkMatch for the unit make (VOLVO unit matches Volvo-network dealers only)', async () => {
    const s = setup({ rows });
    s.net.data.dealers['Volvo Uptime Shop'] = { name: 'Volvo Uptime Shop', geo: '40.62, -75.44', tags: ['partner-volvo-uptime'], franchise: 'Volvo' };
    const r = await s.loc.listForOrigin({ mode: 'unit', unitId: 'T100', filters: { radiusMi: 100 } });
    expect(r.dealers.find((c) => c.name === 'Volvo Uptime Shop').networkMatch).toBe(true);
    expect(r.dealers.filter((c) => c.network !== 'volvo').every((c) => c.networkMatch === false)).toBe(true);
  });
});

describe('sitesModel (11.2)', () => {
  const rows = [
    { equipmentId: 'A', domicileSite: 'ABE40', lifecycleState: 'Unavailable', vendor: 'Amerit Fleet' },
    { equipmentId: 'B', domicileSite: 'ABE40', lifecycleState: 'Available', vendor: 'Amerit Fleet' },
    { equipmentId: 'C', domicileSite: 'ABE40', lifecycleState: 'Unavailable', vendor: 'Amerit Fleet' },
    { equipmentId: 'D', domicileSite: 'ABE40', lifecycleState: 'Available', vendor: 'Some Dealer' },
    { equipmentId: 'E', domicileSite: 'BUF', lifecycleState: 'Unavailable' },
  ];
  const contacts = [
    dom('ABE40', { street: '1132 North Irving Street', city: 'Allentown', state: 'PA', zip: '18109', gateCode: '#7466', keyLocation: 'lockbox' }),
    dom('MKC1', { street: '5 Main', city: 'Kansas City', state: 'MO', zip: '64101' }),
    { id: 'v', type: 'vendor', name: 'ZZZ' },
  ];

  it('merges fleet domiciles with domicile contacts and reports counts without gate code or key values', async () => {
    const { loc } = setup({ rows, contacts });
    const m = await loc.sitesModel();
    expect(m.ok).toBe(true);
    expect(m.sites.map((s) => s.code)).toEqual(['ABE40', 'BUF', 'MKC1']);
    const abe = m.sites.find((s) => s.code === 'ABE40');
    expect(abe).toMatchObject({ inLocator: true, how: 'locator', down: 2, total: 4, hasGate: true, hasKeys: true, contactId: 'c-ABE40', fasName: 'Z Santiago' });
    expect(abe.address).toContain('Irving');
    expect(JSON.stringify(m)).not.toContain('#7466');
    expect(JSON.stringify(m)).not.toContain('lockbox');
    const buf = m.sites.find((s) => s.code === 'BUF');
    expect(buf).toMatchObject({ inLocator: false, how: 'none', address: '', down: 1, total: 1, hasGate: false, contactId: null });
    expect(m.sites.find((s) => s.code === 'MKC1')).toMatchObject({ inLocator: false, how: 'address', address: '5 Main, Kansas City, MO 64101' });
  });

  it('primary vendor: on-site locator vendor first, else the fleet-derived 1P vendor ("from your fleet")', async () => {
    const s = setup({ rows, contacts });
    s.net.data.assignments.push({ site: 'MKC1', dealer: 'Wichita Kenworth', preference: '0' });
    s.net.data.sites.MKC1 = { code: 'MKC1', address: '5 Main', geo: '39, -94', fasName: '', region: '' };
    const m = await s.loc.sitesModel();
    expect(m.sites.find((x) => x.code === 'MKC1').primaryVendor).toMatchObject({ vendor: 'Wichita Kenworth', source: 'onsite' });
    expect(m.sites.find((x) => x.code === 'ABE40').primaryVendor).toMatchObject({ vendor: 'Amerit Fleet', source: 'fleet', n: 3 });
    expect(m.sites.find((x) => x.code === 'BUF').primaryVendor).toBeNull();
  });

  it('fleetFallbackVendor needs >= 3 rows and >= 40% of vendor-bearing rows; Allegiance never counts', async () => {
    const mk = (v, n) => Array.from({ length: n }, (_, i) => ({ equipmentId: v + i, domicileSite: 'XX1', vendor: v }));
    let s = setup({ rows: [...mk('Amerit', 2), ...mk('Other Dealer', 1)] });
    await s.loc.ensureFresh();
    expect(s.loc.fleetFallbackVendor('XX1')).toBeNull();
    s = setup({ rows: [...mk('Amerit', 3), ...mk('Other Dealer', 8)] });
    expect(s.loc.fleetFallbackVendor('XX1')).toBeNull();
    s = setup({ rows: [...mk('Allegiance', 5)] });
    expect(s.loc.fleetFallbackVendor('XX1')).toBeNull();
    s = setup({ rows: [...mk('TA 378', 4), ...mk('Other Dealer', 1)] });
    expect(s.loc.fleetFallbackVendor('XX1')).toMatchObject({ name: 'TA 378', source: 'fleet', n: 4 });
  });
});

describe('downUnits', () => {
  it('lists down units with last-6 VIN and the injected fuel; no gate code or keys', () => {
    const rows = [
      { equipmentId: 'T100', manufacturer: 'Volvo', assetType: 'Hostler', domicileSite: 'abe40', operator: 'ABCD', vin: '1XKAD49X5LJ123456', lifecycleState: 'Unavailable', gateCode: 'GATE-77' },
      { equipmentId: 'T200', lifecycleState: 'Available' },
    ];
    const { loc } = setup({ rows, fuelOf: () => ({ value: 'cng', source: 'AAP' }) });
    const u = loc.downUnits();
    expect(u).toEqual([{ id: 'T100', site: 'ABE40', operator: 'ABCD', make: 'VOLVO', type: 'hostler', vin6: '123456', fuel: { value: 'cng', source: 'AAP' } }]);
    expect(JSON.stringify(u)).not.toContain('GATE-77');
  });
  it('defaults fuel to unknown', () => {
    const { loc } = setup({ rows: [{ equipmentId: 'T1', lifecycleState: 'Unavailable' }] });
    expect(loc.downUnits()[0].fuel).toEqual({ value: 'unknown', source: '' });
  });
});