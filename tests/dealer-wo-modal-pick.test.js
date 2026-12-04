import fs from 'fs';
import path from 'path';
import { describe, it, expect, vi } from 'vitest';

vi.mock('../renderer/src/js/bridge.js', () => ({ files: {}, aap: {}, relay: {} }));
vi.mock('../renderer/src/js/bus.js', () => ({ default: { on() {}, emit() {} } }));
vi.mock('../renderer/src/js/components/toast.js', () => ({ default: { show() {} } }));

const { resolveDealerForUnit, assignmentVendorId } = await import('../renderer/src/js/util/dealer-consumers.js');

const UNIT = { equipmentId: '320160', domicileSite: 'abe40', manufacturer: 'VOLVO' };
const LEGACY = { id: 'dl:bergeys-souderton', name: 'Bergeys', street: '462 Harleysville Pike', city: 'Souderton', state: 'PA', zip: '18964', mobile: true };

function client(over) {
  const calls = [];
  const c = {
    calls,
    pickResult: async (id) => { calls.push(['pickResult', id]); return { ok: false, code: 'NOT_COMPUTED' }; },
    pickForUnit: async (id) => { calls.push(['pickForUnit', id]); return { ok: true, status: 'picked', dealer: { name: 'Live Dealer' }, reason: 'closest' }; },
    byName: async (name, site) => { calls.push(['byName', name, site]); return { ok: true, dealer: Object.assign({}, LEGACY, { name }), ambiguous: [] }; },
  };
  return Object.assign(c, over || {});
}

describe('dealer WO modal dealer resolution', () => {
  it('uses the live pick when no follow-up has a stored pick', async () => {
    const c = client();
    const r = await resolveDealerForUnit(c, UNIT, []);
    expect(r.source).toBe('live');
    expect(r.vendor.name).toBe('Live Dealer');
    expect(c.calls.find((x) => x[0] === 'byName')[2]).toBe('ABE40');
  });

  it('shows the stored pick of a pending mcsBuddyEscalation so it matches the ticket', async () => {
    const c = client({
      pickResult: async () => ({ ok: true, record: { dealerSnapshot: { name: 'Stored Dealer' }, result: { status: 'picked', reason: 'stored reason' } } }),
    });
    const fu = [{ id: 'fu1', action: 'mcsBuddyEscalation', status: 'pending', unit_id: '320160' }];
    const r = await resolveDealerForUnit(c, UNIT, fu);
    expect(r.source).toBe('stored');
    expect(r.vendor.name).toBe('Stored Dealer');
    expect(c.calls.some((x) => x[0] === 'pickForUnit')).toBe(false);
  });

  it('ignores a sent or other-unit follow-up and falls back to the live pick', async () => {
    const c = client({ pickResult: async () => { throw new Error('should not be called'); } });
    const fu = [
      { id: 'a', action: 'mcsBuddyEscalation', status: 'sent', unit_id: '320160' },
      { id: 'b', action: 'mcsBuddyEscalation', status: 'pending', unit_id: '999' },
    ];
    const r = await resolveDealerForUnit(c, UNIT, fu);
    expect(r.source).toBe('live');
  });

  it('needs_review with no dealer leaves the vendor null and returns the reason', async () => {
    const c = client({ pickForUnit: async () => ({ ok: true, status: 'needs_review', dealer: null, reason: 'No CNG dealer near this site' }) });
    const r = await resolveDealerForUnit(c, UNIT, []);
    expect(r.vendor).toBeNull();
    expect(r.reason).toBe('No CNG dealer near this site');
  });

  it('never throws: an IPC failure yields no vendor', async () => {
    const c = client({ pickForUnit: async () => { throw new Error('boom'); } });
    const r = await resolveDealerForUnit(c, UNIT, []);
    expect(r.vendor).toBeNull();
  });

  it('the adapter record keeps the shape the modal reads (id, name, address parts, mobile)', async () => {
    const r = await resolveDealerForUnit(client(), UNIT, []);
    expect(['id', 'street', 'city', 'state', 'zip', 'mobile'].every((k) => k in r.vendor)).toBe(true);
    expect(assignmentVendorId(r.vendor)).toBe('dl:bergeys-souderton');
  });
});

describe('dealer-wo-modal source', () => {
  const src = fs.readFileSync(path.join(__dirname, '../renderer/src/js/views/dealer-wo-modal.js'), 'utf8');
  it('no longer filters vendor cards or caps units per vendor', () => {
    expect(src).not.toMatch(/MAX_UNITS_PER_VENDOR/);
    expect(src).not.toMatch(/type === 'vendor'/);
    expect(src).toMatch(/resolveDealerForUnit/);
  });
  it('still records the assignment with the adapter id', () => {
    expect(src).toMatch(/vendorId:\s+_lastResolvedVendor\.id/);
    expect(src).toMatch(/window\.vendorAssignments\.upsert/);
  });
});

describe('dealer-wo-modal module', () => {
  it('loads (syntax check) with its bridge mocked', async () => {
    const mod = await import('../renderer/src/js/views/dealer-wo-modal.js');
    expect(typeof mod.open).toBe('function');
  });
});
