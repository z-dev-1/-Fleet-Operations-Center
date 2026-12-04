import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { locateUnit, cleanAddress, validGps } = require('../src/dealers/unit-location');

const SITE = { lat: 40.6267, lng: -75.4445 };
const base = (over) => Object.assign({ domicileSite: 'ABE40' }, over);
const L = (row, deps) => locateUnit(row, Object.assign({ siteGeo: SITE }, deps));
// a point ~0.9 mi / ~1.1 mi north of the site (1 deg lat ~ 69.09 mi)
const north = (mi) => ({ lat: SITE.lat + mi / 69.09, lng: SITE.lng });

describe('locateUnit (DESIGN 9.2a)', () => {
  it('step 1: rtLocation AT_YARD is yard; AT_DEALER, IN_TRANSIT and ELSEWHERE are off-site', () => {
    expect(L(base({ rtLocation: { cls: 'AT_YARD' } }))).toMatchObject({ kind: 'yard', basis: 'rtLocation' });
    for (const cls of ['AT_DEALER', 'IN_TRANSIT', 'ELSEWHERE']) {
      expect(L(base({ rtLocation: { cls } }))).toMatchObject({ kind: 'offsite', basis: 'rtLocation' });
    }
  });
  it('a stale rtLocation (UNKNOWN) falls through to the geofence', () => {
    expect(L(base({ rtLocation: { cls: 'UNKNOWN' }, assetGeofence: 'ABE40' }))).toMatchObject({ kind: 'yard', basis: 'geofence' });
    expect(L(base({ rtLocation: { cls: 'UNKNOWN' }, assetGeofence: 'Bergey Truck Center' }))).toMatchObject({ kind: 'offsite', basis: 'geofence' });
  });
  it('step 2: geofence equal to the domicile (any case) is yard; another site code or a name is off-site', () => {
    expect(L(base({ assetGeofence: 'abe40' }))).toMatchObject({ kind: 'yard', basis: 'geofence' });
    expect(L(base({ assetGeofence: 'PHL40' }))).toMatchObject({ kind: 'offsite', basis: 'geofence', geofence: 'PHL40' });
    expect(L(base({ assetGeofence: 'Pilot Travel Center' }))).toMatchObject({ kind: 'offsite' });
  });
  it('step 3: GPS 0.9 mi from the site is yard, 1.1 mi is off-site', () => {
    expect(L(base({ assetLatLng: north(0.9) }))).toMatchObject({ kind: 'yard', basis: 'gps' });
    const off = L(base({ assetLatLng: north(1.1) }));
    expect(off).toMatchObject({ kind: 'offsite', basis: 'gps' });
    expect(off.gps.lat).toBeCloseTo(north(1.1).lat, 6);
  });
  it('GPS (0,0) and the Aperia placeholder are ignored', () => {
    expect(L(base({ assetLatLng: { lat: 0, lng: 0 } }))).toMatchObject({ kind: 'yard', basis: 'default', gps: null });
    expect(L(base({ assetLatLng: { lat: -11.11111, lng: 11.11111 } }))).toMatchObject({ kind: 'yard', basis: 'default', gps: null });
    expect(validGps(0, 0)).toBe(false);
    expect(validGps(40, -75)).toBe(true);
    expect(validGps(NaN, 1)).toBe(false);
  });
  it('accepts a "lat,lng" string and returns gps for either kind', () => {
    const r = L(base({ assetLatLng: SITE.lat + ',' + SITE.lng }));
    expect(r.gps).toEqual({ lat: SITE.lat, lng: SITE.lng });
  });
  it('step 4: no evidence is yard/default', () => {
    expect(L(base({}))).toMatchObject({ kind: 'yard', basis: 'default', gps: null });
    expect(locateUnit(base({ assetLatLng: north(5) }), {})).toMatchObject({ kind: 'yard', basis: 'default' });
  });
  it('uses injected distanceMi and validGps', () => {
    const r = locateUnit(base({ assetLatLng: { lat: 1, lng: 1 } }), { siteGeo: SITE, distanceMi: () => 50, validGps: () => true });
    expect(r.kind).toBe('offsite');
  });
  it('has no requires (pure)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/dealers/unit-location.js'), 'utf8');
    expect(src).not.toMatch(/\brequire\s*\(/);
  });
});

describe('cleanAddress', () => {
  it('collapses whitespace without re-punctuating', () => {
    expect(cleanAddress('9400 Leavenworth Rd  Kansas City, KS 66109')).toBe('9400 Leavenworth Rd Kansas City, KS 66109');
    expect(cleanAddress('98 Grove St, Dupont, PA, 18641')).toBe('98 Grove St, Dupont, PA, 18641');
  });
  it('strips control characters, trims, and clips to 120 with an ellipsis', () => {
    expect(cleanAddress('  a\u0000b\n c ')).toBe('a b c');
    const long = cleanAddress('x'.repeat(300));
    expect(long).toHaveLength(120);
    expect(long.endsWith('\u2026')).toBe(true);
    expect(cleanAddress(null)).toBe('');
  });
});
