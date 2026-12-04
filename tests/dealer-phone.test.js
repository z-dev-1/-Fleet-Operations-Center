import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { phonesOf } = require('../src/dealers/phone');

describe('phonesOf', () => {
  it('parses one number', () => {
    expect(phonesOf('(708) 579-9222')).toEqual([{ display: '(708) 579-9222', e164: '+17085799222' }]);
  });
  it('returns two numbers for the live multi-number string', () => {
    const r = phonesOf('(609)802-6535; (610) 282-4500');
    expect(r.map((p) => p.e164)).toEqual(['+16098026535', '+16102824500']);
  });
  it('finds the number inside text', () => {
    expect(phonesOf('TA 378 shop - (570)-507-8900').map((p) => p.e164)).toEqual(['+15705078900']);
  });
  it('treats an extension as one match', () => {
    expect(phonesOf('570-507-8900 x12')).toHaveLength(1);
  });
  it('returns [] for empty, non-string and no-number text', () => {
    expect(phonesOf('')).toEqual([]);
    expect(phonesOf(null)).toEqual([]);
    expect(phonesOf('call the shop')).toEqual([]);
  });
  it('deduplicates and caps at two', () => {
    expect(phonesOf('555-123-4567 / 555.123.4567')).toHaveLength(1);
    expect(phonesOf('555-123-4567, 555-123-4568, 555-123-4569')).toHaveLength(2);
  });
});
