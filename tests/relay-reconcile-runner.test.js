// tests/relay-reconcile-runner.test.js — offsite follow-up F4 (design §B17, §B22, AC20, MF-6):
// the API-mode reconcile runner produces decisions only (never applyReconcile), bounded by
// maxUnitsPerSync, >= 15 min apart, one run in flight, skipping units whose inputFp is unchanged
// within 6 h; freshDecisions hands them to the canonical pass. All deps injected.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const tmpDir = path.join(os.tmpdir(), 'rr-runner-' + process.pid + '-' + Date.now());
fs.mkdirSync(tmpDir, { recursive: true });
require('../src/config/paths').setDataDir(tmpDir);

const runner = require('../src/scrapers/relay_reconcile_runner');
const reconcile = require('../src/scrapers/relay_reconcile');
const reasonMod = require('../src/orcha/reason');

const MIN = 60000;
const HOUR = 60 * MIN;
const NOW = Date.parse('2026-11-28T15:00:00Z');

const down = (id, extra = {}) => Object.assign({
  equipmentId: id, workRequestId: 'wr-' + id, lifecycleState: 'Unavailable', vendor: 'VOLVO',
  serviceUrl: 'https://aap-na.corp.amazon.com/v2/service/wr-' + id,
  fullConversation: 'Conversation\nJane Doe - Dealer\n11/27/2026 09:00 AM\nDiag in progress',
  asistScrapedAt: '2026-11-28T10:00:00Z', workDuration: '3d 2h 0m',
}, extra);
const OFFSITE_URL = 'https://fleet.decisiv.net/fleet/estimates/123456';

function fakeStore(rows, canon = {}) {
  const data = { fleetData: { rows }, canonicalState: canon };
  return { data, load: (k, d) => (k in data ? data[k] : d), save: (k, v) => { data[k] = v; } };
}

function env(rows, o = {}) {
  let t = o.now || NOW;
  const cfg = Object.assign({ enabled: true, maxUnitsPerSync: 8 }, o.cfg || {});
  const calls = [];
  const rc = Object.assign({}, reconcile, {
    getConfig: () => cfg,
    reconcileUnit: vi.fn(async (row, opts) => {
      calls.push({ id: row.equipmentId, opts });
      if (o.decide) return o.decide(row);
      return { equipmentId: row.equipmentId, confidence: 0.9, nextActionType: 'chase_vendor' };
    }),
  });
  const apply = { expireStalePending: vi.fn(() => ({ expired: 0 })), applyReconcile: vi.fn() };
  const canonicalRunner = { requestCanonicalPass: vi.fn(() => ({ ok: true })) };
  const canonical = { detectChangedUnits: vi.fn(() => new Set(o.changed || [])) };
  const store = fakeStore(rows, o.canon || {});
  const deps = { reconcile: rc, apply, canonicalRunner, canonical, store, now: () => t, log: { info() {}, warn() {} } };
  return { deps, rc, apply, canonicalRunner, calls, cfg, store, setNow: (v) => { t = v; }, now: () => t };
}

beforeEach(() => { runner._resetForTests(); });
afterEach(() => { vi.restoreAllMocks(); });

