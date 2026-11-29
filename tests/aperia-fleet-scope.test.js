// tests/aperia-fleet-scope.test.js — src/aperia/fleet-scope.js: the fleet-row unit Set (normUnit of
// equipmentId) from ctx.lastData.rows, else the stored fleetData rows; inScope; never throws.
import { describe, it, expect, vi } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../src/aperia/fleet-scope');
import { LIVE_COMBOS, LIVE_ROWS } from './fixtures/aperia/live-fleet.js';

describe('aperia fleet-scope', () => {
  it('fromRows -> normUnit of equipmentId, blanks and junk skipped', () => {
    const set = S.fromRows([{ equipmentId: ' np 6923 ' }, { equipmentId: '#122269' }, { equipmentId: '' }, null, 5, {}]);
    expect([...set].sort()).toEqual(['122269', 'NP6923']);
    expect(S.fromRows(null).size).toBe(0);
  });

  it('fleetUnitSet uses ctx.lastData.rows when non-empty and does not read the store', () => {
    const store = { load: vi.fn(() => ({ rows: [{ equipmentId: 'STORED' }] })) };
    const set = S.fleetUnitSet({ lastData: { rows: [{ equipmentId: 'live1' }] } }, { store });
    expect([...set]).toEqual(['LIVE1']);
    expect(store.load).not.toHaveBeenCalled();
  });

  it('fleetUnitSet falls back to the stored fleetData rows', () => {
    const store = { load: vi.fn(() => ({ rows: [{ equipmentId: 'STORED' }] })) };
    expect([...S.fleetUnitSet({ lastData: { rows: [] } }, { store })]).toEqual(['STORED']);
    expect(store.load).toHaveBeenCalledWith('fleetData', {});
    expect([...S.fleetUnitSet(null, { store })]).toEqual(['STORED']);
  });

  it('never throws: a throwing store or odd input -> empty Set', () => {
    const store = { load: () => { throw new Error('boom'); } };
    expect(S.fleetUnitSet(null, { store }).size).toBe(0);
    expect(S.fleetUnitSet(null, { store: { load: () => null } }).size).toBe(0);
  });

  it('scopeFromRows on the live combos: every domicile searched; every non-AZNG operator gets a group, AZNG none', () => {
    const s = S.scopeFromRows(LIVE_ROWS);
    expect([...s.domiciles.keys()]).toEqual(['ABE40', 'AVP40', 'BUF', 'EOFE01', 'EWR40', 'EWR45', 'HBD1', 'MIMY01', 'PHL40', 'ROC5', 'SHIL01', 'UNNE01']);
    expect(s.groups.map((g) => g.name)).toEqual(['ABE-AGNLI', 'ABE-EOFE', 'ABE-SAPB', 'ABE-TUZR', 'AVP-AGNLI', 'AVP-YTSC', 'EOF-EOFE', 'EWR-SAPB', 'EWR-TUZR',
      'HBD-AKJJI', 'MIM-MIMY', 'MIM-YTSC', 'PHL-TUZR', 'ROC-AUVTE', 'SHI-SHIL', 'SHI-UNNE', 'UNN-UNNE']);
    // One group per non-AZNG (domicile, operator) pair; AZNG never.
    const pairs = LIVE_COMBOS.filter(([, op]) => op !== 'AZNG');
    expect(s.groups).toHaveLength(pairs.length);
    expect(s.groups.some((g) => g.operator === 'AZNG')).toBe(false);
    expect(s.groups.find((g) => g.name === 'EWR-TUZR')).toEqual({ name: 'EWR-TUZR', domicile: 'EWR40', operator: 'TUZR' });
    expect(s.domiciles.get('BUF')).toEqual({ units: 3, operators: [], groups: [], domicileOnlyUnits: 3 });
    expect(s.domiciles.get('ABE40')).toEqual({ units: 80, operators: ['AGNLI', 'EOFE', 'SAPB', 'TUZR'], groups: ['ABE-AGNLI', 'ABE-EOFE', 'ABE-SAPB', 'ABE-TUZR'], domicileOnlyUnits: 3 });
    // Self-prefix operators are searched too (user rule): EOFE01|EOFE, SHIL01|SHIL, MIMY01|MIMY, UNNE01|UNNE.
    expect(s.domiciles.get('EOFE01')).toMatchObject({ operators: ['EOFE'], domicileOnlyUnits: 1, units: 13 });
    expect(s.units.size).toBe(LIVE_ROWS.length);
    expect(s.noDomicile).toBe(0);
  });

  it('scopeFromRows: normalization, blank / AZNG domicile-only, blank domicile, prefix rules, order-independent sig', () => {
    const rows = [
      { equipmentId: 'a1', domicileSite: ' abe40 ', operator: ' tuzr ' },
      { equipmentId: 'a2', domicileSite: 'ABE40', operator: '' },
      { equipmentId: 'a3', domicileSite: 'ABE40', operator: 'azng' },
      { equipmentId: 'h1', domicileSite: 'HBD1', operator: 'AKJJI' },
      { equipmentId: 'b1', domicileSite: 'BUF', operator: 'XYZ' },
      { equipmentId: 'n1', domicileSite: '', operator: 'TUZR' },
      null, 7,
    ];
    const s = S.scopeFromRows(rows);
    expect([...s.domiciles.keys()]).toEqual(['ABE40', 'BUF', 'HBD1']);
    expect(s.domiciles.get('ABE40')).toEqual({ units: 3, operators: ['TUZR'], groups: ['ABE-TUZR'], domicileOnlyUnits: 2 });
    expect(s.groups.map((g) => g.name)).toEqual(['ABE-TUZR', 'BUF-XYZ', 'HBD-AKJJI']);
    expect(s.noDomicile).toBe(1);
    expect([...s.units].sort()).toEqual(['A1', 'A2', 'A3', 'B1', 'H1', 'N1']);
    expect(s.unitDomicile.get('A1')).toBe('ABE40');
    expect(s.unitDomicile.has('N1')).toBe(false);
    expect(S.scopeFromRows(rows.slice().reverse()).sig).toBe(s.sig);
    expect(S.scopeFromRows(rows.concat([{ equipmentId: 'a9', domicileSite: 'ABE40', operator: 'SAPB' }])).sig).not.toBe(s.sig);
    expect(S.scopeFromRows(null).domiciles.size).toBe(0);
    expect(S.normCode(' ab-c_d e ')).toBe('ABCDE');
  });

  it('inScope compares normUnit(fleetVehicleId)', () => {
    const set = S.fromRows([{ equipmentId: 'NP6923' }]);
    expect(S.inScope(set, 'np6923')).toBe(true);
    expect(S.inScope(set, ' #NP 6923')).toBe(true);
    expect(S.inScope(set, 'NP6924')).toBe(false);
    expect(S.inScope(set, '')).toBe(false);
    expect(S.inScope(set, null)).toBe(false);
    expect(S.inScope(new Set(), 'NP6923')).toBe(false);
    expect(S.inScope(null, 'NP6923')).toBe(false);
  });
});
