import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { buildVendorBookText, lookupTowDealer, towMiles } from '../renderer/src/js/util/dealer-consumers.js';

const mk = (i, extra) => Object.assign({
  id: 'dl:' + i, name: 'Dealer ' + i, street: i + ' Main St', city: 'Allentown', state: 'PA', zip: '18101',
  mileageByDomicile: { ABE40: i * 1.5 }, reach: i === 1, mobile: false, cng: i === 2, openUnits: i,
}, extra || {});

describe('wr-modal dealers from the live list', () => {
  it('fills miles per site from the adapter record', () => {
    expect(towMiles(mk(2), 'abe40')).toBe(3);
    expect(towMiles(mk(2), 'PHL40')).toBeNull();
  });

  it('VENDOR BOOK lists the top 8 only, with miles, reach, cng and open count, and no gate code or key location', () => {
    const vendors = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => mk(i, { gateCode: '1234', keyLocation: 'lockbox' }));
    const txt = buildVendorBookText(vendors, 'ABE40', 8);
    expect(txt).toMatch(/^\nVENDOR BOOK/);
    const lines = txt.split('\n').filter((l) => /^Dealer \d+/.test(l));
    expect(lines.length).toBe(8);
    expect(lines[0]).toContain('1.5 mi');
    expect(lines[0]).toContain('Reach');
    expect(lines[1]).toContain('CNG');
    expect(lines[1]).toContain('open 2');
    expect(txt).not.toMatch(/1234|lockbox|Gate code|Key location/i);
    expect(txt).not.toContain('Dealer 9');
  });

  it('VENDOR BOOK is empty with no dealers', () => {
    expect(buildVendorBookText([], 'ABE40')).toBe('');
  });

  it('name lookup returns a unique dealer', async () => {
    const c = { byName: async () => ({ ok: true, dealer: mk(1), ambiguous: [] }) };
    const r = await lookupTowDealer(c, 'dealer 1', 'ABE40');
    expect(r.dealer.id).toBe('dl:1');
  });

  it('name lookup returns the names to choose from when ambiguous', async () => {
    const c = { byName: async () => ({ ok: true, dealer: null, ambiguous: ['Dealer 1', 'Dealer 2'] }) };
    const r = await lookupTowDealer(c, 'dealer', 'ABE40');
    expect(r.dealer).toBeNull();
    expect(r.ambiguous).toEqual(['Dealer 1', 'Dealer 2']);
  });

  it('wr-modal no longer reads vendor cards', () => {
    const src = fs.readFileSync(path.join(__dirname, '../renderer/src/js/views/wr-modal.js'), 'utf8');
    expect(src).not.toMatch(/c\.type === 'vendor'/);
    expect(src).not.toMatch(/v\.type === 'vendor'/);
    expect(src).toMatch(/dealerClient\.legacyVendors/);
    expect(src).toMatch(/lookupTowDealer/);
  });
});