describe('schedule: gates', () => {
  it('disabled -> expiry still runs when due, no reconcile call', async () => {
    const e = env([down('A')], { cfg: { enabled: false } });
    expect(await runner.schedule({}, e.deps)).toEqual({ skipped: 'DISABLED' });
    expect(e.apply.expireStalePending).toHaveBeenCalledTimes(1);
    expect(e.apply.expireStalePending.mock.calls[0][0]).toEqual({ now: NOW });
    expect(e.rc.reconcileUnit).not.toHaveBeenCalled();
  });

  it('expiry runs once per process, then at most every 24 h', async () => {
    const e = env([down('A')], { cfg: { enabled: false } });
    runner.schedule({}, e.deps);
    e.setNow(NOW + 23 * HOUR); runner.schedule({}, e.deps);
    expect(e.apply.expireStalePending).toHaveBeenCalledTimes(1);
    e.setNow(NOW + 24 * HOUR); runner.schedule({}, e.deps);
    expect(e.apply.expireStalePending).toHaveBeenCalledTimes(2);
  });

  it('an expiry throw is non-fatal', async () => {
    const e = env([down('A')]);
    e.apply.expireStalePending.mockImplementation(() => { throw new Error('boom'); });
    const r = await runner.schedule({}, e.deps);
    expect(r).toMatchObject({ ran: true, called: 1 });
  });

  it('>= 15 min between starts', async () => {
    const e = env([down('A')]);
    await runner.schedule({}, e.deps);
    e.setNow(NOW + 14 * MIN);
    expect(await runner.schedule({}, e.deps)).toEqual({ skipped: 'SPACING' });
    e.setNow(NOW + 15 * MIN);
    expect(await runner.schedule({}, e.deps)).toMatchObject({ ran: true });
  });

  it('one run in flight', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const e = env([down('A')], { decide: async (row) => { await gate; return { equipmentId: row.equipmentId }; } });
    const p = runner.schedule({}, e.deps);
    e.setNow(NOW + 20 * MIN);
    expect(runner.schedule({}, e.deps)).toEqual({ skipped: 'BUSY' });
    release();
    await p;
    e.setNow(NOW + 40 * MIN);
    expect(runner.schedule({}, e.deps)).not.toEqual({ skipped: 'BUSY' });
  });
});

describe('schedule: targets', () => {
  it('off-site first, then changed, then the rest; up units and units with nothing to reconcile skipped', async () => {
    const rows = [
      down('Q1'), down('C1'), down('O1', { offsiteShopEventUrl: OFFSITE_URL }),
      down('UP', { lifecycleState: 'Available' }),
      { equipmentId: 'EMPTY', lifecycleState: 'Unavailable' },
    ];
    const e = env(rows, { changed: ['C1'] });
    await runner.schedule({}, e.deps);
    expect(e.calls.map((c) => c.id)).toEqual(['O1', 'C1', 'Q1']);
  });

  it('cap at maxUnitsPerSync', async () => {
    const rows = Array.from({ length: 12 }, (_, i) => down('U' + i));
    const e = env(rows, { cfg: { maxUnitsPerSync: 8 } });
    const r = await runner.schedule({}, e.deps);
    expect(e.rc.reconcileUnit).toHaveBeenCalledTimes(8);
    expect(r).toMatchObject({ called: 8, stored: 8 });
  });

  it('reconcileUnit gets { cfg, priority: low }; applyReconcile is never called; a canonical pass is requested', async () => {
    const e = env([down('A')]);
    const ctx = {}; const pushData = () => {};
    await runner.schedule({ ctx, pushData }, e.deps);
    expect(e.calls[0].opts).toEqual({ cfg: e.cfg, priority: 'low', background: true });
    expect(e.apply.applyReconcile).not.toHaveBeenCalled();
    expect(e.canonicalRunner.requestCanonicalPass).toHaveBeenCalledTimes(1);
    expect(e.canonicalRunner.requestCanonicalPass.mock.calls[0][0]).toEqual({ pushData, ctx });
  });

  it('aiUnavailable decisions are dropped (not kept, no canonical pass)', async () => {
    const rows = [down('A')];
    const e = env(rows, { decide: (row) => ({ equipmentId: row.equipmentId, aiUnavailable: true }) });
    const r = await runner.schedule({}, e.deps);
    expect(r).toMatchObject({ called: 1, stored: 0 });
    expect(runner.freshDecisions(NOW, rows)).toEqual({});
    expect(e.canonicalRunner.requestCanonicalPass).not.toHaveBeenCalled();
  });

  it('a reconcileUnit throw is non-fatal for the other units', async () => {
    const e = env([down('A'), down('B')], { decide: (row) => { if (row.equipmentId === 'A') throw new Error('x'); return { equipmentId: 'B' }; } });
    const r = await runner.schedule({}, e.deps);
    expect(r).toMatchObject({ called: 2, stored: 1 });
  });
});

