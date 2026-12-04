import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { validateData, validateCounts } = require('../src/dealers/validate');
const { parseGeo, miles } = require('../src/dealers/geo');
const { rawData, rawCounts, header } = require('./fixtures/dealers/make-raw.cjs');

describe('fixture header (A2)', () => {
  it('records the live counts it was captured from', () => {
    expect(header.dealers).toBeGreaterThan(800);
    expect(header.sites).toBeGreaterThan(200);
    expect(header.countsDealers).toBeGreaterThan(50);
  });
});

describe('geo', () => {
  it('parses "lat, lng" and rejects junk or out-of-range', () => {
    expect(parseGeo('41.43, -75.61')).toEqual([41.43, -75.61]);
    expect(parseGeo('')).toBeNull();
    expect(parseGeo('91, 10')).toBeNull();
    expect(parseGeo('1, 181')).toBeNull();
    expect(parseGeo('abc')).toBeNull();
    expect(parseGeo(null)).toBeNull();
  });
  it('haversine is ~0 for same point and plausible for known distance', () => {
    expect(miles([40, -75], [40, -75])).toBeCloseTo(0, 5);
    // Scranton PA to Allentown PA is roughly 75 miles
    const d = miles([41.409, -75.662], [40.602, -75.471]);
    expect(d).toBeGreaterThan(50);
    expect(d).toBeLessThan(70);
  });
});

