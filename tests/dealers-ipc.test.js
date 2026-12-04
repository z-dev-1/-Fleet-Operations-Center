import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { registerDealersHandlers } = require('../src/ipc/dealers');
const ROOT = path.join(__dirname, '..');

function fakeLocator() {
  const calls = [];
  const rec = (n, r) => (...a) => { calls.push([n, ...a]); return typeof r === 'function' ? r(...a) : r; };
  return {
    calls,
    status: rec('status', { ok: true, offline: false }),
    ensureFresh: rec('ensureFresh', { ok: true }),
    listForOrigin: rec('listForOrigin', async (q) => ({ ok: true, echo: q })),
    dealerByName: rec('dealerByName', (name) => (name === 'Amb' ? { dealer: null, ambiguous: ['A', 'B'] } : { dealer: { name }, ambiguous: [] })),
    siteInfo: rec('siteInfo', (c) => ({ code: c })),
    onsiteVendor: rec('onsiteVendor', []),
    sitesModel: rec('sitesModel', async () => ({ ok: true, sites: [] })),
    downUnits: rec('downUnits', [{ id: 'T1' }]),
    legacyVendors: rec('legacyVendors', [{ name: 'V' }]),
  };
}

let handlers; let loc;
function setup(extra) {
  handlers = {};
  loc = fakeLocator();
  registerDealersHandlers({}, Object.assign({ locator: loc, handle: (ch, fn) => { handlers[ch] = fn; } }, extra));
}
const call = (ch, arg) => handlers[ch]({}, arg);

beforeEach(() => setup());

