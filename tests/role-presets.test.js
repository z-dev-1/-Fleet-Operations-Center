import { describe, it, expect, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const tmpDir = path.join(os.tmpdir(), 'cb-presets-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const rp = require('../src/orcha/fas/role-presets');
const sp = require('../src/orcha/fas/sender-profiles');

afterAll(() => { try { fs.rmSync(tmpDir, { recursive: true }); } catch (_) {} });

describe('role presets', () => {
  it('data categories and request types equal sender-profiles.presetFor for every role', () => {
    for (const role of rp.ROLES) {
      const { patch } = rp.applyRolePreset({ id: 'c' }, role, { scope: { operators: ['*'], domiciles: ['*'] } });
      expect(patch.allowedDataCategories).toEqual(sp.presetFor(role).allowedDataCategories);
      expect(patch.permittedRequestTypes).toEqual(sp.presetFor(role).permittedRequestTypes);
    }
  });

  it('a preset never grants lifecycle or create WR', () => {
    for (const role of rp.ROLES) {
      const { patch } = rp.applyRolePreset({ id: 'c' }, role, { scope: { operators: ['*'], domiciles: ['*'] } });
      expect(patch.lifecyclePermission).toBe('not_allowed');
      expect(patch.createWrPermission).toBe('not_allowed');
    }
    // An existing value stays where the role allows it.
    const keep = rp.applyRolePreset({ id: 'c', lifecyclePermission: 'may_request', createWrPermission: 'trusted_autonomous' }, 'internal');
    expect(keep.patch).toMatchObject({ lifecyclePermission: 'may_request', createWrPermission: 'trusted_autonomous' });
  });

  it('Vendor forces not_allowed and no covering; Carrier lowers Trusted to May request', () => {
    const v = rp.applyRolePreset({ id: 'c', lifecyclePermission: 'trusted_autonomous', createWrPermission: 'may_request', coverMe: true, operators: ['T'], domiciles: ['A'] }, 'vendor');
    expect(v.patch).toMatchObject({ lifecyclePermission: 'not_allowed', createWrPermission: 'not_allowed', coverMe: false });
    const c = rp.applyRolePreset({ id: 'c', lifecyclePermission: 'trusted_autonomous', createWrPermission: 'trusted_autonomous', operators: ['T'], domiciles: ['A'] }, 'carrier');
    expect(c.patch).toMatchObject({ lifecyclePermission: 'may_request', createWrPermission: 'may_request' });
  });

  it('default scope: MCS Buddy and Internal get All/All; Carrier and Vendor need one picked', () => {
    expect(rp.applyRolePreset({ id: 'c' }, 'mcs').patch).toMatchObject({ operators: ['*'], domiciles: ['*'], scopeVersion: 2 });
    expect(rp.applyRolePreset({ id: 'c' }, 'internal').blocked).toEqual([]);
    for (const role of ['carrier', 'vendor']) {
      const r = rp.applyRolePreset({ id: 'c' }, role);
      expect(r.blocked).toEqual([rp.SCOPE_REQUIRED]);
    }
    const picked = rp.applyRolePreset({ id: 'c' }, 'carrier', { scope: { operators: ['tuzr'], domiciles: ['abe40'] } });
    expect(picked.blocked).toEqual([]);
    expect(picked.patch).toMatchObject({ operators: ['TUZR'], domiciles: ['ABE40'] });
    // One dimension is not enough.
    expect(rp.applyRolePreset({ id: 'c' }, 'carrier', { scope: { operators: ['TUZR'], domiciles: [] } }).blocked.length).toBe(1);
    // A complete existing scope is kept.
    expect(rp.applyRolePreset({ id: 'c', operators: ['TUZR'], domiciles: ['ABE40'] }, 'vendor').blocked).toEqual([]);
  });

  it('an unknown role is blocked', () => {
    expect(rp.applyRolePreset({ id: 'c' }, 'boss').blocked).toEqual(['INVALID_ROLE']);
    expect(rp.previewRoleChange({ id: 'c' }, 'boss').changes).toEqual([]);
  });

  it('previewRoleChange lists changes with widening flags and a stable hash', () => {
    const c = { id: 'c', identityType: 'carrier', operators: ['TUZR'], domiciles: ['ABE40'], lifecyclePermission: 'trusted_autonomous', updatedAt: 't1' };
    const p = rp.previewRoleChange(c, 'internal');
    const by = Object.fromEntries(p.changes.map((x) => [x.field, x]));
    expect(by.identityType).toMatchObject({ from: 'carrier', to: 'internal', widening: true });
    expect(by.scopeVersion).toMatchObject({ from: 1, to: 2, widening: false });
    expect(by.operators).toBeUndefined();   // the complete scope is kept
    expect(rp.previewRoleChange(c, 'internal').hash).toBe(p.hash);
    expect(rp.previewRoleChange(Object.assign({}, c, { updatedAt: 't2' }), 'internal').hash).not.toBe(p.hash);
    const down = rp.previewRoleChange(c, 'carrier');
    expect(down.changes.find((x) => x.field === 'lifecyclePermission')).toMatchObject({ from: 'trusted_autonomous', to: 'may_request', widening: false });
    const wide = rp.previewRoleChange({ id: 'w', identityType: 'carrier', operators: ['T'], domiciles: ['A'] }, 'carrier', { scope: { operators: ['*'], domiciles: ['A'] } });
    expect(wide.changes.find((x) => x.field === 'operators').widening).toBe(true);
  });

  it('describePermission and role text', () => {
    expect(rp.describePermission('not_allowed')).toBe("Can't request this.");
    expect(rp.describePermission('may_request')).toBe('Can ask for it; you approve each one.');
    expect(rp.describePermission('trusted_autonomous')).toBe('Can do it without asking you (you set this).');
    for (const r of rp.ROLES) { expect(rp.ROLE_INFO[r].can.length).toBeGreaterThan(10); expect(rp.ROLE_INFO[r].cannot.length).toBeGreaterThan(10); }
  });
});