describe('validateData', () => {
  it('accepts the live subset and keeps both colliding Premier dealers (A5)', () => {
    const v = validateData(rawData());
    expect(v.ok).toBe(true);
    const keys = v.data.dealers.map((d) => d.key);
    expect(keys).toContain('premier truck group of salt lake city');
    expect(keys).toContain('premier truck group of salt lake city#2');
    expect(new Set(keys).size).toBe(keys.length);
    expect(v.data.dealers.find((d) => d.key.endsWith('#2')).name).toBe('Premier Truck Group of Salt Lake City');
  });

  it('rejects wrong shapes', () => {
    expect(validateData(null).code).toBe('BAD_SHAPE');
    expect(validateData({ dealers: [], assignments: [], sites: {} }).code).toBe('BAD_SHAPE');
    expect(validateData({ dealers: {}, assignments: {}, sites: {} }).code).toBe('BAD_SHAPE');
  });

  it('rejects more than 5000 dealers', () => {
    const dealers = {};
    for (let i = 0; i < 5001; i++) dealers['d' + i] = { name: 'd' + i };
    expect(validateData({ dealers, assignments: [], sites: {} }).code).toBe('TOO_MANY');
  });

  it('sets geo null for missing or malformed geo and counts them', () => {
    const raw = rawData({ filler: 0 });
    raw.dealers.Bad = { name: 'Bad', geo: 'nowhere' };
    raw.dealers.Missing = { name: 'Missing' };
    const v = validateData(raw);
    expect(v.data.dealers.find((d) => d.name === 'Bad').geo).toBeNull();
    expect(v.data.dealers.find((d) => d.name === 'Missing').geo).toBeNull();
    expect(v.stats.noGeo).toBeGreaterThanOrEqual(2);
  });

  it('clamps strings, strips control chars, restricts tags and unit types', () => {
    const raw = rawData({ filler: 0 });
    raw.dealers.Messy = {
      name: 'Messy', address: 'x'.repeat(500), city: 'A\u0000B\nC', state: 'Illinois-Is-Long-Enough-To-Clip', capabilities: 'y'.repeat(900),
      unitTypes: 'Tractor, Trailer, Spaceship', rating: '0', tags: ['CNG', 'bad tag!', 'x'.repeat(41), 'mobile', 7],
      geo: '10, 10',
    };
    const d = validateData(raw).data.dealers.find((x) => x.name === 'Messy');
    expect(d.address.length).toBe(300);
    expect(d.capabilities.length).toBe(600);
    expect(d.city).toBe('A B C');
    expect(d.state.length).toBe(20);
    expect(d.unitTypes).toEqual(['tractor', 'trailer']);
    expect(d.tags).toEqual(['cng', 'mobile']);
    expect(d.rating).toBe('0');
  });

  it('treats empty unitTypes as all (A4) and ignores unknown rating values', () => {
    const raw = rawData({ filler: 0 });
    raw.dealers.Plain = { name: 'Plain', unitTypes: '', rating: '5', geo: '1, 1' };
    const d = validateData(raw).data.dealers.find((x) => x.name === 'Plain');
    expect(d.unitTypes).toEqual([]);
    expect(d.rating).toBe('');
  });

  it('drops bad assignments and sites', () => {
    const raw = rawData({ filler: 0 });
    const base = validateData(raw).stats.droppedAssignments;
    raw.assignments.push({ site: 'bad site!', dealer: 'Wichita Kenworth', preference: '1' });
    raw.assignments.push({ site: 'XYZ1', dealer: 'No Such Dealer', preference: '1' });
    raw.assignments.push({ site: 'XYZ2', dealer: 'Wichita Kenworth', preference: '9x' });
    raw.sites['bad code!'] = { code: 'x', geo: '1,1' };
    const v = validateData(raw);
    expect(v.stats.droppedAssignments - base).toBe(3);
    expect(v.data.sites['bad code!']).toBeUndefined();
  });

  it('removes __proto__ / constructor / prototype keys without polluting', () => {
    const raw = JSON.parse('{"dealers":{"__proto__":{"name":"x","geo":"1,1"},"constructor":{"name":"c"},"Ok":{"name":"Ok","geo":"1,1"}},"assignments":[],"sites":{"__proto__":{"geo":"1,1"}}}');
    const v = validateData(raw);
    expect(v.data.dealers.map((d) => d.name)).toEqual(['Ok']);
    expect(({}).polluted).toBeUndefined();
  });

  it('marks dealers whose assignments are all preference 0 as on-site only (A3)', () => {
    const raw = rawData({ filler: 0 });
    raw.dealers.Onsite = { name: 'Onsite', geo: '1, 1' };
    raw.assignments.push({ site: 'ABE2', dealer: 'Onsite', preference: '0' });
    raw.dealers.Mixed = { name: 'Mixed', geo: '1, 1' };
    raw.assignments.push({ site: 'ABE2', dealer: 'Mixed', preference: '0' });
    raw.assignments.push({ site: 'ABE3', dealer: 'Mixed', preference: '2' });
    const v = validateData(raw);
    expect(v.data.dealers.find((d) => d.name === 'Onsite').onsiteOnly).toBe(true);
    expect(v.data.dealers.find((d) => d.name === 'Mixed').onsiteOnly).toBe(false);
    expect(v.data.dealers.find((d) => d.name === 'Wichita Kenworth').onsiteOnly).toBe(false);
  });

  it('drops the announcement and derives makes at validation (A6)', () => {
    const raw = rawData({ filler: 0 });
    raw.announcement = '<script>x</script>';
    const v = validateData(raw);
    expect(JSON.stringify(v.data)).not.toContain('script');
    const hod = v.data.dealers.find((d) => d.name === 'Cummins - Hodgkins');
    expect(hod.makes).toEqual([]);
    expect(hod.allMakes).toBe(false);
    const mhc = v.data.dealers.find((d) => d.name === 'MHC Kenworth - Olathe');
    expect(mhc.makes).toContain('KENWORTH');
    expect(mhc.allMakes).toBe(true);
  });
});

describe('validateCounts', () => {
  it('keeps integer counts 0..500 and drops others', () => {
    const v = validateCounts({ counts: { A: 3, B: -1, C: 1.5, D: 501, E: 'x', __proto__x: 1 }, lastUpdated: '2026-01-01T00:00:00Z', totalOpen: 7 });
    expect(v.ok).toBe(true);
    expect(v.counts).toEqual({ A: 3, __proto__x: 1 });
    expect(v.totalOpen).toBe(7);
  });
  it('rejects wrong shape and more than 5000 keys', () => {
    expect(validateCounts({}).code).toBe('BAD_SHAPE');
    const counts = {};
    for (let i = 0; i < 5001; i++) counts['d' + i] = 1;
    expect(validateCounts({ counts }).code).toBe('TOO_MANY');
  });
  it('accepts the live counts fixture', () => {
    expect(validateCounts(rawCounts()).ok).toBe(true);
  });
});
