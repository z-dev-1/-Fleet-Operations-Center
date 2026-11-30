// tests/rt-ai-summary.test.js — one AI call per fingerprint under the daily cap (design §12; plan item 14).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { createRequire } from 'module';
import * as u39582 from './fixtures/repair-timeline/u39582.js';
import * as u39351 from './fixtures/repair-timeline/u39351.js';
import * as u320170 from './fixtures/repair-timeline/u320170.js';
import * as u321908 from './fixtures/repair-timeline/u321908.js';
import { freshDb, engine, rtStore, seedAp, ctxFor } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const AI = require('../src/repair-timeline/ai-summary');
const B = require('../src/repair-timeline/build');
const V = require('../src/repair-timeline/view');
const CFG = require('../src/repair-timeline/config');

const MIN = 60e3;
const NOW = u39582.NOW;
const cfg = CFG.resolve({});
const quiet = { info() {}, warn() {}, debug() {} };

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('ai'); });

function buildFx(fx, now, extra) { seedAp(fx); return B.buildUnit(fx.row(), ctxFor(fx, now || fx.NOW, extra)); }
// A well-behaved model: it repeats the first deterministic sentence and clips each note to 8 words.
function echoReason() {
  return vi.fn(async (opts) => {
    const sit = /\nSituation: ([^\n]*)/.exec(opts.prompt)[1];
    const notes = {};
    for (const m of opts.prompt.matchAll(/\n(n\d): ([^\n]*)/g)) notes[m[1]] = m[2].split(/\s+/).slice(0, 8).join(' ').replace(/[,;:]$/, '');
    return { ok: true, data: { situation: sit.split(/(?<=\.)\s/)[0], notes } };
  });
}
const runAi = (unitIds, now, reason, c) => AI.run({ unitIds, now, cfg: c || cfg, deps: { rtStore, reason, log: quiet } });

describe('fingerprint and reuse', () => {
  it('same fingerprint -> no second call; the AI wording is stored and shown while its sentences are current', async () => {
    buildFx(u39582);
    const reason = echoReason();
    const r1 = await runAi([u39582.UNIT], NOW, reason);
    expect(r1).toMatchObject({ called: 1 });
    expect(reason.mock.calls[0][0]).toMatchObject({ label: 'repair_timeline', source: 'repair_timeline', priority: 'low', timeoutMs: 45000 });
    const r2 = await runAi([u39582.UNIT], NOW + 31 * MIN, reason);
    expect(r2).toMatchObject({ called: 0, reused: 1 });
    expect(reason).toHaveBeenCalledTimes(1);
    const st = rtStore.getUnitState(u39582.UNIT);
    expect(st.situation).toMatchObject({ method: 'ai', fp: expect.any(String) });
    const p = V.get({ unitId: u39582.UNIT, row: u39582.row(), notesEntry: u39582.notesStore(), now: NOW });
    expect(p.status.situation).toEqual({ method: 'ai', text: st.situation.text });
  });
  it('structured-only changes (a rebuild and a new location event) -> zero further calls', async () => {
    const res = buildFx(u39582);
    const reason = echoReason();
    await runAi([u39582.UNIT], NOW, reason);
    B.buildUnit(u39582.row(), ctxFor(u39582, NOW + 40 * MIN, { force: true }));
    rtStore.setLocationState(u39582.UNIT, { cls: 'AT_DEALER', episodeId: res.episodeId, transitions: [{ kind: 'arrived_dealer', at: NOW - 3 * 3600e3, from: 'AT_YARD', to: 'AT_DEALER', source: 'AAP GPS', episodeId: res.episodeId }] }, NOW);
    B.buildUnit(u39582.row(), ctxFor(u39582, NOW + 45 * MIN));
    expect(rtStore.eventsOfEpisode(u39582.UNIT, res.episodeId).some((e) => e.kind === 'arrived_dealer')).toBe(true);
    const r = await runAi([u39582.UNIT], NOW + 50 * MIN, reason);
    expect(r.called).toBe(0);
    expect(reason).toHaveBeenCalledTimes(1);
  });
  it('a new free-text dealer note changes the fingerprint (and is condensed onto its event)', () => {
    buildFx(u39582);
    const st = rtStore.getUnitState(u39582.UNIT);
    const evs = rtStore.eventsOfEpisode(u39582.UNIT, st.status.episodeId);
    const a = AI.inputOf(u39582.UNIT, st.status, evs);
    const extra = { eventId: 'rt_ffffffffffffffff', kind: 'dealer_replied', contextMethod: 'clip', at: NOW, evidence: { text: 'Waiting on the harness from the supplier.' } };
    const b = AI.inputOf(u39582.UNIT, st.status, evs.concat([extra]));
    expect(b.fp).not.toBe(a.fp);
    expect(b.notes[0]).toMatchObject({ key: 'n1', eventId: extra.eventId });
  });
});

