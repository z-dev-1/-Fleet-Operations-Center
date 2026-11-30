// tests/rt-note-watch.test.js — the warm-only new-note check (design §13; plan item 13).
// Modelled on tests/stage-refresh.test.js: an in-memory JSON store, a Decisiv stub that returns the
// real raw activity_logs shape ({ notes: [...] }, no ok field) and THROWS coded errors for cold calls.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtStore } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const NW = require('../src/repair-timeline/note-watch');
const cycle = require('../src/repair-timeline/cycle');
const CFG = require('../src/repair-timeline/config');

const NOW = Date.parse('2026-11-24T16:00:00Z');
const MIN = 60e3;
const EST = (n) => String(20945700 + n);
const URL_OF = (est) => 'https://volvopg.asist.decisiv.net/fleet/estimates/' + est;
const DEALER = 'M & K Truck Centers - Dunmore, PA (Volvo)';

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('nw'); cycle._resetForTests(); });

function note(id, at, body, who, loc) {
  return { id, from: { name: who || 'Dealer Advisor 1', location: loc || DEALER }, body, created_at: new Date(at).toISOString(), system_generated: false };
}
/** n notes, newest first, ids base+n .. base+1, one hour apart ending at `end`. */
function notes(n, end, base) {
  return Array.from({ length: n }, (_, i) => note((base || 1000) + n - i, end - i * 3600e3, 'Dealer status update ' + (n - i) + '.'));
}
function mkRow(i, over) {
  return Object.assign({
    equipmentId: 'U' + i, lifecycleState: 'Unavailable', workRequestId: 'w' + i, _offsiteWrId: 'w' + i, created: '2026-11-18T12:00:00Z',
    offsiteShopEventUrl: URL_OF(EST(i)), dealerName: DEALER, asistNotes: 'old text', asistScrapedAt: '2026-11-20T00:00:00.000Z',
    offsiteFacts: { v: 1, facts: [], events: [], dealer: { name: DEALER, code: 'D123' } },
  }, over || {});
}
function mkStore(rows, extra) {
  const data = Object.assign({ fleetData: { rows } }, extra || {});
  const saves = [];
  return { data, saves, load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d), save: vi.fn((k, v) => { saves.push(k); data[k] = JSON.parse(JSON.stringify(v)); }) };
}
// byEst: { estId: notes[] (newest first) }; throwOn: { 'est:page': code }
function mkDecisiv(byEst, o) {
  const opt = o || {};
  const calls = [];
  return {
    calls,
    isWarm: vi.fn((url) => (typeof opt.warm === 'function' ? opt.warm(url) : opt.warm !== false)),
    getActivityLogsIfWarm: vi.fn(async (estId, q) => {
      calls.push(estId + ':' + q.page);
      const code = (opt.throwOn || {})[estId + ':' + q.page];
      if (code) throw Object.assign(new Error(code), { code });
      const list = (byEst[estId] || []).slice((q.page - 1) * q.perPage, q.page * q.perPage);
      return opt.bare ? list : { notes: list };
    }),
    formatActivityLogs: (j) => ({ text: (Array.isArray(j) ? j : j.notes).map((n) => n.created_at.slice(0, 16) + ' ' + n.from.name + ': ' + n.body).join('\n') }),
    apiPostForCase: vi.fn(() => { throw new Error('POST must never be called'); }),
  };
}
const quiet = { info() {}, warn() {}, debug() {} };
function deps(store, decisiv, extra) {
  return Object.assign({ store, rtStore, decisiv, runCanonicalPass: vi.fn(() => ({ ok: true })), loadExtract: () => ({ enabled: true, aiOutput: true }), log: quiet }, extra || {});
}
const run = (d, now, cfg) => NW.checkNewNotes({ now: now || NOW, cfg: cfg || CFG.resolve({}), deps: d });
const nwOf = (id) => (rtStore.getUnitState(id) || {}).notewatch || {};

