import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { normalizeFuel, rawFuelOfAsset } = require('../src/dealers/fuel-normalize');
const { createVinFuel } = require('../src/dealers/vin-fuel');
const mapper = require('../src/scrapers/aap_api_mapper');

// The mapping that lived in rca/autofill.js before it moved (parity reference).
function oldFuelFromAsset(asset) {
  const f = String((asset && asset.asset && asset.asset.attributesText && asset.asset.attributesText.fuelType) || '').toUpperCase();
  if (!f) return null;
  if (/CNG|NATURAL|LNG|RNG/.test(f)) return 'CNG';
  if (/ELECTRIC|BEV|\bEV\b|BATTERY/.test(f)) return 'EV';
  if (/DIESEL|GAS|RD\b|RENEWABLE/.test(f)) return 'Diesel';
  return null;
}

const asset = (fuelType, extra) => ({ asset: { assetType: 'tractor', attributesText: Object.assign({ vin: '1XKAD49X5LJ123456', fuelType, operator: 'ABCD', domicileSite: 'ABE40' }, extra) } });

function memStore() {
  const m = new Map(); let saves = 0;
  return { load: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : (d !== undefined ? d : null)), save: (k, v) => { saves++; m.set(k, JSON.parse(JSON.stringify(v))); }, saves: () => saves };
}

describe('normalizeFuel parity with the old _fuelFromAsset', () => {
  for (const f of ['DIESEL', 'CNG', 'Natural Gas', 'LNG', 'RNG', 'Electric', 'BEV', 'EV', 'Battery', 'Gasoline', 'Renewable Diesel', 'HYDROGEN', 'N/A', '', null, undefined]) {
    it('maps ' + JSON.stringify(f) + ' the same way', () => {
      expect(normalizeFuel(f)).toBe(oldFuelFromAsset(asset(f)));
    });
  }
  it('rawFuelOfAsset reads asset.attributesText.fuelType', () => {
    expect(rawFuelOfAsset(asset('DIESEL'))).toBe('DIESEL');
    expect(rawFuelOfAsset(null)).toBe('');
  });
  it('rca/autofill now requires the shared module (one mapping)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/rca/autofill.js'), 'utf8');
    expect(src).toContain("require('../dealers/fuel-normalize')");
    expect(src).not.toMatch(/CNG\|NATURAL\|LNG\|RNG/);
  });
});

describe('mapper capture (assetDetailFields)', () => {
  it('maps DIESEL and CNG from attributesText.fuelType and keeps the raw text', () => {
    expect(mapper.assetDetailFields(asset('DIESEL'))).toMatchObject({ fuelType: 'Diesel', fuelRaw: 'DIESEL', vin: '1XKAD49X5LJ123456' });
    expect(mapper.assetDetailFields(asset('CNG'))).toMatchObject({ fuelType: 'CNG', fuelRaw: 'CNG' });
  });
  it('missing or unknown fuel gives empty strings (no "N/A" noise)', () => {
    expect(mapper.assetDetailFields(asset(undefined))).toMatchObject({ fuelType: '', fuelRaw: '' });
    expect(mapper.assetDetailFields(asset('N/A'))).toMatchObject({ fuelType: '' });
    expect(mapper.assetDetailFields({})).toMatchObject({ fuelType: '' });
  });
});

