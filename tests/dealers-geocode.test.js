import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createGeocoder, normKey, HOST } = require('../src/dealers/geocode');

const JSON_HDR = { 'content-type': 'application/json; charset=utf-8' };
const hit = (lat, lon, name) => ({ status: 200, headers: JSON_HDR, body: JSON.stringify([{ lat: String(lat), lon: String(lon), display_name: name || 'Somewhere' }]) });
const empty = () => ({ status: 200, headers: JSON_HDR, body: '[]' });

function memStore() {
  const m = new Map();
  return {
    load: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : (d !== undefined ? d : null)),
    save: (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); },
    _m: m,
  };
}

let calls; let responder; let store;
function make(extra) {
  calls = [];
  const httpGet = async (url, opts) => {
    calls.push({ url, at: Date.now(), headers: opts && opts.headers });
    return responder(url);
  };
  return createGeocoder(Object.assign({ httpGet, store }, extra));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'));
  store = memStore();
  responder = () => hit(40.5, -75.4, 'Allentown');
});
afterEach(() => { vi.useRealTimers(); });

describe('geocode request shape', () => {
  it('uses only the Nominatim host with an identifying User-Agent and Accept-Language', async () => {
    const g = make();
    const r = await g.geocode('1132 North Irving Street Allentown PA');
    expect(r).toMatchObject({ ok: true, lat: 40.5, lng: -75.4, label: 'Allentown' });
    expect(calls).toHaveLength(1);
    const u = new URL(calls[0].url);
    expect(u.protocol).toBe('https:');
    expect(u.hostname).toBe(HOST);
    expect(u.searchParams.get('format')).toBe('jsonv2');
    expect(u.searchParams.get('limit')).toBe('1');
    expect(u.searchParams.get('countrycodes')).toBe('us,ca');
    expect(u.searchParams.get('q')).toBe('1132 North Irving Street Allentown PA');
    expect(calls[0].headers['User-Agent']).toMatch(/^FleetOperationsCenter\/\S+ \(internal fleet tool\)$/);
    expect(calls[0].headers['Accept-Language']).toBe('en');
  });
});

