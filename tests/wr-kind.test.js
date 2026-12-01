// tests/wr-kind.test.js — src/autopilot/wr-kind.js (autopilot defects FIX-PLAN item 1).
// integrationOf reports vendor sync only (ALIGNMENT D3): Direct / Reach integrated, None / VendorUi
// not integrated, missing unknown. It never decides the follow-up route.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const WK = require('../src/autopilot/wr-kind');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('integrationOf', () => {
  it('Direct and Reach -> integrated (mapper spelling and raw detail spelling)', () => {
    for (const v of ['Direct', 'Reach', 'DIRECT', 'REACH', ' direct ']) expect(WK.integrationOf({ vendorIntegrationType: v }), v).toBe('integrated');
  });
  it('None and VendorUi -> not_integrated', () => {
    for (const v of ['None', 'NONE', 'VendorUi', 'VENDOR_UI', 'VENDORUI']) expect(WK.integrationOf({ vendorIntegrationType: v }), v).toBe('not_integrated');
  });
  it("'' / missing / not a string / unknown value / no row -> unknown", () => {
    expect(WK.integrationOf({ vendorIntegrationType: '' })).toBe('unknown');
    expect(WK.integrationOf({})).toBe('unknown');
    expect(WK.integrationOf({ vendorIntegrationType: 3 })).toBe('unknown');
    expect(WK.integrationOf({ vendorIntegrationType: 'Bogus' })).toBe('unknown');
    expect(WK.integrationOf(null)).toBe('unknown');
  });
  it('is a leaf: no require at all', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/autopilot/wr-kind.js'), 'utf8');
    expect(/require\(/.test(src)).toBe(false);
  });
});
