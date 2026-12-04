import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const scope = require('../src/orcha/fas/scope');

const unit = (operator, domicileSite) => ({ operator, domicileSite });

describe('scope v2 evaluator (pure)', () => {
  it('needs BOTH dimensions: op match/miss x domicile match/miss', () => {
    const p = { operators: ['TUZR'], domiciles: ['ABE40'] };
    expect(scope.unitInScope(p, unit('TUZR', 'ABE40'))).toBe(true);
    expect(scope.unitInScope(p, unit('TUZR', 'AVP40'))).toBe(false);
    expect(scope.unitInScope(p, unit('ZZZZ', 'ABE40'))).toBe(false);
    expect(scope.unitInScope(p, unit('ZZZZ', 'AVP40'))).toBe(false);
  });

  it("'*' per dimension and list mixes", () => {
    expect(scope.unitInScope({ operators: ['*'], domiciles: ['ABE40'] }, unit('ANY1', 'ABE40'))).toBe(true);
    expect(scope.unitInScope({ operators: ['*'], domiciles: ['ABE40'] }, unit('ANY1', 'AVP40'))).toBe(false);
    expect(scope.unitInScope({ operators: ['TUZR'], domiciles: ['*'] }, unit('TUZR', 'XYZ99'))).toBe(true);
    expect(scope.unitInScope({ operators: ['TUZR'], domiciles: ['*'] }, unit('OTHR', 'XYZ99'))).toBe(false);
    expect(scope.unitInScope({ operators: ['*'], domiciles: ['*'] }, unit('ANY1', 'ANY99'))).toBe(true);
  });

  it('codes are case-insensitive; a unit with no operator or domicile only matches All in that dimension', () => {
    expect(scope.unitInScope({ operators: ['tuzr'], domiciles: ['abe40'] }, unit(' TuZr ', 'abe40'))).toBe(true);
    expect(scope.unitInScope({ operators: ['TUZR'], domiciles: ['*'] }, unit('', 'ABE40'))).toBe(false);
    expect(scope.unitInScope({ operators: ['*'], domiciles: ['*'] }, unit('', ''))).toBe(true);
  });

  it('an empty dimension means nothing, for every identity', () => {
    expect(scope.unitInScope({ operators: [], domiciles: ['*'] }, unit('TUZR', 'ABE40'))).toBe(false);
    expect(scope.unitInScope({ operators: ['*'], domiciles: [] }, unit('TUZR', 'ABE40'))).toBe(false);
    expect(scope.unitInScope({ operators: [], domiciles: [] }, unit('TUZR', 'ABE40'))).toBe(false);
    expect(scope.unitInScope(null, unit('TUZR', 'ABE40'))).toBe(false);
    expect(scope.unitInScope({ operators: ['*'], domiciles: ['*'] }, null)).toBe(false);
  });

  it('scopesOverlap needs both dimensions to intersect', () => {
    const a = { operators: ['TUZR'], domiciles: ['ABE40'] };
    expect(scope.scopesOverlap(a, { operators: ['TUZR', 'X'], domiciles: ['ABE40'] })).toBe(true);
    expect(scope.scopesOverlap(a, { operators: ['TUZR'], domiciles: ['AVP40'] })).toBe(false);
    expect(scope.scopesOverlap(a, { operators: ['OTHR'], domiciles: ['ABE40'] })).toBe(false);
    expect(scope.scopesOverlap(a, { operators: ['*'], domiciles: ['*'] })).toBe(true);
    expect(scope.scopesOverlap({ operators: ['*'], domiciles: ['*'] }, { operators: ['*'], domiciles: ['*'] })).toBe(true);
    expect(scope.scopesOverlap(a, { operators: [], domiciles: ['*'] })).toBe(false);
  });

  it('normalizeList, isComplete, isAllAll', () => {
    expect(scope.normalizeList(['tuzr', ' abe ', 'tuzr'])).toEqual(['TUZR', 'ABE']);
    expect(scope.normalizeList(['a', '*'])).toEqual(['*']);
    expect(scope.normalizeList('a, b')).toEqual(['A', 'B']);
    expect(scope.normalizeList(5)).toEqual([]);
    expect(scope.isComplete({ operators: ['A'], domiciles: ['*'] })).toBe(true);
    expect(scope.isComplete({ operators: [], domiciles: ['*'] })).toBe(false);
    expect(scope.isAllAll({ operators: ['*'], domiciles: ['*'] })).toBe(true);
    expect(scope.isAllAll({ operators: ['*'], domiciles: ['A'] })).toBe(false);
  });

  it('describeScope reads as a plain sentence', () => {
    expect(scope.describeScope({ operators: ['TUZR'], domiciles: ['ABE40', 'AVP40'] })).toBe('Can ask about TUZR units at ABE40 and AVP40.');
    expect(scope.describeScope({ operators: ['*'], domiciles: ['ABE40'] })).toBe('Can ask about any carrier units at ABE40.');
    expect(scope.describeScope({ operators: ['TUZR'], domiciles: ['*'] })).toBe('Can ask about TUZR units at any domicile.');
    expect(scope.describeScope({ operators: ['A', 'B', 'C'], domiciles: ['*'] })).toBe('Can ask about A, B and C units at any domicile.');
    expect(scope.describeScope({ operators: [], domiciles: ['*'] })).toMatch(/choose a carrier and a domicile/);
  });
});
