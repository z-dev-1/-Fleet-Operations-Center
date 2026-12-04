import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-scopev2-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const sp = require('../src/orcha/fas/sender-profiles');
const profile = sp.profileFromContact;
const unit = (operator, domicileSite) => ({ operator, domicileSite });

afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('sender-profiles scope v2', () => {
  it('copies scopeVersion, coverMe and autoReply onto the profile', () => {
    const p = profile({ id: 'a', identityType: 'carrier', scopeVersion: 2, operators: ['TUZR'], domiciles: ['ABE40'], coverMe: true, autoReply: 'off' });
    expect(p).toMatchObject({ scopeVersion: 2, coverMe: true, autoReply: 'off' });
    const legacy = profile({ id: 'b', identityType: 'carrier', operators: ['TUZR'] });
    expect(legacy).toMatchObject({ scopeVersion: 1, coverMe: false, autoReply: 'on' });
    expect(profile({ id: 'c', identityType: 'carrier', autoReply: 'bogus' }).autoReply).toBe('on');
  });

  it('v2 needs BOTH dimensions (AND); legacy keeps the OR rule', () => {
    const v2 = profile({ id: 'a', identityType: 'carrier', scopeVersion: 2, operators: ['TUZR'], domiciles: ['ABE40'] });
    expect(sp.scopeUnitForSender(v2, unit('TUZR', 'ABE40'))).toBe(true);
    expect(sp.scopeUnitForSender(v2, unit('TUZR', 'AVP40'))).toBe(false);
    expect(sp.scopeUnitForSender(v2, unit('OTHR', 'ABE40'))).toBe(false);
    const v1 = profile({ id: 'b', identityType: 'carrier', operators: ['TUZR'], domiciles: ['ABE40'] });
    expect(sp.scopeUnitForSender(v1, unit('TUZR', 'AVP40'))).toBe(true);   // OR: either dimension matches
    expect(sp.scopeUnitForSender(v1, unit('OTHR', 'ABE40'))).toBe(true);
    expect(sp.scopeUnitForSender(v1, unit('OTHR', 'AVP40'))).toBe(false);
  });

  it('a v2 contact with an empty scope gets nothing, whatever the identity; the type default applies only to legacy', () => {
    for (const identityType of ['internal', 'unknown', 'mcs', 'carrier', 'vendor']) {
      const v2 = profile({ id: 'x', identityType, scopeVersion: 2, operators: [], domiciles: [] });
      expect(v2.operators).toEqual([]);
      expect(sp.scopeUnitForSender(v2, unit('TUZR', 'ABE40'))).toBe(false);
    }
    expect(sp.scopeUnitForSender(profile({ id: 'y', identityType: 'internal', scopeVersion: 2, operators: ['*'], domiciles: [] }), unit('TUZR', 'ABE40'))).toBe(false);
    const legacy = profile({ id: 'z', identityType: 'internal' });
    expect(legacy.operators).toEqual(['*']);
    expect(sp.scopeUnitForSender(legacy, unit('TUZR', 'ABE40'))).toBe(true);
  });

  it('a disabled v2 contact gets nothing even with All/All', () => {
    const p = profile({ id: 'd', identityType: 'internal', scopeVersion: 2, operators: ['*'], domiciles: ['*'], enabled: false });
    expect(sp.scopeUnitForSender(p, unit('TUZR', 'ABE40'))).toBe(false);
  });

  // Expected values copied from the behavior before scope v2 existed (AC-21).
  const LEGACY = [
    [{ identityType: 'internal' }, unit('TUZR', 'ABE40'), true],
    [{ identityType: 'unknown' }, unit('TUZR', 'ABE40'), true],
    [{ identityType: 'mcs' }, unit('', ''), true],
    [{ identityType: 'carrier' }, unit('TUZR', 'ABE40'), false],
    [{ identityType: 'vendor' }, unit('TUZR', 'ABE40'), false],
    [{ identityType: 'carrier', operators: ['TUZR'] }, unit('TUZR', 'XXX99'), true],
    [{ identityType: 'carrier', operators: ['TUZR'] }, unit('OTHR', 'XXX99'), false],
    [{ identityType: 'carrier', domiciles: ['ABE40'] }, unit('OTHR', 'ABE40'), true],
    [{ identityType: 'carrier', domiciles: ['ABE40'] }, unit('OTHR', 'AVP40'), false],
    [{ identityType: 'carrier', operators: ['*'] }, unit('ANY', 'ANY'), true],
    [{ identityType: 'carrier', domiciles: ['*'] }, unit('ANY', 'ANY'), true],
    [{ identityType: 'internal', operators: ['TUZR'] }, unit('OTHR', 'ABE40'), false],
    [{ identityType: 'vendor', domiciles: ['ABE40'], operators: ['TUZR'] }, unit('OTHR', 'ABE40'), true],
  ];
  it.each(LEGACY.map((r, i) => [i, ...r]))('legacy contact #%i evaluates exactly as before', (_i, contact, row, expected) => {
    const c = Object.assign({ id: 'l' }, contact);
    expect(sp.scopeUnitForSender(profile(c), row)).toBe(expected);
  });
});