describe('inputFp and the 6 h skip (MF-6)', () => {
  it('only asistScrapedAt and workDuration changed -> same inputFp', () => {
    const a = down('A');
    const b = down('A', { asistScrapedAt: '2026-11-28T14:00:00Z', workDuration: '3d 6h 0m' });
    expect(runner.inputFp(b)).toBe(runner.inputFp(a));
  });

  it('a new Relay comment -> a new inputFp', () => {
    const a = down('A');
    const b = down('A', { fullConversation: a.fullConversation + '\nZ SANTIAGO - Amazon Logistics\n11/28/2026 10:00 AM\nAny update on ETR?' });
    expect(runner.inputFp(b)).not.toBe(runner.inputFp(a));
  });

  it('sync-time-only change within 6 h -> no reconcileUnit call; a new Relay comment -> one call', async () => {
    const rows = [down('A')];
    const e = env(rows);
    await runner.schedule({}, e.deps);
    expect(e.rc.reconcileUnit).toHaveBeenCalledTimes(1);
    e.store.data.fleetData.rows = [down('A', { asistScrapedAt: '2026-11-28T16:00:00Z', workDuration: '3d 4h 0m' })];
    e.setNow(NOW + 2 * HOUR);
    expect(await runner.schedule({}, e.deps)).toMatchObject({ called: 0, skipped: 1 });
    expect(e.rc.reconcileUnit).toHaveBeenCalledTimes(1);
    e.store.data.fleetData.rows = [down('A', { fullConversation: rows[0].fullConversation + '\nJane Doe - Dealer\n11/28/2026 11:00 AM\nParts arrived' })];
    e.setNow(NOW + 3 * HOUR);
    expect(await runner.schedule({}, e.deps)).toMatchObject({ called: 1 });
    expect(e.rc.reconcileUnit).toHaveBeenCalledTimes(2);
  });

  it('unchanged inputFp is reasoned again after 6 h or on a new WR', async () => {
    const e = env([down('A')]);
    await runner.schedule({}, e.deps);
    e.setNow(NOW + 6 * HOUR);
    expect(await runner.schedule({}, e.deps)).toMatchObject({ called: 1 });
    e.store.data.fleetData.rows = [down('A', { workRequestId: 'wr-NEW' })];
    e.setNow(NOW + 7 * HOUR);
    expect(await runner.schedule({}, e.deps)).toMatchObject({ called: 1 });
  });
});

describe('freshDecisions(now, rows)', () => {
  it('returns decisions < 6 h old whose row has the same WR', async () => {
    const rows = [down('A'), down('B')];
    const e = env(rows);
    await runner.schedule({}, e.deps);
    expect(Object.keys(runner.freshDecisions(NOW + HOUR, rows)).sort()).toEqual(['A', 'B']);
    expect(runner.freshDecisions(NOW + HOUR, rows).A).toMatchObject({ equipmentId: 'A' });
    expect(runner.freshDecisions(NOW + 6 * HOUR, rows)).toEqual({});
    expect(Object.keys(runner.freshDecisions(NOW + HOUR, [down('A', { workRequestId: 'wr-OTHER' }), down('B')]))).toEqual(['B']);
    expect(runner.freshDecisions(NOW + HOUR, [])).toEqual({});
    expect(runner.freshDecisions(NOW + HOUR, null)).toEqual({});
  });
});

describe('priority pass-through in relay_reconcile.reconcileUnit', () => {
  it('priority low reaches reason(); a call without it passes undefined', async () => {
    const spy = vi.spyOn(reasonMod, 'reason').mockResolvedValue({ ok: false, error: 'stub' });
    const cfg = Object.assign({}, reconcile.DEFAULT_CONFIG);
    await reconcile.reconcileUnit(down('A'), { cfg, priority: 'low' });
    expect(spy.mock.calls[0][0].priority).toBe('low');
    await reconcile.reconcileUnit(down('A'), { cfg });
    expect('priority' in spy.mock.calls[1][0]).toBe(true);
    expect(spy.mock.calls[1][0].priority).toBeUndefined();
  });

  it('only background callers join the startup stagger', async () => {
    const spy = vi.spyOn(reasonMod, 'reason').mockResolvedValue({ ok: false, error: 'stub' });
    const cfg = Object.assign({}, reconcile.DEFAULT_CONFIG);
    await reconcile.reconcileUnit(down('A'), { cfg, background: true });
    expect(spy.mock.calls[0][0].stagger).toBe(true);
    await reconcile.reconcileUnit(down('A'), { cfg });
    expect(spy.mock.calls[1][0].stagger).toBe(false);
  });
});
