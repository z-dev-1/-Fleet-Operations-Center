import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'ai-ctx-dealers-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
const { setDataDir } = require('../src/config/paths');
setDataDir(tmpDir);

const store = require('../src/store');
const locMod = require('../src/dealers/locator');
const { buildFleetContext } = require('../src/orcha/ai-context');

const realGet = locMod.getLocator;
const ROWS = [{ equipmentId: '320160', operator: 'TUZR', domicileSite: 'ABE40', lifecycleState: 'Active' }];

const BERGEY = { key: 'bergeys truck centers souderton', name: "Bergey's Truck Centers - Souderton" };
function fakeLocator(opts) {
  const o = opts || {};
  const calls = { refresh: 0 };
  const loc = {
    calls,
    peek: () => (o.loaded === false ? null : {
      dealerByName: (n) => (/bergey/i.test(n) ? { dealer: BERGEY, ambiguous: [] } : { dealer: null, ambiguous: [] }),
    }),
    toLegacy: (d) => ({
      id: 'dl:x', type: 'vendor', source: 'dealer-locator', name: d.name, street: '462 Harleysville Pike', city: 'Souderton',
      state: 'PA', zip: '18964', phone: '215-555-0100', email: 'svc@bergeys.example', makes: ['VOLVO'], domiciles: ['ABE40'],
    }),
    legacyVendors: ({ siteCode }) => (siteCode === 'ABE40'
      ? [1, 2, 3, 4, 5, 6, 7].map((i) => ({ id: 'dl:' + i, type: 'vendor', source: 'dealer-locator', name: 'Dealer ' + i, street: i + ' Rd', city: 'Allentown', state: 'PA', zip: '18101', phone: '', makes: [], domiciles: ['ABE40'] }))
      : []),
    ensureFresh: async () => { calls.refresh++; return { ok: true }; },
  };
  locMod.getLocator = () => loc;
  return loc;
}

function seedContacts() {
  store.save('contacts', [
    { id: 'd1', type: 'domicile', name: 'ABE40', street: '1 Yard Rd', city: 'Allentown', state: 'PA', zip: '18109', gateCode: '4321', keyLocation: 'lockbox', phone: '610-000-0000' },
    { id: 'p1', type: 'slack', slackId: 'U1', name: 'Pat Carrier', email: 'pat@carrier.example', phone: '555-PERSONAL', slackPhone: '555-SLACK', gateCode: '9999', keyLocation: 'nope' },
  ]);
}

beforeEach(() => { seedContacts(); store.save('fleetData', { syncedAt: new Date().toISOString(), rows: ROWS }); });
afterEach(() => { locMod.getLocator = realGet; });
afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('ai-context reads dealers from the live locator', () => {
  it('matches a dealer through peek() and prints its business phone and address', () => {
    fakeLocator();
    const out = buildFleetContext("what is the address and phone for Bergey's?", { allowRoster: false });
    expect(out).toContain("Bergey's Truck Centers - Souderton");
    expect(out).toContain('462 Harleysville Pike');
    expect(out).toContain('215-555-0100');
    expect(out).toContain('[Dealer]');
  });

  it('with no snapshot loaded returns no dealer and fires exactly one background refresh', async () => {
    const loc = fakeLocator({ loaded: false });
    const out = buildFleetContext("address for Bergey's?", {});
    expect(out).not.toContain('Harleysville');
    buildFleetContext("address for Bergey's again?", {}); // still refreshing: no second call
    await new Promise((r) => setTimeout(r, 10));
    expect(loc.calls.refresh).toBe(1);
  });

  it('gate code and key location appear only for internal audiences and only from domicile contacts', () => {
    fakeLocator();
    const internal = buildFleetContext('address for ABE40 and Pat Carrier', { allowRoster: true });
    expect(internal).toContain('Gate code: 4321');
    expect(internal).toContain('Key location: lockbox');
    expect(internal).not.toContain('9999');
    expect(internal).not.toContain('nope');
    const external = buildFleetContext('address for ABE40 and Pat Carrier', { allowRoster: false });
    expect(external).not.toContain('4321');
    expect(external).not.toContain('lockbox');
  });

  it('never prints a people contact phone', () => {
    fakeLocator();
    const out = buildFleetContext('contact info for Pat Carrier', { allowRoster: true });
    expect(out).toContain('Pat Carrier');
    expect(out).not.toContain('555-PERSONAL');
    expect(out).not.toContain('555-SLACK');
  });

  it('a reference question naming a site code lists at most 5 dealers for that site', () => {
    fakeLocator();
    store.save('contacts', []);
    const out = buildFleetContext('what is the phone number for the shops near ABE40?', {});
    const n = (out.match(/\[Dealer\]/g) || []).length;
    expect(n).toBe(5);
    expect(out).toContain('Dealer 1');
    expect(out).not.toContain('Dealer 6');
  });
});