describe('targets and cold windows', () => {
  it('cold window -> no read, checkedAt written, nothing saved', async () => {
    const store = mkStore([mkRow(1)]);
    const dc = mkDecisiv({ [EST(1)]: notes(3, NOW) }, { warm: false });
    const out = await run(deps(store, dc));
    expect(dc.getActivityLogsIfWarm).not.toHaveBeenCalled();
    expect(out).toMatchObject({ targets: 1, read: 0, cold: 1, changed: [] });
    expect(nwOf('U1').checkedAt).toBe(NOW);
    expect(store.save).not.toHaveBeenCalled();
  });
  it('page 1 throwing DECISIV_NOT_WARM counts as cold; the run never throws', async () => {
    const store = mkStore([mkRow(1)]);
    const dc = mkDecisiv({}, { throwOn: { [EST(1) + ':1']: 'DECISIV_NOT_WARM' } });
    const out = await run(deps(store, dc));
    expect(out).toMatchObject({ read: 0, cold: 1 });
  });
  it('45 targets: the 40 with the oldest checkedAt are read, the other 5 on the next cycle', async () => {
    const rows = Array.from({ length: 45 }, (_, i) => mkRow(i + 1));
    const store = mkStore(rows);
    const dc = mkDecisiv({}, { warm: false });
    await run(deps(store, dc), NOW);
    const first = dc.isWarm.mock.calls.map((c) => c[0]);
    expect(first).toHaveLength(40);
    dc.isWarm.mockClear();
    await run(deps(store, dc), NOW + 5 * MIN);
    const second = dc.isWarm.mock.calls.map((c) => c[0]);
    const missed = rows.map((r) => r.offsiteShopEventUrl).filter((u) => !first.includes(u));
    expect(missed).toHaveLength(5);
    expect(second.slice(0, 5).sort()).toEqual(missed.sort());
  });
  it('only down rows with a Decisiv estimate URL are targets; a POST is never called', async () => {
    const store = mkStore([mkRow(1, { lifecycleState: 'Active' }), mkRow(2, { offsiteShopEventUrl: 'https://dtna.my.site.com/Servicetracker/s/case/500X' }), mkRow(3)]);
    const dc = mkDecisiv({ [EST(3)]: notes(2, NOW) });
    const out = await run(deps(store, dc));
    expect(out.targets).toBe(1);
    expect(dc.calls).toEqual([EST(3) + ':1']);
    expect(dc.apiPostForCase).not.toHaveBeenCalled();
  });
});

