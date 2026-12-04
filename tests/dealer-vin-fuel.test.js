import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createVinFuel, VPIC_URL } = require('../src/dealers/vin-fuel');

const DAY = 24 * 3600 * 1000;
const V = (n) => ('1XKAD49X5LJ' + String(100000 + n)).slice(0, 17); // 17 chars, valid alphabet
const vpic = (recs) => ({ status: 200, headers: {}, body: JSON.stringify({ Results: recs }) });
const rec = (vin, primary, secondary) => ({ VIN: vin, FuelTypePrimary: primary || '', FuelTypeSecondary: secondary || '' });

function memStore() {
  const m = new Map(); let saves = 0;
  return {
    load: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : (d !== undefined ? d : null)),
    save: (k, v) => { saves++; m.set(k, JSON.parse(JSON.stringify(v))); },
    saves: () => saves, _m: m,
  };
}

let t; let store; let posts; let reply; let vf;
function make() {
  posts = [];
  vf = createVinFuel({
    store, now: () => t.now,
    httpPost: async (url, o) => { posts.push({ url, body: o.body }); return reply(o); },
  });
  return vf;
}
beforeEach(() => { t = { now: 1_700_000_000_000 }; store = memStore(); reply = () => vpic([]); make(); });

describe('decodeBatch', () => {
  it('posts form data to the vPIC host with ";"-joined VINs and caches CNG / Diesel / EV', async () => {
    reply = () => vpic([rec(V(1), 'Compressed Natural Gas (CNG)'), rec(V(2), 'Diesel'), rec(V(3), 'Electric')]);
    const r = await vf.decodeBatch([V(1), V(2), V(3)]);
    expect(r).toEqual({ ok: true, decoded: 3, sent: 3 });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe(VPIC_URL);
    expect(new URL(posts[0].url).hostname).toBe('vpic.nhtsa.dot.gov');
    expect(posts[0].body).toBe('format=json&data=' + [V(1), V(2), V(3)].join(';'));
    const doc = store.load('vinFuelCache');
    expect(doc.byVin[V(1)]).toMatchObject({ fuel: 'CNG', src: 'VIN' });
    expect(doc.byVin[V(2)].fuel).toBe('Diesel');
    expect(doc.byVin[V(3)].fuel).toBe('EV');
  });

  it('secondary fuel counts (diesel primary with natural gas secondary is CNG-capable)', async () => {
    reply = () => vpic([rec(V(1), '', 'Compressed Natural Gas (CNG)')]);
    await vf.decodeBatch([V(1)]);
    expect(store.load('vinFuelCache').byVin[V(1)].fuel).toBe('CNG');
  });

  it('sends at most 50 VINs per request and drops invalid or duplicate VINs', async () => {
    const many = Array.from({ length: 60 }, (_, i) => V(i));
    const r = await vf.decodeBatch([...many, 'short', V(0), 'I'.repeat(17)]);
    expect(r.sent).toBe(50);
    expect(posts[0].body.split('data=')[1].split(';')).toHaveLength(50);
  });

  it('sends nothing when no valid VIN is given', async () => {
    expect(await vf.decodeBatch(['x', '', null])).toEqual({ ok: true, decoded: 0, sent: 0 });
    expect(posts).toHaveLength(0);
  });

  it('ignores result rows whose VIN was not sent', async () => {
    reply = () => vpic([rec(V(1), 'Diesel'), rec(V(9), 'Diesel')]);
    await vf.decodeBatch([V(1)]);
    const doc = store.load('vinFuelCache');
    expect(doc.byVin[V(9)]).toBeUndefined();
    expect(doc.byVin[V(1)].fuel).toBe('Diesel');
  });

  it('a decode with no fuel answer is cached as null and retried only after 30 days', async () => {
    reply = () => vpic([rec(V(1), '')]);
    await vf.decodeBatch([V(1)]);
    expect(store.load('vinFuelCache').byVin[V(1)].fuel).toBeNull();
    const rows = [{ lifecycleState: 'Unavailable', vin: V(1) }];
    expect(vf.pendingVins(rows)).toEqual([]);
    t.now += 29 * DAY;
    expect(vf.pendingVins(rows)).toEqual([]);
    t.now += 2 * DAY;
    expect(vf.pendingVins(rows)).toEqual([V(1)]);
  });

  it('a real answer is cached forever (never pending again)', async () => {
    reply = () => vpic([rec(V(1), 'Diesel')]);
    await vf.decodeBatch([V(1)]);
    t.now += 5000 * DAY;
    expect(vf.pendingVins([{ lifecycleState: 'Unavailable', vin: V(1) }])).toEqual([]);
  });

  it('network errors, HTTP errors and bad bodies return ok:false and cache nothing', async () => {
    reply = () => { throw new Error('boom'); };
    expect((await vf.decodeBatch([V(1)])).ok).toBe(false);
    reply = () => ({ status: 500, headers: {}, body: '' });
    expect((await vf.decodeBatch([V(1)])).code).toBe('HTTP_500');
    reply = () => ({ status: 200, headers: {}, body: 'nope' });
    expect((await vf.decodeBatch([V(1)])).code).toBe('BAD_JSON');
    reply = () => ({ status: 200, headers: {}, body: '{"Results":1}' });
    expect((await vf.decodeBatch([V(1)])).code).toBe('BAD_SHAPE');
    expect(store._m.has('vinFuelCache')).toBe(false);
  });

  it('caps each map at 5000 entries, evicting the oldest', async () => {
    const doc = { version: 1, byVin: {}, byAaid: {} };
    for (let i = 0; i < 5000; i++) doc.byVin['OLD' + i] = { fuel: 'Diesel', at: i + 1 };
    store.save('vinFuelCache', doc);
    make();
    reply = () => vpic([rec(V(1), 'Diesel')]);
    await vf.decodeBatch([V(1)]);
    const out = store.load('vinFuelCache').byVin;
    expect(Object.keys(out)).toHaveLength(5000);
    expect(out.OLD0).toBeUndefined();
    expect(out[V(1)]).toBeDefined();
  });
});

