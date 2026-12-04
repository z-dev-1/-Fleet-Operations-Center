import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { dealerKey, dealerMakes, routeOf, networkOf, sameVendor } = require('../src/dealers/route');
const fx = require('./fixtures/dealers/live-subset.json');

const D = fx.data.dealers;

describe('dealerKey', () => {
  it('normalizes case, accents, ampersand and punctuation', () => {
    expect(dealerKey("Bergey's Truck Centers - New Castle")).toBe('bergey s truck centers new castle');
    expect(dealerKey('M&K Truck Centers - Scranton')).toBe('m and k truck centers scranton');
    expect(dealerKey('Caf\u00e9 \u00c9tienne')).toBe('cafe etienne');
    expect(dealerKey(null)).toBe('');
  });
});

describe('dealerMakes (A6, structured fields only)', () => {
  it('the live Cummins - Hodgkins record serves no make and is not all-makes', () => {
    expect(dealerMakes(D['Cummins - Hodgkins'])).toEqual({ makes: [], allMakes: false });
  });
  it('reads franchise pieces and partner tags', () => {
    expect(dealerMakes({ franchise: 'Volvo, Mack, Hino', tags: [] }).makes).toEqual(['VOLVO', 'MACK', 'HINO']);
    expect(dealerMakes({ franchise: 'Western Star / Freightliner', tags: [] }).makes.sort()).toEqual(['FREIGHTLINER', 'WESTERN STAR']);
    expect(dealerMakes({ franchise: '', tags: ['partner-paccar'] }).makes).toEqual(['KENWORTH', 'PETERBILT', 'PACCAR']);
    expect(dealerMakes({ franchise: '', tags: ['partner-volvo-uptime'] }).makes).toEqual(['VOLVO']);
    expect(dealerMakes({ franchise: '', tags: ['partner-dtna'] }).makes).toEqual(['FREIGHTLINER', 'WESTERN STAR', 'DAIMLER']);
  });
  it('allMakes only from the exact phrase "all makes"', () => {
    expect(dealerMakes({ capabilities: 'All makes/models.', franchise: 'Kenworth' }).allMakes).toBe(true);
    expect(dealerMakes({ capabilities: 'services every brand', franchise: '' }).allMakes).toBe(false);
    expect(dealerMakes({ capabilities: '', franchise: 'All Makes' }).allMakes).toBe(true);
  });
  it('capabilities prose never yields a make (CIT Kenworth text on Hodgkins)', () => {
    expect(dealerMakes({ franchise: 'Cummins', capabilities: 're-direct to OEM (CIT Kenworth - Wood Dale)', tags: [] }).makes).toEqual([]);
  });
});

describe('routeOf (A15, 6d/6e)', () => {
  it('integrated only for the integration-reach tag, whatever the franchise', () => {
    const r = routeOf({ tags: ['integration-reach'], franchise: 'Volvo' });
    expect(r).toMatchObject({ integrated: true, method: 'reach' });
    expect(routeOf(D['MHC Kenworth - Olathe']).integrated).toBe(true);
  });
  it('Volvo or Mack franchise goes via the Decisiv portal', () => {
    const r = routeOf(D['M&K Truck Centers - Scranton']);
    expect(r).toMatchObject({ integrated: false, method: 'decisiv' });
    expect(r.label).toBe('Not in Relay Garage \u00b7 via Decisiv portal');
  });
  it('partner-dtna tag or Freightliner/Western Star franchise goes via the DTNA portal', () => {
    expect(routeOf({ tags: ['partner-dtna'], franchise: '' }).method).toBe('dtna');
    expect(routeOf({ tags: [], franchise: 'Freightliner' }).method).toBe('dtna');
    expect(routeOf({ tags: [], franchise: 'Western Star' }).method).toBe('dtna');
  });
  it('route-none is a broker; PACCAR-only and plain independents are direct', () => {
    const b = routeOf({ tags: ['route-none'], franchise: '' });
    expect(b.method).toBe('broker');
    expect(b.short).toBe('Broker via TA or similar');
    expect(routeOf({ tags: ['partner-paccar'], franchise: 'Kenworth' }).method).toBe('direct');
    expect(routeOf({ tags: [], franchise: '' }).method).toBe('direct');
  });
  it('Cummins - Hodgkins is via direct with no make', () => {
    expect(routeOf(D['Cummins - Hodgkins']).method).toBe('direct');
  });
  it('the old "call to set up" wording exists nowhere under src or renderer/src', () => {
    const root = path.resolve(__dirname, '..');
    const hits = [];
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.name === 'node_modules' || e.name === 'vendor') continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(js|ts|html|css)$/.test(e.name) && /call to set up/i.test(fs.readFileSync(p, 'utf8'))) hits.push(p);
      }
    };
    walk(path.join(root, 'src'));
    if (fs.existsSync(path.join(root, 'renderer', 'src'))) walk(path.join(root, 'renderer', 'src'));
    expect(hits).toEqual([]);
  });
});

describe('networkOf', () => {
  it('maps partner tags', () => {
    expect(networkOf({ tags: ['partner-volvo-uptime'] })).toBe('volvo');
    expect(networkOf({ tags: ['partner-paccar'] })).toBe('paccar');
    expect(networkOf({ tags: ['partner-dtna'] })).toBe('dtna');
    expect(networkOf({ tags: [] })).toBe('independent');
  });
});

describe('sameVendor (5.2 step 1h)', () => {
  const cases = [
    ['Allegiance', 'Allegiance \u2013 Scranton', true],
    ['Amerit', 'Amerit', true],
    ['Volvo (ASIST)', 'M&K Truck Centers \u2013 Scranton', false],
    ['Volvo (ASIST)', 'Volvo Trucks of Scranton', true],
    ['TA', 'TA 378', true],
    ['Penske Truck Leasing', 'Penske Truck Leasing \u2013 Reading', true],
    ['Allegiance Fleet Services', 'Allegiance \u2013 Scranton', true],
    ['Amerit Fleet Solutions', 'Amerit \u2013 Allentown', true],
    ['Mack', 'Mack Trucks Allentown', true],
    ['Amerit', 'Merit Truck Service', false],
    ['', 'Anything', false],
    [null, 'Anything', false],
    ['Amerit', '', false],
  ];
  for (const [v, dn, want] of cases) {
    it(JSON.stringify(v) + ' vs ' + JSON.stringify(dn) + ' = ' + want, () => {
      expect(sameVendor(v, dn)).toBe(want);
    });
  }
  it('a one-word vendor never matches by token containment', () => {
    expect(sameVendor('Volvo', 'Bergey Volvo Mack Center')).toBe(false);
  });
});
