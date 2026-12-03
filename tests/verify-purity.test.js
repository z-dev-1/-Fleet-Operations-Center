// tests/verify-purity.test.js -- src/autopilot stays pure: no verify code, no relay, no forbidden tokens (static content scan,
// the same technique as tests/autopilot-no-write.test.js; no git or SHA dependency).
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

const ROOT = path.join(__dirname, '..');
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}
const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/');
const guard = fs.readFileSync(path.join(ROOT, 'tests', 'autopilot-no-write.test.js'), 'utf8');
// Copy the guard's token list (its source is parsed, so the two cannot drift silently).
const m = /const FORBIDDEN_RE = new RegExp\(\[([\s\S]*?)\]\.join\('\|'\)\);/.exec(guard);
const TOKENS = m ? new Function('return [' + m[1] + '];')() : []; // eslint-disable-line no-new-func
const FORBIDDEN_RE = new RegExp(TOKENS.join('|'));
const files = [...walk(path.join(ROOT, 'src', 'autopilot')), path.join(ROOT, 'src', 'ipc', 'autopilot.js'), path.join(ROOT, 'src', 'ai', 'agent-loop-core.js')];

describe('autopilot purity vs Quick verify', () => {
  it('the copied forbidden-token list is the one autopilot-no-write enforces (parsed from its source)', () => {
    expect(TOKENS.length).toBeGreaterThanOrEqual(37);
    for (const t of ['write-gate', '/writes/', 'comment-draft', 'updateEscalations', 'slack_send', 'sharepoint_push']) expect(TOKENS).toContain(t);
  });
  it('scans the autopilot sources', () => { expect(files.length).toBeGreaterThan(10); });
  it('no autopilot file requires verify or the relay, or mentions the verify API', () => {
    for (const f of files) {
      const s = fs.readFileSync(f, 'utf8');
      expect(s, rel(f)).not.toMatch(/require\(\s*['"][^'"]*\/verify(?:\.js)?['"]\s*\)/);
      expect(s, rel(f)).not.toMatch(/verifyOpts|verifyOptsFor|ai:verify-log|verifyOut|verifyLog/);
      expect(s.match(FORBIDDEN_RE) && s.match(FORBIDDEN_RE)[0], rel(f)).toBe(null);
    }
  });
  it('the planner is tagged only through the verify source table, not through an edit under src/autopilot', () => {
    const v = require('../src/orcha/verify');
    expect(v.SOURCE_KINDS.autopilot).toBe('autopilot-planner');
    expect(v.KINDS['autopilot-planner'].failClosed).toBe(false);
  });
});
