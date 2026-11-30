// tests/rt-cycle.test.js — the repair-timeline cycle on the existing 5-minute hook (design §13, §15.1; plan item 14).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import fs from 'fs';
import { createRequire } from 'module';
import * as u39582 from './fixtures/repair-timeline/u39582.js';
import * as u320170 from './fixtures/repair-timeline/u320170.js';
import { freshDb, engine, rtStore, seedAp } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const cycle = require('../src/repair-timeline/cycle');
const CFG = require('../src/repair-timeline/config');

const MIN = 60e3;
const NOW = u39582.NOW;
const quiet = { info() {}, warn() {}, debug() {} };

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('cyc'); cycle._resetForTests(); });

function mkStore() {
  const dc = u39582.decisivCase();
  const data = {
    fleetData: { rows: [u39582.row(), u320170.row(), { equipmentId: 'ACT1', lifecycleState: 'Active' }] },
    notesStore: { [u39582.UNIT]: u39582.notesStore(), [u320170.UNIT]: u320170.notesStore() },
    decisivCaseCache: dc ? { [dc.estimateId]: dc } : {},
  };
  return { data, load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d), save: vi.fn((k, v) => { data[k] = v; }) };
}
const noNotes = () => ({ checkNewNotes: vi.fn(async () => ({ rawNotes: {}, changed: [], dirty: [] })) });
function deps(store, over) {
  let t = NOW;
  const d = Object.assign({
    store, rtStore, log: quiet, notify: vi.fn(), noteWatch: noNotes(),
    cfg: CFG.resolve({ location: { enabled: false }, ai: { enabled: false } }),
    now: () => t,
  }, over || {});
  d.setNow = (v) => { t = v; };
  return d;
}

describe('guards', () => {
  it('an overlapping run returns { ran:false }; the 4.5-minute gap is respected; force bypasses the gap', async () => {
    seedAp(u39582);
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = { checkNewNotes: vi.fn(async () => { await gate; return { rawNotes: {} }; }) };
    const d = deps(mkStore(), { noteWatch: slow });
    const p = cycle.run({ deps: d });
    expect(await cycle.run({ deps: d })).toEqual({ ran: false, reason: 'already running' });
    release();
    expect((await p).ran).toBe(true);
    d.setNow(NOW + 4 * MIN);
    expect(await cycle.run({ deps: d })).toEqual({ ran: false, reason: 'throttled' });
    d.setNow(NOW + 5 * MIN);
    expect((await cycle.run({ deps: d })).ran).toBe(true);
    expect((await cycle.run({ deps: d, force: true })).ran).toBe(true);
  });
  it('settings.repairTimeline.enabled = false -> { ran:false, reason:"disabled" } and nothing runs', async () => {
    const d = deps(mkStore(), { cfg: CFG.resolve({ enabled: false }) });
    expect(await cycle.run({ deps: d })).toEqual({ ran: false, reason: 'disabled' });
    expect(d.noteWatch.checkNewNotes).not.toHaveBeenCalled();
  });
});

