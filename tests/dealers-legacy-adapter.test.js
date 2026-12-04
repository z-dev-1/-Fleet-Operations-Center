import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { toLegacyVendor, legacyVendors, splitAddress } = require('../src/dealers/legacy-adapter');
const { validateData } = require('../src/dealers/validate');
const { rawData } = require('./fixtures/dealers/make-raw.cjs');

const v = validateData(rawData({ filler: 0 })).data;
const byName = (n) => v.dealers.find((d) => d.name === n);
const ctx = (extra) => Object.assign({ assignments: v.assignments, sites: v.sites, open: null }, extra);

describe('splitAddress (no two-letter-state assumption)', () => {
  it('strips ", <city>, <ST> <zip>" from a normal address', () => {
    expect(splitAddress(byName('M&K Truck Centers - Scranton'))).toEqual({ street: '125 Monahan Ave', city: 'Dunmore', state: 'PA', zip: '18512' });
    expect(splitAddress(byName('MHC Kenworth - Olathe'))).toEqual({ street: '1301 S Hamilton Cir', city: 'Olathe', state: 'KS', zip: '66061' });
  });
  it('the live "Illinois" record keeps the whole address as the street, state as given', () => {
    expect(splitAddress(byName('Cummins - Hodgkins'))).toEqual({ street: '6140 River Road, Hodgkins, Illinois 60525', city: 'Hodgkins', state: 'Illinois', zip: '' });
  });
  it('a comma between state and zip, "USA" and empty state fall back to the dealer fields', () => {
    expect(splitAddress({ address: '98 Grove St, Dupont, PA, 18641', city: 'Dupont', state: 'PA' })).toEqual({ street: '98 Grove St, Dupont, PA, 18641', city: 'Dupont', state: 'PA', zip: '' });
    expect(splitAddress({ address: '1 Road', city: 'X', state: 'USA' }).state).toBe('USA');
    expect(splitAddress({ address: '', city: '', state: '' })).toEqual({ street: '', city: '', state: '', zip: '' });
    expect(splitAddress({ address: '1 Road', city: 'X', state: 'x'.repeat(40) }).state).toHaveLength(20);
  });
});