describe('rate limit and coalescing', () => {
  it('spaces request starts at least 1100 ms apart', async () => {
    const g = make();
    const a = g.geocode('1 A Street');
    const b = g.geocode('2 B Street');
    const c = g.geocode('3 C Street');
    await vi.runAllTimersAsync();
    await Promise.all([a, b, c]);
    expect(calls).toHaveLength(3);
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(1100);
    expect(calls[2].at - calls[1].at).toBeGreaterThanOrEqual(1100);
  });

  it('concurrent calls for the same normalized address share one request', async () => {
    const g = make();
    const a = g.geocode('1 A Street, Town');
    const b = g.geocode('  1 a   street, town ');
    await vi.runAllTimersAsync();
    expect((await a).ok).toBe(true);
    expect((await b).ok).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('disk cache', () => {
  it('a hit is served forever without a request, also after a restart', async () => {
    const g = make();
    await g.geocode('1 A Street');
    expect(calls).toHaveLength(1);
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    const again = await g.geocode('1 a street');
    expect(again).toMatchObject({ ok: true, cached: true });
    const g2 = make();
    expect(await g2.geocode('1 A Street')).toMatchObject({ ok: true, cached: true });
    expect(calls).toHaveLength(0);
  });

  it('a changed address is geocoded again (unchanged is never geocoded twice)', async () => {
    const g = make();
    await g.geocode('1 A Street');
    const p = g.geocode('2 A Street');
    await vi.runAllTimersAsync();
    await p;
    expect(calls).toHaveLength(2);
  });

  it('a zero-result answer is a negative entry reused for 7 days, then retried', async () => {
    responder = () => empty();
    const g = make();
    expect(await g.geocode('Nowhere Rd')).toEqual({ ok: true, miss: true });
    expect(await g.geocode('nowhere rd')).toMatchObject({ ok: true, miss: true, cached: true });
    expect(calls).toHaveLength(1);
    vi.setSystemTime(new Date('2026-12-09T13:00:00Z'));
    const p = g.geocode('Nowhere Rd');
    await vi.runAllTimersAsync();
    await p;
    expect(calls).toHaveLength(2);
  });

  it('network and HTTP errors are not cached: the next search retries', async () => {
    let n = 0;
    responder = () => { n++; if (n === 1) return { status: 500, headers: JSON_HDR, body: '{}' }; return hit(1, 2); };
    const g = make();
    expect(await g.geocode('1 A Street')).toEqual({ ok: false, error: 'GEOCODE_FAILED' });
    const p = g.geocode('1 A Street');
    await vi.runAllTimersAsync();
    expect(await p).toMatchObject({ ok: true, lat: 1, lng: 2 });
  });

  it('evicts the oldest 100 entries when the cache reaches 500', async () => {
    const entries = {};
    for (let i = 0; i < 500; i++) entries['addr ' + i] = { lat: 1, lng: 2, label: '', at: i + 1 };
    store.save('geocodeCache', { version: 1, entries });
    const g = make();
    const p = g.geocode('brand new address');
    await vi.runAllTimersAsync();
    await p;
    const doc = store.load('geocodeCache');
    expect(Object.keys(doc.entries)).toHaveLength(401);
    expect(doc.entries['addr 0']).toBeUndefined();
    expect(doc.entries['addr 99']).toBeUndefined();
    expect(doc.entries['addr 100']).toBeDefined();
    expect(doc.entries['brand new address']).toBeDefined();
  });
});

describe('response validation and circuit breaker', () => {
  it('rejects non-array, out-of-range and non-numeric answers without caching', async () => {
    const g = make();
    responder = () => ({ status: 200, headers: JSON_HDR, body: '{"a":1}' });
    expect((await g.geocode('x street')).error).toBe('GEOCODE_FAILED');
    responder = () => hit(95, 10);
    let p = g.geocode('y street'); await vi.runAllTimersAsync();
    expect((await p).error).toBe('GEOCODE_FAILED');
    responder = () => ({ status: 200, headers: JSON_HDR, body: JSON.stringify([{ lat: 'abc', lon: '1' }]) });
    p = g.geocode('z street'); await vi.runAllTimersAsync();
    expect((await p).error).toBe('GEOCODE_FAILED');
    expect(store._m.has('geocodeCache')).toBe(false);
  });

  it('clips the label to 200 chars', async () => {
    responder = () => hit(1, 2, 'x'.repeat(500));
    const g = make();
    expect((await g.geocode('1 A Street')).label).toHaveLength(200);
  });

  it('HTTP 429 opens a 10-minute breaker (no requests), then recovers', async () => {
    responder = () => ({ status: 429, headers: JSON_HDR, body: '{}' });
    const g = make();
    expect(await g.geocode('1 A Street')).toEqual({ ok: false, error: 'GEOCODE_PAUSED' });
    expect(await g.geocode('2 B Street')).toEqual({ ok: false, error: 'GEOCODE_PAUSED' });
    expect(calls).toHaveLength(1);
    vi.setSystemTime(new Date('2026-12-01T12:10:01Z'));
    responder = () => hit(1, 2);
    const p = g.geocode('2 B Street'); await vi.runAllTimersAsync();
    expect(await p).toMatchObject({ ok: true });
  });

  it('403 also opens the breaker; blank addresses are invalid', async () => {
    responder = () => ({ status: 403, headers: JSON_HDR, body: '{}' });
    const g = make();
    expect((await g.geocode('1 A Street')).error).toBe('GEOCODE_PAUSED');
    expect(await g.geocode('   ')).toEqual({ ok: false, error: 'INVALID_ADDRESS' });
    expect(normKey('  1  A Street, ')).toBe('1 a street');
  });
});
