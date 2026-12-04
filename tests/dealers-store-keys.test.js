import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import fs from 'fs';
const require = createRequire(import.meta.url);
const paths = require('../src/config/paths');

const NEW_KEYS = ['dealerLocatorCache', 'geocodeCache', 'dealerPicks', 'dealerFlags', 'dealerSettings', 'dealerPickResults', 'vinFuelCache', 'sitePrimaryVendors'];

describe('dealer store keys (REGISTRY)', () => {
  beforeEach(() => {
    paths.setDataDir(fs.mkdtempSync(path.join(os.tmpdir(), 'dealers-store-')));
  });

  for (const key of NEW_KEYS) {
    it('store.save accepts ' + key + ' and loads it back', () => {
      const store = require('../src/store');
      expect(store.REGISTRY[key]).toBeTypeOf('function');
      store.save(key, { version: 1, probe: key });
      expect(store.load(key, null)).toEqual({ version: 1, probe: key });
    });
  }

  it('an unregistered key still throws', () => {
    const store = require('../src/store');
    expect(() => store.save('dealerNotRegistered', {})).toThrow(/Unknown store/);
  });

  it('the shared dealer keys are in SHARED_KEYS; the device-local caches are not', () => {
    const { SHARED_KEYS } = require('../src/cluster/sync-engine');
    for (const k of ['dealerPicks', 'dealerFlags', 'dealerSettings', 'dealerPickResults', 'sitePrimaryVendors']) expect(SHARED_KEYS).toContain(k);
    for (const k of ['dealerLocatorCache', 'geocodeCache', 'vinFuelCache']) expect(SHARED_KEYS).not.toContain(k);
  });
});