describe('dealers IPC registration', () => {
  it('registers the read-side channels', () => {
    expect(Object.keys(handlers).sort()).toEqual([
      'dealers:by-name', 'dealers:clear-pick', 'dealers:get-flags', 'dealers:get-settings', 'dealers:legacy-vendors', 'dealers:pick-for-unit', 'dealers:pick-result',
      'dealers:recompute-pick', 'dealers:refresh', 'dealers:save-settings', 'dealers:search', 'dealers:set-flag', 'dealers:set-pick', 'dealers:set-ticket-option', 'dealers:site-info', 'dealers:sites', 'dealers:status', 'dealers:ticket-preview', 'dealers:units',
    ]);
  });
  it('is registered in src/ipc/index.js next to the contacts handlers', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/ipc/index.js'), 'utf8');
    expect(src.indexOf("require('./dealers').registerDealersHandlers")).toBeGreaterThan(src.indexOf('registerContactsHandlers();'));
  });
  it("preload exposes 'dealers' and bridge.js is untouched by it", () => {
    const pre = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
    expect(pre).toMatch(/expose\('dealers',/);
    expect(pre).toMatch(/ipcRenderer\.invoke\('dealers:search'/);
    const bridge = fs.readFileSync(path.join(ROOT, 'renderer/src/js/bridge.js'), 'utf8');
    expect(bridge).not.toMatch(/dealers/);
    expect(bridge).not.toMatch(/\bcontacts\b\s*:/);
  });
  it('the renderer client resolves to UNAVAILABLE without window.dealers (no throw)', async () => {
    const { dealerClient } = await import('../renderer/src/js/util/dealer-client.js');
    expect(await dealerClient.status()).toEqual({ ok: false, code: 'UNAVAILABLE' });
  });
});

describe('dealers:status / dealers:refresh', () => {
  it('status never fetches', async () => {
    expect(await call('dealers:status')).toMatchObject({ ok: true });
    expect(loc.calls.map((c) => c[0])).toEqual(['status']);
    expect(await call('dealers:status', { x: 1 })).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
  });
  it('refresh passes force only when boolean true; rejects extras and non-booleans', async () => {
    await call('dealers:refresh');
    await call('dealers:refresh', { force: true });
    expect(loc.calls.filter((c) => c[0] === 'ensureFresh').map((c) => c[1])).toEqual([{ force: false }, { force: true }]);
    expect(await call('dealers:refresh', { force: 'yes' })).toMatchObject({ code: 'INVALID_INPUT', field: 'force' });
    expect(await call('dealers:refresh', { force: true, evil: 1 })).toMatchObject({ code: 'INVALID_INPUT', field: 'evil' });
    expect(await call('dealers:refresh', [])).toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('dealers:search', () => {
  it('forwards to the locator, which validates (no network in this test)', async () => {
    const r = await call('dealers:search', { mode: 'site', siteCode: 'ABE2' });
    expect(r.ok).toBe(true);
    expect(loc.calls[0][0]).toBe('listForOrigin');
  });
  it('rejects bad input with INVALID_INPUT when the real locator validates', async () => {
    const { createLocator } = require('../src/dealers/locator');
    let calls = 0;
    const real = createLocator({ httpGet: async () => { calls++; return { status: 500, headers: {}, body: '' }; }, now: () => 1 });
    setup({ locator: real });
    expect(await call('dealers:search', { mode: 'site', siteCode: 'bad code' })).toMatchObject({ ok: false, code: 'INVALID_INPUT', field: 'siteCode' });
    expect(await call('dealers:search', null)).toMatchObject({ ok: false, code: 'INVALID_INPUT' });
    expect(calls).toBe(0);
  });
});

describe('dealers:sites and dealers:units', () => {
  it('return the model and reject input', async () => {
    expect(await call('dealers:sites')).toEqual({ ok: true, sites: [] });
    expect(await call('dealers:units')).toEqual({ ok: true, units: [{ id: 'T1' }] });
    expect(await call('dealers:sites', { a: 1 })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await call('dealers:units', [])).toMatchObject({ code: 'INVALID_INPUT' });
  });
});

describe('slice 7 handlers (flags, settings, picks)', () => {
  function withFakes() {
    const flagCalls = [];
    const flags = {
      setFlag: (x) => { flagCalls.push(x); return { ok: true, flag: x }; },
      getFlags: () => ({ byKey: { 'wichita kenworth': { name: 'Wichita Kenworth', stars: 4 }, gone: { name: 'Gone Dealer' } } }),
      getSettings: () => ({ capacity: 4 }),
      saveSettings: (x) => ({ ok: true, settings: x }),
    };
    const picks = [];
    const autoPick = {
      pickForUnit: async (x) => ({ ok: true, status: 'picked', x }),
      getResult: (id) => (id === 'fu1' ? { followupId: 'fu1' } : null),
      isStale: () => false,
      recompute: async (x) => { picks.push(x.item.id); return { ok: true }; },
      setOverride: async (x) => ({ ok: true, x }),
      clearOverride: (x) => ({ ok: true, x }),
    };
    const ap = { followUpBoard: () => ({ ok: true, items: [{ id: 'fu1' }] }) };
    setup({ flags, autoPick, ap });
    loc.peek = () => ({ dealers: [{ key: 'wichita kenworth' }] });
    return { flagCalls, picks };
  }
  it('set-flag resolves the dealer by name, validates, and refuses unknown or ambiguous names', async () => {
    const { flagCalls } = withFakes();
    expect(await call('dealers:set-flag', { name: 'Wichita', stars: 5 })).toMatchObject({ ok: true });
    expect(flagCalls[0]).toEqual({ key: undefined, name: 'Wichita', stars: 5 });
    expect(await call('dealers:set-flag', { name: 'Amb' })).toMatchObject({ code: 'AMBIGUOUS', ambiguous: ['A', 'B'] });
    expect(await call('dealers:set-flag', { name: '' })).toMatchObject({ field: 'name' });
    expect(await call('dealers:set-flag', { name: 'X', zzz: 1 })).toMatchObject({ field: 'zzz' });
    loc.dealerByName = () => ({ dealer: null, ambiguous: [] });
    expect(await call('dealers:set-flag', { name: 'Nope' })).toMatchObject({ code: 'DEALER_NOT_LISTED' });
  });
  it('get-flags lists orphans (flags for dealers no longer in the locator)', async () => {
    withFakes();
    const r = await call('dealers:get-flags');
    expect(r.orphans).toEqual([{ key: 'gone', name: 'Gone Dealer' }]);
    expect(Object.keys(r.flags)).toHaveLength(2);
  });
  it('settings, pick-for-unit, pick-result, set-pick, clear-pick validate input and delegate', async () => {
    withFakes();
    expect(await call('dealers:get-settings')).toEqual({ ok: true, settings: { capacity: 4 } });
    expect(await call('dealers:save-settings', { capacity: 5 })).toEqual({ ok: true, settings: { capacity: 5 } });
    expect(await call('dealers:pick-for-unit', { unitId: 'bad id' })).toMatchObject({ field: 'unitId' });
    expect(await call('dealers:pick-for-unit', { unitId: 'T1' })).toMatchObject({ ok: true, status: 'picked' });
    expect(await call('dealers:pick-result', { followupId: 'fu1' })).toEqual({ ok: true, record: { followupId: 'fu1' }, stale: false });
    expect(await call('dealers:pick-result', { followupId: 'zz' })).toMatchObject({ code: 'NOT_COMPUTED' });
    expect(await call('dealers:pick-result', { followupId: 'a b' })).toMatchObject({ field: 'followupId' });
    expect(await call('dealers:set-pick', { unitId: 'T1', dealerName: 'W' })).toMatchObject({ ok: true });
    expect(await call('dealers:set-pick', { unitId: 'T1' })).toMatchObject({ field: 'dealerName' });
    expect(await call('dealers:clear-pick', { unitId: 'T1' })).toMatchObject({ ok: true });
    expect(await call('dealers:clear-pick', {})).toMatchObject({ field: 'unitId' });
  });
  it('recompute-pick finds the board row, and NOT_FOUND otherwise', async () => {
    const { picks } = withFakes();
    expect(await call('dealers:recompute-pick', { followupId: 'fu1' })).toEqual({ ok: true });
    expect(picks).toEqual(['fu1']);
    expect(await call('dealers:recompute-pick', { followupId: 'nope' })).toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('dealers:legacy-vendors', () => {
  it('validates input and returns the adapter list', async () => {
    expect(await call('dealers:legacy-vendors', { siteCode: 'bad code' })).toMatchObject({ code: 'INVALID_INPUT', field: 'siteCode' });
    expect(await call('dealers:legacy-vendors', { siteCode: 'ABE2', unitType: 'boat' })).toMatchObject({ field: 'unitType' });
    expect(await call('dealers:legacy-vendors', { siteCode: 'ABE2', x: 1 })).toMatchObject({ field: 'x' });
    expect(await call('dealers:legacy-vendors', { siteCode: 'ABE2', unitType: 'trailer' })).toEqual({ ok: true, vendors: [{ name: 'V' }] });
    expect(loc.calls.find((c) => c[0] === 'legacyVendors')[1]).toEqual({ siteCode: 'ABE2', unitType: 'trailer' });
  });
});

describe('dealers:by-name and dealers:site-info', () => {
  it('validates input and returns unique and ambiguous results', async () => {
    expect(await call('dealers:by-name', { name: '' })).toMatchObject({ code: 'INVALID_INPUT', field: 'name' });
    expect(await call('dealers:by-name', { name: 'x'.repeat(201) })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await call('dealers:by-name', { name: 'a\nb' })).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await call('dealers:by-name', { name: 'A', siteCode: 'bad code' })).toMatchObject({ field: 'siteCode' });
    expect(await call('dealers:by-name', { name: 'A', extra: 1 })).toMatchObject({ field: 'extra' });
    expect(await call('dealers:by-name', { name: 'Bergey' })).toEqual({ ok: true, dealer: { name: 'Bergey' }, ambiguous: [] });
    expect(await call('dealers:by-name', { name: 'Amb' })).toEqual({ ok: true, dealer: null, ambiguous: ['A', 'B'] });
  });
  it('by-name applies the injected adapter', async () => {
    setup({ adapt: (dl) => ({ legacy: dl.name }) });
    expect((await call('dealers:by-name', { name: 'Q' })).dealer).toEqual({ legacy: 'Q' });
  });
  it('by-name reports NO_DATA when the locator has nothing', async () => {
    loc.ensureFresh = async () => ({ ok: false, error: 'NO_DATA' });
    expect(await call('dealers:by-name', { name: 'Q' })).toMatchObject({ ok: false, code: 'NO_DATA' });
  });
  it('site-info validates the site code and returns site plus on-site vendors', async () => {
    expect(await call('dealers:site-info', { siteCode: 'bad code' })).toMatchObject({ code: 'INVALID_INPUT', field: 'siteCode' });
    expect(await call('dealers:site-info', {})).toMatchObject({ code: 'INVALID_INPUT' });
    expect(await call('dealers:site-info', { siteCode: 'ABE2', z: 1 })).toMatchObject({ field: 'z' });
    expect(await call('dealers:site-info', { siteCode: 'ABE2' })).toEqual({ ok: true, site: { code: 'ABE2' }, onsite: [] });
  });
});
