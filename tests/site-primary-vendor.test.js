import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { createSiteVendors, SITE_PRIMARY_1P_RE } = require('../src/dealers/site-vendors');
const { createLocator, DATA_URL, COUNTS_URL } = require('../src/dealers/locator');
const { rawData, rawCounts, clone } = require('./fixtures/dealers/make-raw.cjs');
const ROOT = path.join(__dirname, '..');

function memStore() {
  const m = new Map();
  return {
    load: (k, d) => (m.has(k) ? clone(m.get(k)) : (d !== undefined ? d : null)),
    save: (k, v) => { m.set(k, clone(v)); },
    _m: m,
  };
}

let t; let store; let sv;
beforeEach(() => { t = { now: 1_000_000 }; store = memStore(); sv = createSiteVendors({ store, now: () => t.now }); });
const step = () => { t.now += 1000; };
const vre = (o) => sv.noteRecommendation(Object.assign({ site: 'ABE40', unitId: 'T1', area: 'Brakes', vendor: 'Amerit', ruleName: 'Rule A', autoAssignable: true, source: 'VRE' }, o));

describe('SITE_PRIMARY_1P_RE (narrower than the repo VENDOR_1P_RE)', () => {
  it('matches real 1P vendors', () => {
    for (const v of ['Cox Automotive', 'Amerit Fleet Solutions', 'TA', 'TravelCenters of America', 'Velociti', 'Road Ready', 'Goodyear']) expect(SITE_PRIMARY_1P_RE.test(v)).toBe(true);
  });
  it('does not match locator dealers or generic words', () => {
    for (const v of ['Allegiance \u2013 Scranton', 'Allegiance Truck Centers - Hartford', 'Ascendance Truck Centers - Allentown', 'Mobile Truck Repair', 'Onsite Service']) expect(SITE_PRIMARY_1P_RE.test(v)).toBe(false);
  });
});

describe('VRE capture', () => {
  it('a WR-create capture saves the site primary with source, unit and age', () => {
    expect(vre({}).ok).toBe(true);
    expect(sv.primaryFor('abe40')).toMatchObject({ vendor: 'Amerit', ruleName: 'Rule A', autoAssignable: true, source: 'VRE', unitId: 'T1', area: 'BRAKES', at: 1_000_000 });
    expect(store.load('sitePrimaryVendors').version).toBe(1);
  });

  it('Tires and TOW captures go to byArea and never replace the primary', () => {
    vre({});
    step(); vre({ area: 'Tires', vendor: 'Goodyear' });
    step(); vre({ area: 'TOW', vendor: 'Some Tow Co' });
    expect(sv.primaryFor('ABE40').vendor).toBe('Amerit');
    const v = sv.viewFor('ABE40');
    expect(v.tires).toMatchObject({ vendor: 'Goodyear' });
    expect(v.tow).toMatchObject({ vendor: 'Some Tow Co' });
  });

  it('a Tires/TOW capture cannot create the primary on its own', () => {
    vre({ area: 'Tires', vendor: 'Goodyear' });
    expect(sv.primaryFor('ABE40')).toBeNull();
  });

  it('a newer VRE capture replaces the primary; an older one does not', () => {
    vre({ vendor: 'Amerit' });
    step(); vre({ vendor: 'TA' });
    expect(sv.primaryFor('ABE40').vendor).toBe('TA');
    t.now -= 5000; vre({ vendor: 'Cox' });
    expect(sv.primaryFor('ABE40').vendor).toBe('TA');
  });

  it('keeps at most 20 areas per site and 500 sites (oldest dropped)', () => {
    for (let i = 0; i < 25; i++) { step(); vre({ area: 'AREA' + i }); }
    expect(Object.keys(store.load('sitePrimaryVendors').bySite.ABE40.byArea)).toHaveLength(20);
    for (let i = 0; i < 505; i++) { step(); vre({ site: 'S' + i }); }
    expect(Object.keys(store.load('sitePrimaryVendors').bySite).length).toBeLessThanOrEqual(500);
  });

  it('validates input and never throws', () => {
    expect(vre({ site: 'bad site!' })).toMatchObject({ ok: false, code: 'BAD_SITE' });
    expect(vre({ vendor: '   ' })).toMatchObject({ ok: false, code: 'NO_VENDOR' });
    expect(sv.noteRecommendation(null).ok).toBe(false);
    const boom = createSiteVendors({ store: { load: () => null, save: () => { throw new Error('disk'); } } });
    expect(() => boom.noteRecommendation({ site: 'ABE40', vendor: 'Amerit' })).not.toThrow();
    expect(boom.noteRecommendation({ site: 'ABE40', vendor: 'Amerit' }).ok).toBe(false);
    expect(createSiteVendors({}).primaryFor('ABE40')).toBeNull();
  });
});