describe('builds and live updates', () => {
  it('builds every down unit; notes:updated only for units whose rev changed', async () => {
    for (const fx of [u39582, u320170]) seedAp(fx);
    const store = mkStore();
    const d = deps(store);
    const r1 = await cycle.run({ deps: d });
    expect(r1.built).toBe(2);
    expect(d.notify.mock.calls.map((c) => c[0]).sort()).toEqual([u320170.UNIT, u39582.UNIT].sort());
    for (const [id, rev] of d.notify.mock.calls) expect(rev).toBe(rtStore.getUnitState(id).rev);
    d.notify.mockClear();
    d.setNow(NOW + 5 * MIN);
    await cycle.run({ deps: d });
    expect(d.notify).not.toHaveBeenCalled();                       // nothing changed
    store.data.notesStore[u39582.UNIT].manualEntries = (store.data.notesStore[u39582.UNIT].manualEntries || []).concat(['11/29 - called the dealer, no answer']);
    d.setNow(NOW + 10 * MIN);
    const r3 = await cycle.run({ deps: d });
    expect(r3.changed).toEqual([u39582.UNIT]);
    expect(d.notify.mock.calls).toEqual([[u39582.UNIT, rtStore.getUnitState(u39582.UNIT).rev]]);
  });
  it('a unit with an open episode that is back Active is built (episode closed) and notified', async () => {
    seedAp(u39582);
    const store = mkStore();
    const d = deps(store);
    await cycle.run({ deps: d });
    store.data.fleetData.rows[0].lifecycleState = 'Active';
    d.notify.mockClear();
    d.setNow(NOW + 5 * MIN);
    await cycle.run({ deps: d });
    expect(rtStore.episodesOf(u39582.UNIT)[0].closedAt).toBe(NOW + 5 * MIN);
    expect(d.notify.mock.calls.map((c) => c[0])).toContain(u39582.UNIT);
  });
  it('the note watch rawNotes reach the build; location changes trigger a rebuild; AI runs after the builds', async () => {
    seedAp(u39582);
    const order = [];
    const nw = { checkNewNotes: vi.fn(async () => { order.push('notes'); return { rawNotes: {}, changed: [] }; }) };
    const loc = { refresh: vi.fn(async (x) => { order.push('location:' + x.rows.length); return { changed: [] }; }) };
    const ai = { run: vi.fn(async (x) => { order.push('ai:' + x.unitIds.length); return { called: 0 }; }) };
    const d = deps(mkStore(), { noteWatch: nw, location: loc, ai, cfg: CFG.resolve({}) });
    const r = await cycle.run({ deps: d });
    expect(order).toEqual(['notes', 'location:2', 'ai:2']);
    expect(r).toMatchObject({ ran: true, built: 2 });
  });
  it('structured-only changes make zero AI calls (real ai-summary, stub reason)', async () => {
    seedAp(u39582);
    const reason = vi.fn(async () => ({ ok: true, data: { situation: 'Repair continues.', notes: {} } }));
    const store = mkStore();
    const d = deps(store, { cfg: CFG.resolve({ location: { enabled: false } }), aiDeps: { rtStore, reason, log: quiet } });
    await cycle.run({ deps: d });
    expect(reason).toHaveBeenCalledTimes(2);
    store.data.fleetData.rows[0].serviceState = 'WORK_IN_PROGRESS';     // structured AAP change only
    d.setNow(NOW + 40 * MIN);
    await cycle.run({ deps: d });
    expect(reason).toHaveBeenCalledTimes(2);
  });
  it('daily retention runs once per local day; no timer is created by a run', async () => {
    seedAp(u39582);
    const spy = vi.spyOn(rtStore, 'retention');
    const si = vi.spyOn(globalThis, 'setInterval');
    const st = vi.spyOn(globalThis, 'setTimeout');
    try {
      const d = deps(mkStore());
      await cycle.run({ deps: d });
      d.setNow(NOW + 5 * MIN);
      await cycle.run({ deps: d });
      expect(spy).toHaveBeenCalledTimes(1);
      d.setNow(NOW + 26 * 60 * MIN);
      await cycle.run({ deps: d });
      expect(spy).toHaveBeenCalledTimes(2);
      expect(si).not.toHaveBeenCalled();
      expect(st).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); si.mockRestore(); st.mockRestore(); }
  });
  it('a build that throws for one unit does not stop the cycle', async () => {
    seedAp(u39582);
    const build = { buildUnit: vi.fn((row) => { if (row.equipmentId === u39582.UNIT) throw new Error('boom'); return { ok: true }; }) };
    const r = await cycle.run({ deps: deps(mkStore(), { build }) });
    expect(r).toMatchObject({ ran: true, built: 1 });
  });
});

describe('wiring in src/window/index.js', () => {
  it('chained after the refreshStages promise, telemetry key repairTimeline.cycle, ran:false skipped', () => {
    const src = fs.readFileSync(require.resolve('../src/window/index.js'), 'utf8');
    const sr = src.indexOf("telemetry.track('stageRefresh.run',");
    const rt = src.indexOf("telemetry.track('repairTimeline.cycle',");
    expect(sr).toBeGreaterThan(0);
    expect(rt).toBeGreaterThan(sr);
    const chain = src.slice(sr, rt + 400);
    expect(chain).toMatch(/\.catch\(\(e\) => logger\.warn\('\[stage-refresh\] error \(non-fatal\): ' \+ e\.message\)\)\s*(\/\/[^\n]*\n\s*)*\.then\(\(\) => telemetry\.track\('repairTimeline\.cycle',/);
    expect(chain).toContain("require('../repair-timeline/cycle').run({ pushData, ctx })");
    expect(chain).toContain('{ skip: (r) => !!(r && r.ran === false) }');
    expect(chain).toContain("logger.warn('[repair-timeline] cycle error (non-fatal): ' + e.message)");
    expect(src.match(/repairTimeline\.cycle/g)).toHaveLength(1);
    // no new timer in the timeline modules
    for (const f of fs.readdirSync(require.resolve('../src/repair-timeline/cycle.js').replace(/cycle\.js$/, ''))) {
      const s = fs.readFileSync(require.resolve('../src/repair-timeline/' + f), 'utf8');
      expect(s, f).not.toMatch(/setInterval\(/);
    }
  });
});