describe('first sight and new notes', () => {
  it('first sight -> baseline only: pages read, rawNotes handed to the build, no fleetData change', async () => {
    const store = mkStore([mkRow(1)]);
    const dc = mkDecisiv({ [EST(1)]: notes(60, NOW) });
    const out = await run(deps(store, dc));
    expect(dc.calls).toEqual([EST(1) + ':1', EST(1) + ':2']);
    expect(out).toMatchObject({ baseline: 1, changed: [], saved: false });
    expect(out.rawNotes.U1).toHaveLength(60);
    expect(out.dirty).toEqual(['U1']);
    expect(store.save).not.toHaveBeenCalled();
    expect(nwOf('U1')).toMatchObject({ checkedAt: NOW, wrId: 'w1' });
    expect(nwOf('U1').seenIds).toHaveLength(60);
  });
  it('no new id -> only page 1 is read and nothing changes', async () => {
    const store = mkStore([mkRow(1)]);
    const dc = mkDecisiv({ [EST(1)]: notes(60, NOW) });
    await run(deps(store, dc));
    dc.calls.length = 0;
    const out = await run(deps(store, dc), NOW + 5 * MIN);
    expect(dc.calls).toEqual([EST(1) + ':1']);
    expect(out.changed).toEqual([]);
    expect(store.save).not.toHaveBeenCalled();
  });
  it('120-note case: pages 1-3 read (no page 4), offsiteFacts rebuilt, asistNotes spliced, asistScrapedAt stamped, one canonical pass', async () => {
    const store = mkStore([mkRow(1)]);
    const byEst = { [EST(1)]: notes(119, NOW - 3600e3) };
    const dc = mkDecisiv(byEst);
    const d = deps(store, dc);
    await run(d, NOW - 10 * MIN);
    byEst[EST(1)] = [note(5000, NOW - MIN, 'Unit needs more time, new ETR 11/26.')].concat(byEst[EST(1)]);
    dc.calls.length = 0;
    const out = await run(d, NOW);
    expect(dc.calls).toEqual([EST(1) + ':1', EST(1) + ':2', EST(1) + ':3']);
    expect(out.changed).toEqual(['U1']);
    expect(out.rawNotes.U1).toHaveLength(120);
    const row = store.data.fleetData.rows[0];
    expect(row.asistScrapedAt).toBe(new Date(NOW).toISOString());
    expect(row.asistNotes).toMatch(/new ETR 11\/26/);
    expect(row.offsiteFacts.estimateId).toBe(EST(1));
    expect(row.offsiteFacts.facts.some((f) => f.kind === 'etcMention' && f.value === '2026-11-26')).toBe(true);
    expect(store.saves).toEqual(['fleetData']);
    expect(d.runCanonicalPass).toHaveBeenCalledTimes(1);
    expect(nwOf('U1').seenIds[0]).toBe('5000');
  });
  it('page 1 full + page 2 throwing DECISIV_NOT_WARM -> text spliced and saved, offsiteFacts unchanged, no stamp', async () => {
    const store = mkStore([mkRow(1)]);
    const byEst = { [EST(1)]: notes(30, NOW - 3600e3) };
    const dc = mkDecisiv(byEst);
    const d = deps(store, dc);
    await run(d, NOW - 10 * MIN);
    byEst[EST(1)] = notes(70, NOW, 2000);
    dc.calls.length = 0;
    const factsBefore = JSON.stringify(store.data.fleetData.rows[0].offsiteFacts);
    const d2 = deps(store, mkDecisiv(byEst, { throwOn: { [EST(1) + ':2']: 'DECISIV_NOT_WARM' } }));
    const out = await run(d2, NOW);
    expect(out.changed).toEqual(['U1']);
    const row = store.data.fleetData.rows[0];
    expect(row.asistNotes).toMatch(/Dealer status update 70/);
    expect(JSON.stringify(row.offsiteFacts)).toBe(factsBefore);
    expect(row.asistScrapedAt).toBe('2026-11-20T00:00:00.000Z');
  });
  it('page 2 throwing DECISIV_SESSION_INVALID -> host stopped, no save for that unit, the next unit on the host is not read', async () => {
    const store = mkStore([mkRow(1), mkRow(2)]);
    const byEst = { [EST(1)]: notes(10, NOW - 3600e3), [EST(2)]: notes(10, NOW - 3600e3, 3000) };
    await run(deps(store, mkDecisiv(byEst)), NOW - 10 * MIN);
    byEst[EST(1)] = notes(70, NOW, 4000);
    byEst[EST(2)] = notes(12, NOW, 3000);
    const dc = mkDecisiv(byEst, { throwOn: { [EST(1) + ':2']: 'DECISIV_SESSION_INVALID' } });
    const out = await run(deps(store, dc), NOW);
    expect(out.stoppedHosts).toHaveLength(1);
    expect(dc.calls).toEqual([EST(1) + ':1', EST(1) + ':2']);
    expect(store.save).not.toHaveBeenCalled();
    expect(out.changed).toEqual([]);
    expect(nwOf('U1').seenIds).not.toContain('4070');
  });
  it('a bare-array page is accepted', async () => {
    const store = mkStore([mkRow(1)]);
    const byEst = { [EST(1)]: notes(3, NOW - 3600e3) };
    const dc = mkDecisiv(byEst, { bare: true });
    await run(deps(store, dc), NOW - 10 * MIN);
    byEst[EST(1)] = [note(9000, NOW - MIN, 'Parts arrived.')].concat(byEst[EST(1)]);
    const out = await run(deps(store, dc), NOW);
    expect(out.changed).toEqual(['U1']);
    expect(store.data.fleetData.rows[0].asistScrapedAt).toBe(new Date(NOW).toISOString());
  });
  it('the previous block\u2019s dealer survives re-extraction (estimateDetail carries prev.dealer)', async () => {
    const store = mkStore([mkRow(1)]);
    const byEst = { [EST(1)]: notes(3, NOW - 3600e3) };
    const woExtract = { extractDecisivNotes: vi.fn((raw, opts) => ({ v: 1, estimateId: opts.estimateId, facts: [], events: [], dealer: opts.estimateDetail.estimate.dealer })) };
    const d = deps(store, mkDecisiv(byEst), { woExtract });
    await run(d, NOW - 10 * MIN);
    byEst[EST(1)] = [note(9001, NOW - MIN, 'Diag complete.')].concat(byEst[EST(1)]);
    await run(d, NOW);
    expect(woExtract.extractDecisivNotes).toHaveBeenCalledTimes(1);
    expect(woExtract.extractDecisivNotes.mock.calls[0][1].estimateDetail).toEqual({ estimate: { dealer: { name: DEALER, code: 'D123' } } });
    expect(store.data.fleetData.rows[0].offsiteFacts.dealer).toEqual({ name: DEALER, code: 'D123' });
  });
  it('WR mismatch -> skipped (re-baselined, no save)', async () => {
    const store = mkStore([mkRow(1)]);
    const byEst = { [EST(1)]: notes(3, NOW - 3600e3) };
    await run(deps(store, mkDecisiv(byEst)), NOW - 10 * MIN);
    store.data.fleetData.rows[0]._offsiteWrId = 'w-new';
    byEst[EST(1)] = [note(9002, NOW - MIN, 'New case.')].concat(byEst[EST(1)]);
    const out = await run(deps(store, mkDecisiv(byEst)), NOW);
    expect(out).toMatchObject({ baseline: 1, changed: [] });
    expect(store.save).not.toHaveBeenCalled();
    expect(nwOf('U1').wrId).toBe('w-new');
  });
  it('a fleetData save that throws -> no stamp persisted and seen ids not advanced', async () => {
    const store = mkStore([mkRow(1)]);
    const byEst = { [EST(1)]: notes(3, NOW - 3600e3) };
    await run(deps(store, mkDecisiv(byEst)), NOW - 10 * MIN);
    byEst[EST(1)] = [note(9003, NOW - MIN, 'Update.')].concat(byEst[EST(1)]);
    store.save.mockImplementation(() => { throw new Error('disk full'); });
    const out = await run(deps(store, mkDecisiv(byEst)), NOW);
    expect(out.changed).toEqual([]);
    expect(nwOf('U1').seenIds).not.toContain('9003');
  });
});

