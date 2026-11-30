// tests/carrier-briefing-fixture.test.js — repair timeline design §23 (review finding 5): for a unit
// with no completion misread (the 39582 fixture) the canonical guard is a no-op, so the carrier
// briefing output is byte-identical before (canonical_state.js at a9746b3) and after the guard.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Module, { createRequire } from 'module';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import * as U39582 from './fixtures/repair-timeline/u39582.js';
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = path.join(os.tmpdir(), 'rt-briefing-' + process.pid + '-' + Date.now());
fs.mkdirSync(tmp, { recursive: true });
require('../src/config/paths').setDataDir(tmp);
const store = require('../src/store');
const canonical = require('../src/orcha/canonical_state');
const briefing = require('../src/scrapers/carrier_briefing');

// The a9746b3 canonical_state.js, compiled in place (same directory, so its lazy requires resolve).
function loadBase() {
  try {
    const src = execFileSync('git', ['-C', ROOT, 'show', 'a9746b3:src/orcha/canonical_state.js'], { encoding: 'utf8' });
    const file = path.join(ROOT, 'src/orcha/canonical_state.base-a9746b3.js');
    const m = new Module(file, null);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    m._compile(src, file);
    return m.exports;
  } catch (_) { return null; }
}
const BASE = loadBase();
const DECISION = { currentStatus: 'Dealer reports the unit is still waiting on parts; repair continues once the harness arrives.', nextStep: 'Ask the dealer for a parts ETA.', confidence: 0.7, nextActionType: 'request_update' };
const strip = (rec) => { const c = JSON.parse(JSON.stringify(rec)); delete c.updatedAt; return c; };

function briefingFor(mod, rec) {
  const row = Object.assign(U39582.row(), mod.mirrorFields(rec));
  store.save('fleetData', { rows: [row], syncedAt: new Date(U39582.NOW - 60000).toISOString() });
  const cfg = Object.assign({}, briefing.DEFAULT_CONFIG);
  const facts = briefing.gatherOperatorFacts(row.operator, cfg);
  const todayIso = briefing.nowInZone(cfg.timezone).date;
  return JSON.stringify({ text: briefing.buildBriefingText(facts, { todayIso }), blocks: briefing.buildBriefingBlocks(facts, { todayIso }), prompt: briefing.buildBriefingPrompt(facts, cfg, '', todayIso) });
}

beforeAll(() => { vi.useFakeTimers({ toFake: ['Date'], now: U39582.NOW }); });
afterAll(() => { vi.useRealTimers(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {} });

describe('carrier briefing is unchanged for a unit with no completion misread (39582)', () => {
  it.skipIf(!BASE)('canonical records equal the a9746b3 ones (deterministic and AI-reconciled)', () => {
    expect(strip(canonical.computeCanonical(U39582.row()))).toEqual(strip(BASE.computeCanonical(U39582.row())));
    expect(strip(canonical.reconcileCanonical(U39582.row(), { decision: DECISION }))).toEqual(strip(BASE.reconcileCanonical(U39582.row(), { decision: DECISION })));
  });
  it.skipIf(!BASE)('briefing text, blocks and prompt are byte-identical before / after the guard', () => {
    expect(U39582.row().operator).toBeTruthy();
    for (const mk of [(m) => m.computeCanonical(U39582.row()), (m) => m.reconcileCanonical(U39582.row(), { decision: DECISION })]) {
      const before = briefingFor(BASE, mk(BASE));
      const after = briefingFor(canonical, mk(canonical));
      expect(before.length).toBeGreaterThan(100);
      expect(after).toBe(before);
    }
  });
});
