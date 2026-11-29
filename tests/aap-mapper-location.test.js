// tests/aap-mapper-location.test.js — offsite follow-up F3 (design §B17, AC18): toFleetRow sets
// aapExpectedCompletedAt / reportedLocation* / destination* only when the WO carries the source.
// Without those sources the output is byte-identical to the 5138e3a mapper.
process.env.TZ = 'America/New_York';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as V from './fixtures/extract/relay-vendors.js';
import * as R39 from './fixtures/extract/relay-39582-volvo.js';
const require = createRequire(import.meta.url);
const mapper = require('../src/scrapers/aap_api_mapper');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadBaseMapper() {
  try {
    const src = execFileSync('git', ['-C', ROOT, 'show', '5138e3a:src/scrapers/aap_api_mapper.js'], { encoding: 'utf8' });
    const p = path.join(os.tmpdir(), 'offsite-fu-base-mapper-' + process.pid + '.js');
    fs.writeFileSync(p, src);
    const m = require(p);
    fs.unlinkSync(p);
    return m;
  } catch (_) { return null; }
}
const BASE = loadBaseMapper();
const NOW = new Date(2026, 10, 11, 12, 0).getTime();
const NEW_KEYS = ['aapExpectedCompletedAt', 'reportedLocationType', 'reportedLocationName',
  'destinationType', 'destinationName', 'destinationCity', 'destinationState'];
const woOf = (id, vendor, extra = {}) => Object.assign({ id: 'svc-' + id, workRequestId: 'wr-' + id, assetDisplayName: id, vendor,
  scheduledDateTime: Date.parse('2026-10-27T12:00:00Z'), vendorWorkOrderIds: [] }, extra);
const FIX = [['39582', 'VOLVO', R39.serviceDetail], ['IND260261', 'TA', V.relayIND260261], ['322355', 'AMERIT', V.relay322355]];
afterEach(() => { vi.useRealTimers(); });

describe('toFleetRow F3 location / ETC fields', () => {
  it('the 5138e3a mapper is available', () => {
    expect(BASE && typeof BASE.toFleetRow).toBe('function');
  });

  it('without the new sources: byte-identical to 5138e3a and no new key', () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    for (const [id, vendor, sd] of FIX) {
      const bare = mapper.toFleetRow(woOf(id, vendor), null, sd);
      expect(JSON.stringify(bare)).toBe(JSON.stringify(BASE.toFleetRow(woOf(id, vendor), null, sd)));
      for (const k of NEW_KEYS) expect(k in bare, k).toBe(false);
    }
  });

  it('an empty destination (no type or code) and an empty expected completion add no key', () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const wo = woOf('X1', 'TA', { destination: { city: 'Allentown', subRegion: 'PA' }, expectedCompletedDateTime: '' });
    const out = mapper.toFleetRow(wo, null, null);
    for (const k of NEW_KEYS) expect(k in out, k).toBe(false);
    expect(JSON.stringify(out)).toBe(JSON.stringify(BASE.toFleetRow(wo, null, null)));
  });

  it('with the sources: every key present; nothing else changes', () => {
    vi.useFakeTimers(); vi.setSystemTime(NOW);
    const extra = {
      expectedCompletedDateTime: Date.parse('2026-11-20T21:00:00Z'),
      reportedLocation: { type: 'VENDOR', geofenceName: 'M&K Truck Centers Dunmore', code: 'MK-DUN' },
      destination: { type: 'VENDOR', code: 'MK-DUN', city: 'Dunmore', subRegion: 'PA' },
    };
    const wo = woOf('39582', 'VOLVO', extra);
    const out = mapper.toFleetRow(wo, null, R39.serviceDetail);
    expect(out).toMatchObject({
      aapExpectedCompletedAt: '2026-11-20T21:00:00.000Z',
      reportedLocationType: 'VENDOR', reportedLocationName: 'M&K Truck Centers Dunmore',
      destinationType: 'VENDOR', destinationName: 'MK-DUN', destinationCity: 'Dunmore', destinationState: 'PA',
    });
    const stripped = Object.assign({}, out);
    for (const k of NEW_KEYS) delete stripped[k];
    expect(JSON.stringify(stripped)).toBe(JSON.stringify(BASE.toFleetRow(wo, null, R39.serviceDetail)));
  });

  it('reportedLocationName falls back to the code; destination with only a code sets the name', () => {
    const out = mapper.toFleetRow(woOf('X2', 'TA', { reportedLocation: { code: 'ABE4' }, destination: { code: 'D1' } }), null, null);
    expect(out.reportedLocationName).toBe('ABE4');
    expect('reportedLocationType' in out).toBe(false);
    expect(out.destinationName).toBe('D1');
    expect('destinationType' in out).toBe(false);
    expect('destinationCity' in out).toBe(false);
  });
});
