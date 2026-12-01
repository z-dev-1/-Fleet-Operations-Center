// src/orcha/ask-internal.js is retired: internal Q&A moved to
// src/orcha/internal-qa.js (Quick, query-only). Only the AITeammate channel
// constant stays, for the Slack DM auto-reply loop guard.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('ask-internal retirement', () => {
  it('exports only AITEAMMATE_CHANNEL', () => {
    const mod = require('../src/orcha/ask-internal');
    expect(Object.keys(mod)).toEqual(['AITEAMMATE_CHANNEL']);
    expect(mod.AITEAMMATE_CHANNEL).toBe('D0BTCKCQKA9');
  });
  it('no longer requires the Slack send module', () => {
    const text = fs.readFileSync(path.join(ROOT, 'src/orcha/ask-internal.js'), 'utf8');
    expect(text).not.toMatch(/require\([^)]*slack_send/);
  });
});
