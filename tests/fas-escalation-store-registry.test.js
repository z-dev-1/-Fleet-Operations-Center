// FAS escalation alert: the fasEscalationSeen store key is registered (store.save throws otherwise)
// and resolves to a JSON file under the data dir, not SQLite.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
let tmp;
let store;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fas-esc-store-'));
  require('../src/config/paths').setDataDir(tmp);
  store = require('../src/store');
});
afterAll(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });
describe('fasEscalationSeen REGISTRY key', () => {
  it('saves and loads fas_escalation_seen.json under the data dir', () => {
    const v = { initializedAt: 1, updatedAt: 2, seen: { 'U1|WR1': { unit: 'U1', wr: 'WR1', firstSeenAt: 1, inAppAt: 1, slackAt: null, slackTries: 0 } } };
    store.save('fasEscalationSeen', v);
    expect(fs.existsSync(path.join(tmp, 'fas_escalation_seen.json'))).toBe(true);
    expect(store.load('fasEscalationSeen', null)).toEqual(v);
    expect(store.REGISTRY.fasEscalationSeen()).toBe(path.join(tmp, 'fas_escalation_seen.json'));
    expect(store.SQLITE_KEYS.has('fasEscalationSeen')).toBe(false);
  });
});
describe('aap_api.resolveDomicileFilter (shared fleet-build scope)', () => {
  it('uses settings.domiciles uppercased, opts.domiciles first, defaults when absent', () => {
    const aap = require('../src/scrapers/aap_api');
    const { DEFAULT_DOMICILES } = require('../src/config/defaults');
    store.save('settings', { domiciles: [' dxx1 ', 'opr1'] });
    expect(aap.resolveDomicileFilter()).toEqual(['DXX1', 'OPR1']);
    expect(aap.resolveDomicileFilter({ domiciles: ['abc'] })).toEqual(['ABC']);
    store.save('settings', {});
    expect(aap.resolveDomicileFilter()).toEqual((DEFAULT_DOMICILES || []).map((d) => String(d).trim().toUpperCase()));
  });
});