describe('toLegacyVendor', () => {
  it('returns the legacy vendor shape with a stable id and the raw phone text', () => {
    const r = toLegacyVendor(byName('MHC Kenworth - Olathe'), ctx({ open: 17 }));
    expect(r).toMatchObject({
      id: 'dl:mhc-kenworth-olathe', type: 'vendor', name: 'MHC Kenworth - Olathe', company: 'MHC Kenworth - Olathe',
      street: '1301 S Hamilton Cir', city: 'Olathe', state: 'KS', zip: '66061',
      phone: '(913) 971-1516', email: 'ray.pollard@mhc.com', poc: 'Ray Pollard', hours: '24/7',
      cng: false, mobile: false, reach: true, openUnits: 17, source: 'dealer-locator', affiliation: 'paccar',
    });
    expect(r.phones).toEqual([{ display: '(913) 971-1516', e164: '+19139711516' }]);
  });

  it('domiciles, per-site preference and mileage come from the assignments (rank 0 excluded)', () => {
    const raw = rawData({ filler: 0 });
    raw.assignments.push({ site: 'ABE40', dealer: 'Wichita Kenworth', preference: '0' });
    raw.assignments.push({ site: 'AVP40', dealer: 'Wichita Kenworth', preference: 'C' });
    const d2 = validateData(raw).data;
    const wk = d2.dealers.find((d) => d.name === 'Wichita Kenworth');
    const r = toLegacyVendor(wk, { assignments: d2.assignments, sites: d2.sites });
    expect(r.domiciles).toEqual(expect.arrayContaining(['ICT2', 'AVP40']));
    expect(r.domiciles).not.toContain('ABE40');
    expect(r.preferenceByDomicile.ICT2).toBe(3);
    expect(r.preferenceByDomicile.AVP40).toBe('C');
    expect(r.preference).toBe(3);
    expect(r.mileageByDomicile.ICT2).toBeGreaterThanOrEqual(0);
    expect(Object.keys(r.mileageByDomicile)).toContain('AVP40');
    expect(Number.isInteger(r.mileageByDomicile.ICT2 * 10)).toBe(true);
    expect(r.openUnits).toBeNull();
  });

  it('makes: derived from franchise and tags; empty means all makes (allMakes true)', () => {
    const mk = toLegacyVendor(byName('M&K Truck Centers - Scranton'), ctx());
    expect(mk.makes).toEqual(['VOLVO', 'MACK', 'HINO']);
    expect(mk.make).toBe('VOLVO');
    expect(mk.allMakes).toBe(false);
    expect(mk.affiliation).toBe('independent');
    const all = toLegacyVendor(byName('MHC Kenworth - Olathe'), ctx());
    expect(all.allMakes).toBe(true);
    expect(all.makes).toEqual([]);
    expect(all.make).toBe('');
    const none = toLegacyVendor(byName('Cummins - Hodgkins'), ctx());
    expect(none.makes).toEqual([]);
    expect(none.allMakes).toBe(true);
  });

  it('flags cng and mobile from tags', () => {
    expect(toLegacyVendor(byName('Cummins - Hodgkins'), ctx()).cng).toBe(true);
    expect(toLegacyVendor(byName('M&K Truck Centers - Scranton'), ctx()).mobile).toBe(true);
  });

  it('the two colliding Premier dealers get distinct ids', () => {
    const a = toLegacyVendor(byName('Premier Truck Group Of Salt Lake City'), ctx());
    const b = toLegacyVendor(byName('Premier Truck Group of Salt Lake City'), ctx());
    expect(a.id).not.toBe(b.id);
  });

  it('is pure: no requires beyond the pure dealer helpers, no input mutation', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/dealers/legacy-adapter.js'), 'utf8');
    const reqs = src.match(/require\('[^']+'\)/g);
    expect(reqs.sort()).toEqual(["require('./geo')", "require('./phone')", "require('./route')"]);
    const before = JSON.stringify(byName('Wichita Kenworth'));
    toLegacyVendor(byName('Wichita Kenworth'), ctx());
    expect(JSON.stringify(byName('Wichita Kenworth'))).toBe(before);
  });
});

describe('legacyVendors(snapshot, {siteCode, unitType})', () => {
  const snap = { dealers: v.dealers, assignments: v.assignments, sites: v.sites, openUnits: (n) => (n === 'Coopersburg Kenworth' ? 2 : null) };
  it('lists the dealers assigned to the site, nearest first, with miles for that site', () => {
    const r = legacyVendors(snap, { siteCode: 'ABE2' });
    expect(r.length).toBeGreaterThanOrEqual(3);
    const miles = r.map((x) => x.mileageByDomicile.ABE2);
    expect(miles).toEqual(miles.slice().sort((a, b) => a - b));
    expect(r.find((x) => x.name === 'Coopersburg Kenworth').openUnits).toBe(2);
    expect(r.every((x) => x.domiciles.includes('ABE2'))).toBe(true);
  });
  it('filters by unit type and drops rating-0 and on-site-only dealers', () => {
    const d = v.dealers.map((x) => (x.name === 'Coopersburg Kenworth' ? Object.assign({}, x, { unitTypes: ['tractor'] }) : x));
    const s = Object.assign({}, snap, { dealers: d });
    expect(legacyVendors(s, { siteCode: 'ABE2', unitType: 'trailer' }).map((x) => x.name)).not.toContain('Coopersburg Kenworth');
    expect(legacyVendors(s, { siteCode: 'ABE2', unitType: 'tractor' }).map((x) => x.name)).toContain('Coopersburg Kenworth');
    expect(legacyVendors(snap, { siteCode: 'MDW40' })).toEqual([]);
  });
  it('returns [] for no site or no snapshot', () => {
    expect(legacyVendors(snap, {})).toEqual([]);
    expect(legacyVendors(null, { siteCode: 'ABE2' })).toEqual([]);
  });
});