describe('DTNA and timers', () => {
  it('DTNA: a new comment id marks the unit dirty with no network call', async () => {
    const row = { equipmentId: 'D1', lifecycleState: 'Unavailable', asistSource: 'dtna', offsiteShopEventUrl: 'https://dtna.my.site.com/Servicetracker/s/case/500ABC' };
    const cache = { version: 1, cases: { '500ABC': { caseId: '500ABC', comments: [{ id: 'c1', at: '2026-11-20T10:00:00Z', text: 'a' }], lastCommentAt: '2026-11-20T10:00:00Z' } } };
    const store = mkStore([row], { dtnaCaseCache: cache });
    const dc = mkDecisiv({});
    expect((await run(deps(store, dc))).dirty).toEqual([]);
    store.data.dtnaCaseCache.cases['500ABC'].comments.push({ id: 'c2', at: '2026-11-24T10:00:00Z', text: 'b' });
    store.data.dtnaCaseCache.cases['500ABC'].lastCommentAt = '2026-11-24T10:00:00Z';
    expect((await run(deps(store, dc), NOW + 5 * MIN)).dirty).toEqual(['D1']);
    expect(dc.isWarm).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
  });
  it('no new setInterval / setTimeout is created by a run', async () => {
    const store = mkStore([mkRow(1), mkRow(2)]);
    const byEst = { [EST(1)]: notes(60, NOW) };
    const si = vi.spyOn(globalThis, 'setInterval');
    const st = vi.spyOn(globalThis, 'setTimeout');
    try {
      await run(deps(store, mkDecisiv(byEst, { warm: (u) => u.endsWith(EST(1)) })));
      byEst[EST(1)] = [note(9100, NOW, 'x')].concat(byEst[EST(1)]);
      await run(deps(store, mkDecisiv(byEst)), NOW + 5 * MIN);
      expect(si).not.toHaveBeenCalled();
      expect(st).not.toHaveBeenCalled();
    } finally { si.mockRestore(); st.mockRestore(); }
  });
});

describe('in the cycle: a new note reaches the timeline in the same cycle', () => {
  it('new "ETR 11/26" note -> offsiteFacts fact AND an etr_revised event; notes:updated with rt', async () => {
    const start = [note(1002, NOW - 48 * 3600e3, 'Parts arrived, repair in progress. ETR 11/25.'), note(1001, NOW - 96 * 3600e3, 'Can we get an ETR?', 'Amazon Coordinator 1', 'Amazon')];
    const byEst = { [EST(1)]: start };
    const WX = require('../src/repair-intel/wo-extract');
    const row = mkRow(1, { offsiteFacts: WX.extractDecisivNotes(start, { estimateId: EST(1), now: NOW - 10 * MIN }) });
    const store = mkStore([row], { notesStore: {}, decisivCaseCache: {} });
    const notify = vi.fn();
    const cfg = CFG.resolve({ location: { enabled: false }, ai: { enabled: false } });
    const cd = (dc) => ({ store, rtStore, cfg, notify, log: quiet, now: () => cdNow, noteWatchDeps: deps(store, dc) });
    let cdNow = NOW - 10 * MIN;
    const r1 = await cycle.run({ deps: cd(mkDecisiv(byEst)) });
    expect(r1).toMatchObject({ ran: true });
    byEst[EST(1)] = [note(1003, NOW - MIN, 'Unit needs more time, new ETR 11/26.')].concat(start);
    cdNow = NOW;
    notify.mockClear();
    const r2 = await cycle.run({ deps: cd(mkDecisiv(byEst)) });
    expect(r2.noteWatch.changed).toEqual(['U1']);
    const saved = store.data.fleetData.rows[0];
    expect(saved.offsiteFacts.facts.some((f) => f.kind === 'etcMention' && f.value === '2026-11-26')).toBe(true);
    const ep = rtStore.episodesOf('U1')[0];
    const kinds = rtStore.eventsOfEpisode('U1', ep.episodeId).map((e) => e.kind + ':' + (e.newValue || ''));
    expect(kinds).toContain('etr_revised:2026-11-26');
    expect(notify).toHaveBeenCalledWith('U1', rtStore.getUnitState('U1').rev);
  });
});