describe('RCA capture (weaker source)', () => {
  const rca = (o) => sv.noteRecommendation(Object.assign({ site: 'ABE40', unitId: 'T9', area: 'Brakes', vendor: 'Amerit', source: 'RCA' }, o));

  it('is stored in byArea.RCA and shown only as the labelled fallback', () => {
    rca({ vendor: 'Some Dealer' });
    expect(sv.viewFor('ABE40').rca).toMatchObject({ vendor: 'Some Dealer', source: 'RCA', area: 'RCA' });
    expect(sv.primaryFor('ABE40')).toBeNull();
  });

  it('a locator dealer or a generic "mobile" vendor never becomes the primary', () => {
    for (const v of ['Allegiance \u2013 Scranton', 'Allegiance Truck Centers - Hartford', 'Ascendance Truck Centers - Allentown', 'Mobile Truck Repair']) {
      rca({ vendor: v });
      expect(sv.primaryFor('ABE40')).toBeNull();
    }
  });

  it('a 1P vendor becomes the primary only when no VRE capture exists, and a later VRE capture replaces it', () => {
    rca({ vendor: 'Amerit Fleet' });
    expect(sv.primaryFor('ABE40')).toMatchObject({ vendor: 'Amerit Fleet', source: 'RCA' });
    step(); vre({ vendor: 'TA' });
    expect(sv.primaryFor('ABE40')).toMatchObject({ vendor: 'TA', source: 'VRE' });
  });

  it('never replaces a VRE primary', () => {
    vre({ vendor: 'TA' });
    step(); rca({ vendor: 'Amerit Fleet' });
    expect(sv.primaryFor('ABE40')).toMatchObject({ vendor: 'TA', source: 'VRE' });
  });

  it('a Tires or TOW WR never sets the primary', () => {
    rca({ vendor: 'Goodyear', area: 'Tires' });
    rca({ vendor: 'TA', area: 'TOW' });
    expect(sv.primaryFor('ABE40')).toBeNull();
  });
});

describe('Sites model uses the captured primary first', () => {
  function locatorWith(siteVendors, over) {
    const net = { data: rawData(), counts: rawCounts() };
    const httpGet = async (url) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(url === DATA_URL ? net.data : url === COUNTS_URL ? net.counts : {}) });
    return createLocator(Object.assign({
      httpGet, now: () => 1, store: memStore(), siteVendors,
      fleetRows: () => [{ equipmentId: 'A', domicileSite: 'ABE40' }],
      contacts: () => [],
    }, over));
  }

  it('VRE capture > RCA fallback (labelled) > on-site vendor > fleet', async () => {
    const loc = locatorWith(sv);
    vre({ vendor: 'Amerit' });
    step(); vre({ area: 'Tires', vendor: 'Goodyear' });
    let m = await loc.sitesModel();
    expect(m.sites.find((s) => s.code === 'ABE40').primaryVendor).toMatchObject({ vendor: 'Amerit', source: 'VRE', unitId: 'T1', byArea: { tires: 'Goodyear' } });

    const sv2 = createSiteVendors({ store: memStore(), now: () => 5 });
    sv2.noteRecommendation({ site: 'ABE40', vendor: 'Some Dealer', source: 'RCA', area: 'Brakes' });
    m = await locatorWith(sv2).sitesModel();
    expect(m.sites.find((s) => s.code === 'ABE40').primaryVendor).toMatchObject({ vendor: 'Some Dealer', source: 'RCA', label: 'RCA (assigned vendor)' });

    m = await locatorWith(createSiteVendors({ store: memStore() })).sitesModel();
    expect(m.sites.find((s) => s.code === 'ABE40').primaryVendor).toBeNull();
  });
});

describe('store key and static guards', () => {
  it('sitePrimaryVendors is registered and shared; an unregistered key still throws', () => {
    const paths = require('../src/config/paths');
    paths.setDataDir(fs.mkdtempSync(path.join(require('os').tmpdir(), 'site-vendors-')));
    const realStore = require('../src/store');
    expect(() => realStore.save('sitePrimaryVendors', { version: 1, bySite: {} })).not.toThrow();
    expect(realStore.load('sitePrimaryVendors')).toEqual({ version: 1, bySite: {} });
    expect(() => realStore.save('sitePrimaryVendorsTypo', {})).toThrow(/Unknown store/);
    expect(require('../src/cluster/sync-engine').SHARED_KEYS).toContain('sitePrimaryVendors');
  });

  it('the dealer modules never reference createRepair or confirmVendor: true', () => {
    const dir = path.join(ROOT, 'src/dealers');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/createRepair/);
      expect(src, f).not.toMatch(/confirmVendor\s*:\s*true/);
    }
  });

  it('the hosts call the capture inside try/catch at the three read points', () => {
    const api = fs.readFileSync(path.join(ROOT, 'src/scrapers/aap_api.js'), 'utf8');
    expect((api.match(/_captureSiteVendor\(assetFull, opts, recommendation\)/g) || []).length).toBe(2);
    expect(api).toMatch(/function _captureSiteVendor[\s\S]*?catch \(_\) \{ \/\* capture is best effort \*\/ \}/);
    const rca = fs.readFileSync(path.join(ROOT, 'src/rca/autofill.js'), 'utf8');
    expect(rca).toContain('_captureSiteVendor(detail, asset, at);');
    expect(rca).toMatch(/function _captureSiteVendor[\s\S]*?catch \(_\) \{ \/\* capture is best effort \*\/ \}/);
  });
});