describe('row capture (applyToRow / noteAsset)', () => {
  it('live AAP value sets fuelType + fuelSource AAP and is cached by aaid and VIN once', () => {
    const store = memStore();
    const vf = createVinFuel({ store, now: () => 1 });
    const row = { assetId: 'aaid-1', vin: '1XKAD49X5LJ123456' };
    vf.applyToRow(row, { aaid: 'aaid-1', raw: 'CNG' });
    expect(row).toMatchObject({ fuelType: 'CNG', fuelSource: 'AAP' });
    const doc = store.load('vinFuelCache');
    expect(doc.byAaid['aaid-1']).toMatchObject({ fuel: 'CNG', src: 'AAP' });
    expect(doc.byVin['1XKAD49X5LJ123456']).toMatchObject({ fuel: 'CNG' });
    const n = store.saves();
    vf.applyToRow({ vin: '1XKAD49X5LJ123456' }, { aaid: 'aaid-1', raw: 'CNG' });
    expect(store.saves()).toBe(n);
  });

  it('without a live value it falls back to the aaid cache, then the VIN cache, then model CNG', () => {
    const store = memStore();
    const vf = createVinFuel({ store, now: () => 1 });
    vf.noteAsset('aaid-1', '1XKAD49X5LJ123456', 'DIESEL');
    const a = vf.applyToRow({ assetId: 'aaid-1' }, {});
    expect(a).toMatchObject({ fuelType: 'Diesel', fuelSource: 'AAP' });
    const b = vf.applyToRow({ vin: '1XKAD49X5LJ123456' }, {});
    expect(b).toMatchObject({ fuelType: 'Diesel', fuelSource: 'AAP' });
    const c = vf.applyToRow({ model: 'Amazon CNG 579' }, {});
    expect(c).toMatchObject({ fuelType: 'CNG', fuelSource: 'model' });
    const none = vf.applyToRow({ model: 'Cascadia' }, {});
    expect(none).toMatchObject({ fuelType: '', fuelSource: '' });
  });

  it('noteAsset ignores unknown fuel and never throws', () => {
    const vf = createVinFuel({ store: memStore(), now: () => 1 });
    expect(vf.noteAsset('a', 'bad', 'N/A')).toBe(false);
    expect(vf.noteAsset(null, null, 'CNG')).toBe(false);
    expect(() => vf.applyToRow(null, {})).not.toThrow();
  });

  it('the fleet build and WR create paths feed the fuel cache inside try/catch', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src/scrapers/aap_api.js'), 'utf8');
    expect(src).toMatch(/getVinFuel\(\)\.applyToRow\(row, \{ aaid, raw: at\.fuelType \}\)/);
    expect(src).toMatch(/getVinFuel\(\)\.applyToRow\(row, \{ aaid, raw: d\.fuelRaw \}\)/);
    expect(src).toMatch(/getVinFuel\(\)\.noteAsset\(aaid, _at\.vin, _at\.fuelType\)/);
    expect(src).toMatch(/getVinFuel\(\)\.afterSync\(rows\)/);
  });
});

describe('readers now receive real fuel values (render checks, no reader code changed)', () => {
  const rows = [
    { equipmentId: 'T1', lifecycleState: 'Unavailable', operator: 'ABCD', vendor: 'Amerit', fuelType: 'CNG', make: 'Volvo', repairTimeline: 'x', workDuration: '3d' },
    { equipmentId: 'T2', lifecycleState: 'Unavailable', operator: 'ABCD', vendor: 'Amerit', fuelType: 'Diesel', make: 'Volvo', repairTimeline: 'x', workDuration: '3d' },
    { equipmentId: 'T3', lifecycleState: 'Available', operator: 'ABCD', fuelType: 'CNG' },
  ];
  it('review-engine carries the fuel into its unit lines (DBR "N OOS; x CNG, y Diesel" split)', () => {
    const eng = require('../src/dbr/review-engine');
    const computed = eng.computeGroup(rows.filter((r) => eng.isUnavail(r)), rows);
    expect(computed.unavailRows.map((u) => u.fuelType).sort()).toEqual(['CNG', 'Diesel']);
    const prompt = eng.buildReviewPrompt('ABCD', computed);
    expect(prompt).toContain('Fuel: CNG');
    expect(prompt).toContain('Fuel: Diesel');
  });
  it('the other readers still read r.fuelType as-is', () => {
    for (const f of ['src/scheduler/pipeline.js', 'src/asana/email-export.js', 'src/ipc/misc.js']) {
      expect(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).toContain("fuelType: r.fuelType || ''");
    }
  });
});
