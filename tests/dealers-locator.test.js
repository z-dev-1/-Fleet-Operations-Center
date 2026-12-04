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

  it('a site that is not in the locator has no origin yet (geocode arrives in a later slice)', async () => {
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
