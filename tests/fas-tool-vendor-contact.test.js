import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'fas-tool-vendor-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const { setDataDir } = require('../src/config/paths');
setDataDir(tmpDir);

const store = require('../src/store');
const locMod = require('../src/dealers/locator');
const tools = require('../src/orcha/fas/tool-registry');

const realGet = locMod.getLocator;
const internal = () => ({ slackId: 'U_INT', name: 'Zila', type: 'internal', operators: [], domiciles: [],
  allowedDataCategories: ['unit_status', 'work_orders', 'vendor_contact'], permittedRequestTypes: [], enabled: true });
const carrier = () => ({ slackId: 'U_C', name: 'C', type: 'carrier', operators: ['TUZR'], domiciles: [],
  allowedDataCategories: ['unit_status'], permittedRequestTypes: [], enabled: true });

const AMERIT = { key: 'amerit fleet solutions', name: 'Amerit Fleet Solutions' };
function install(loaded) {
  const calls = { refresh: 0 };
  locMod.getLocator = () => ({
    peek: () => (loaded ? { dealerByName: (n) => (/amerit/i.test(n) ? { dealer: AMERIT, ambiguous: [] } : { dealer: null, ambiguous: [] }) } : null),
    toLegacy: (d) => ({ name: d.name, phone: '555-1', email: 'a@b.example', street: '1 Main', city: 'Allentown', state: 'PA', zip: '18101', domiciles: ['ABE40'] }),
    ensureFresh: async () => { calls.refresh++; return { ok: true }; },
  });
  return calls;
}

beforeEach(() => { store.save('contacts', [{ id: 'v1', type: 'vendor', name: 'Amerit Old Card', phone: 'OLD' }]); });
afterEach(() => { locMod.getLocator = realGet; });
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('GET_VENDOR_CONTACT reads the dealer locator', () => {
  it('returns the locator dealer with source dealer-locator, never a stored vendor card', async () => {
    install(true);
    const r = await tools.runTool('GET_VENDOR_CONTACT', { vendor: 'Amerit' }, { profile: internal() });
    expect(r.ok).toBe(true);
    const by = Object.fromEntries(r.verifiedFacts.map((f) => [f.field, f]));
    expect(by.vendorName.value).toBe('Amerit Fleet Solutions');
    expect(by.phone.value).toBe('555-1');
    expect(by.address.value).toBe('1 Main, Allentown, PA, 18101');
    expect(r.verifiedFacts.every((f) => f.source === 'dealer-locator')).toBe(true);
  });

  it('with no snapshot loaded reports "not loaded yet" and starts one background refresh', async () => {
    const calls = install(false);
    const r = await tools.runTool('GET_VENDOR_CONTACT', { vendor: 'Amerit' }, { profile: internal() });
    expect(r.ok).toBe(false);
    expect(r.error).toBe('dealer data not loaded yet');
    await new Promise((res) => setTimeout(res, 5));
    expect(calls.refresh).toBe(1);
  });

  it('keeps the vendor_contact authorization check', async () => {
    install(true);
    const r = await tools.runTool('GET_VENDOR_CONTACT', { vendor: 'Amerit' }, { profile: carrier() });
    expect(r.denied).toBe(true);
  });

  it('reports not found for an unknown name', async () => {
    install(true);
    const r = await tools.runTool('GET_VENDOR_CONTACT', { vendor: 'Nobody Motors' }, { profile: internal() });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/vendor not found/);
  });
});
