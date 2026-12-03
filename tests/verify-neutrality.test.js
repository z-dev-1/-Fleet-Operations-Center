// tests/verify-neutrality.test.js -- the three relay test files that use source-table sources must reset verify to off.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

describe('verify neutrality for existing relay tests', () => {
  for (const name of ['relay-quick-modes', 'relay-preference-parity', 'relay-quick-init']) {
    it(name + ' sets verify off', () => {
      const src = fs.readFileSync(path.join(__dirname, name + '.test.js'), 'utf8');
      expect(src).toContain("setVerifyFlags({ mode: 'off' })");
      expect(src).toContain('setVerifyFlags(null)');
    });
  }
});

describe('renderer call sites carry the allowlisted verify kinds', () => {
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', 'renderer', 'src', 'js', 'views', p), 'utf8');
  it('Long Dwell uses longdwell-fill and refuses a held answer', () => {
    const s = read('longdwell-csv.js');
    expect(s).toContain("verify: 'longdwell-fill'");
    expect(s).toMatch(/result\.verify && result\.verify\.hold === true\) throw new Error\('needs review/);
  });
  for (const f of ['wr-modal.js', 'relay-actions.js', 'email-composer.js', 'dealer-wo-modal.js']) {
    it(f + ' uses ui-draft', () => { expect(read(f)).toContain("verify: 'ui-draft'"); });
  }
});