describe('caps, gate and failures', () => {
  it('cap reached -> fallback with zero calls (logged once a day)', async () => {
    buildFx(u39582);
    const reason = echoReason();
    const info = vi.fn();
    const r = await AI.run({ unitIds: [u39582.UNIT], now: NOW, cfg: CFG.resolve({ ai: { dailyMax: 0 } }), deps: { rtStore, reason, log: { info, warn() {} } } });
    expect(r).toMatchObject({ called: 0, capped: 1 });
    expect(reason).not.toHaveBeenCalled();
    await AI.run({ unitIds: [u39582.UNIT], now: NOW + 40 * MIN, cfg: CFG.resolve({ ai: { dailyMax: 0 } }), deps: { rtStore, reason, log: { info, warn() {} } } });
    expect(info).toHaveBeenCalledTimes(1);
    rtStore.setMeta('ai_day', JSON.stringify({ day: require('../src/repair-timeline/sources').localYmd(NOW), count: 60 }));
    expect((await runAi([u39582.UNIT], NOW + 50 * MIN, reason)).called).toBe(0);
    expect(reason).not.toHaveBeenCalled();
  });
  it('at most 4 units per cycle and the daily counter in rt_meta ai_day', async () => {
    for (const fx of [u39582, u39351, u320170, u321908]) buildFx(fx);
    const clone = Object.assign(u39582.row(), { equipmentId: 'X39582' });
    B.buildUnit(clone, ctxFor(u39582, NOW));
    const reason = echoReason();
    const r = await runAi([u39582.UNIT, u39351.UNIT, u320170.UNIT, u321908.UNIT, 'X39582'], NOW, reason);
    expect(r.called).toBe(4);
    expect(JSON.parse(rtStore.getMeta('ai_day'))).toMatchObject({ count: 4 });
  });
  it('a new date in the AI output fails the gate -> deterministic text', async () => {
    buildFx(u39582);
    const reason = vi.fn(async () => ({ ok: true, data: { situation: 'Dealer promised the unit by 12/24.', notes: {} } }));
    const r = await runAi([u39582.UNIT], NOW, reason);
    expect(r).toMatchObject({ called: 1, fallback: 1 });
    const st = rtStore.getUnitState(u39582.UNIT);
    expect(st.situation).toMatchObject({ method: 'fallback', text: null });
    const p = V.get({ unitId: u39582.UNIT, row: u39582.row(), notesEntry: u39582.notesStore(), now: NOW });
    expect(p.status.situation.method).toBe('fallback');
  });
  it('gateText: unknown names / all-caps tokens / numbers fail, a sentence-initial word does not count, word limit', () => {
    const input = 'Repair stage: Repair. ETR 11/26 missed. Last M&K Dunmore update 11/25: Parts on order.';
    expect(AI.gateText('The repair is waiting on parts; ETR 11/26 missed.', input, 60)).toBe('The repair is waiting on parts; ETR 11/26 missed.');
    expect(AI.gateText('Parts on order since 11/20.', input, 60)).toBe(null);
    expect(AI.gateText('John Smith says parts are on order.', input, 60)).toBe(null);
    expect(AI.gateText('Contact Fed Ex Freight about parts.', input, 60)).toBe(null);
    expect(AI.gateText('The M&K Dunmore update says parts are on order.', input, 60)).toBe('The M&K Dunmore update says parts are on order.');
    expect(AI.gateText('Per the VMRS code parts are late.', input, 60)).toBe(null);
    expect(AI.gateText('Repair continues.', input, 60)).toBe('Repair continues.');
    expect(AI.gateText(Array(61).fill('repair').join(' '), input, 60)).toBe(null);
  });
  it('timeout / error -> fallback, the same fingerprint is retried after 60 minutes', async () => {
    buildFx(u39582);
    const reason = vi.fn(async () => ({ ok: false, error: 'reason-timeout' }));
    await runAi([u39582.UNIT], NOW, reason);
    expect(rtStore.getUnitState(u39582.UNIT).situation).toMatchObject({ method: 'fallback', retryAt: NOW + 60 * MIN });
    await runAi([u39582.UNIT], NOW + 35 * MIN, reason);
    expect(reason).toHaveBeenCalledTimes(1);
    await runAi([u39582.UNIT], NOW + 61 * MIN, reason);
    expect(reason).toHaveBeenCalledTimes(2);
  });
  it('AI disabled -> no call; a closed / missing status is skipped', async () => {
    buildFx(u39582);
    const reason = echoReason();
    expect((await runAi([u39582.UNIT], NOW, reason, CFG.resolve({ ai: { enabled: false } }))).called).toBe(0);
    expect((await runAi(['NOPE'], NOW, reason)).considered).toBe(0);
    expect(reason).not.toHaveBeenCalled();
  });
});