describe('afterSync', () => {
  it('decodes only DOWN rows without fuel, once; steady state makes zero requests', async () => {
    reply = (o) => vpic(o.body.split('data=')[1].split(';').map((v) => rec(v, 'Compressed Natural Gas (CNG)')));
    const rows = [
      { lifecycleState: 'Unavailable', vin: V(1) },
      { lifecycleState: 'Unavailable', vin: V(2), fuelType: 'Diesel', fuelSource: 'AAP' },
      { lifecycleState: 'Active', vin: V(3) },
      { lifecycleState: 'Unavailable', vin: 'bad' },
      { lifecycleState: 'Unavailable', vin: V(1) },
    ];
    const r = await vf.afterSync(rows);
    expect(r).toMatchObject({ ok: true, decoded: 1, sent: 1 });
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toBe('format=json&data=' + V(1));
    expect(rows[0]).toMatchObject({ fuelType: 'CNG', fuelSource: 'VIN' });
    expect(await vf.afterSync(rows)).toEqual({ ok: true, sent: 0 });
    expect(posts).toHaveLength(1);
  });

  it('without an injected httpPost it never reaches the real host under vitest', async () => {
    const vf2 = createVinFuel({ store: memStore(), now: () => t.now });
    expect(await vf2.afterSync([{ lifecycleState: 'Unavailable', vin: V(1) }])).toMatchObject({ ok: true, sent: 0, skipped: 'TEST_ENV' });
  });

  it('never throws on bad input', async () => {
    expect((await vf.afterSync(null)).ok).toBe(true);
    reply = () => { throw new Error('x'); };
    const r = await vf.afterSync([{ lifecycleState: 'Unavailable', vin: V(7) }]);
    expect(r.ok).toBe(false);
  });
});

describe('resolve (trust order)', () => {
  it('AAP value first', () => {
    expect(vf.resolve({ fuelType: 'Diesel', fuelSource: 'AAP' })).toEqual({ value: 'diesel', source: 'AAP' });
    expect(vf.resolve({ fuelType: 'CNG', fuelSource: 'AAP', model: 'x' })).toEqual({ value: 'cng', source: 'AAP' });
    expect(vf.resolve({ fuelType: 'EV', fuelSource: 'AAP' })).toEqual({ value: 'ev', source: 'AAP' });
  });
  it('then the VIN cache', async () => {
    reply = () => vpic([rec(V(1), 'Diesel')]);
    await vf.decodeBatch([V(1)]);
    expect(vf.resolve({ vin: V(1) })).toEqual({ value: 'diesel', source: 'VIN' });
  });
  it('then an explicit CNG in the model text; model that looks like diesel stays unknown', () => {
    expect(vf.resolve({ model: 'Amazon CNG 579' })).toEqual({ value: 'cng', source: 'model' });
    expect(vf.resolve({ model: 'Cascadia 126 Day Cab' })).toEqual({ value: 'unknown', source: '' });
    expect(vf.resolve({})).toEqual({ value: 'unknown', source: '' });
    expect(vf.resolve(null)).toEqual({ value: 'unknown', source: '' });
  });
  it('a VIN-decoded value never overrides a live AAP value', async () => {
    reply = () => vpic([rec(V(1), 'Diesel')]);
    await vf.decodeBatch([V(1)]);
    expect(vf.resolve({ vin: V(1), fuelType: 'CNG', fuelSource: 'AAP' })).toEqual({ value: 'cng', source: 'AAP' });
  });
});
