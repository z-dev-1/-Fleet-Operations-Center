// tests/rt-ipc.test.js — repair-timeline IPC channels, §17 validation, preload keys (design §15.1, §15.5, §17; plan item 9).
// electron is a stub that captures the handlers; the JSON store and SQLite run for real in a temp data dir.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import * as fx from './fixtures/repair-timeline/u320170.js';
import { freshDb, engine, rtSchema, rtStore as S, seedAp } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const handlers = {};
{
  const resolved = require.resolve('electron');
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } } } };
}
const store = require('../src/store');
const { registerRepairTimelineIPC } = require('../src/ipc/repair-timeline');
const ROOT = path.join(__dirname, '..');
const CHANNELS = ['repair-timeline:get', 'repair-timeline:episodes', 'repair-timeline:hide-event', 'repair-timeline:edit-event', 'repair-timeline:note-manual'];

let pushes;
let now;
const call = (ch, ...args) => handlers[ch]({}, ...args);
function setup() {
  freshDb('ipc');
  seedAp(fx);
  store.save('fleetData', { rows: [fx.row()] });
  store.save('notesStore', { [fx.UNIT]: fx.notesStore() });
  pushes = [];
  now = fx.NOW;
  for (const k of Object.keys(handlers)) delete handlers[k];
  registerRepairTimelineIPC({}, { now: () => now, notify: (unitId, rev) => pushes.push({ unitId, rt: { rev } }), getCurrentUsername: () => 'tester' });
}
afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(setup);

describe('registration', () => {
  it('registers exactly the five channels; src/ipc/index.js registers it once, right after registerNotesIPC', () => {
    expect(Object.keys(handlers).sort()).toEqual(CHANNELS.slice().sort());
    const src = fs.readFileSync(path.join(ROOT, 'src/ipc/index.js'), 'utf8').replace(/\r\n/g, '\n');
    expect(src).toMatch(/registerNotesIPC\(\);\n\s*registerRepairTimelineIPC\(ctx\);/);
    expect(src.match(/registerRepairTimelineIPC\(ctx\)/g).length).toBe(1);
    expect(src).toMatch(/require\('\.\/repair-timeline'\)/);
  });
  it('preload exposes the five invoke-only keys and no new on* method', () => {
    const pre = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
    const map = { rtGet: 'repair-timeline:get', rtEpisodes: 'repair-timeline:episodes', rtHideEvent: 'repair-timeline:hide-event', rtEditEvent: 'repair-timeline:edit-event', rtNoteManual: 'repair-timeline:note-manual' };
    for (const [k, ch] of Object.entries(map)) {
      const line = pre.split('\n').find((l) => l.trim().startsWith(k + ':'));
      expect(line, k).toBeTruthy();
      expect(line).toContain("ipcRenderer.invoke('" + ch + "'");
    }
    expect(pre).not.toMatch(/onRt[A-Z]|on\('repair-timeline:/);
  });
});

describe('repair-timeline:get', () => {
  it('builds on demand (no AI, no network) and returns the payload shape', async () => {
    const before = Object.keys(require.cache).filter((k) => /orcha[\\/](reason|relay)\.js$/.test(k)).length;
    const p = await call('repair-timeline:get', fx.UNIT);
    expect(p).toMatchObject({ ok: true, available: true, rev: 1, unitId: fx.UNIT, total: 6 });
    expect(Object.keys(p).sort()).toEqual(['available', 'episode', 'events', 'legacyLines', 'ok', 'reason', 'rev', 'status', 'total', 'unitId']);
    expect(p.events.length).toBe(5);
    expect(p.status.topLine).toBe('3 days OOS \u00b7 Awaiting tow / at yard \u00b7 ETR Unknown');
    expect(p.episode).toMatchObject({ episodeId: '320170:202611261545', readOnly: false });
    expect(Object.keys(require.cache).filter((k) => /orcha[\\/](reason|relay)\.js$/.test(k)).length).toBe(before);
    const again = await call('repair-timeline:get', fx.UNIT);
    expect(again.rev).toBe(1);
  });
  it('offset / limit are clamped, not rejected; a disabled feature returns available:false', async () => {
    expect((await call('repair-timeline:get', fx.UNIT, { limit: 500 })).events.length).toBe(6);
    expect((await call('repair-timeline:get', fx.UNIT, { offset: -5, limit: 0 })).events.length).toBe(1);
    store.save('settings', { repairTimeline: { enabled: false } });
    expect(await call('repair-timeline:get', fx.UNIT)).toEqual({ ok: true, available: false, unitId: fx.UNIT });
  });
  it('episodeId: bad format -> INVALID_INPUT; another unit or unknown -> INVALID_INPUT / NOT_FOUND; the episodes channel lists it', async () => {
    await call('repair-timeline:get', fx.UNIT);
    expect(await call('repair-timeline:get', fx.UNIT, { episodeId: 'bad' })).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'episodeId' });
    expect(await call('repair-timeline:get', fx.UNIT, { episodeId: 'OTHER:202611261545' })).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'episodeId' });
    expect(await call('repair-timeline:get', fx.UNIT, { episodeId: fx.UNIT + ':202001010000' })).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    const eps = await call('repair-timeline:episodes', fx.UNIT);
    expect(eps).toEqual({ ok: true, episodes: [{ episodeId: '320170:202611261545', openedAt: Date.parse('2026-11-26T15:45:50.489Z'), closedAt: null, count: 6 }] });
  });
});

describe('§17 validation', () => {
  it('unitId: required string, trimmed, 1-32 chars, [A-Za-z0-9_-]', async () => {
    for (const bad of [undefined, null, 5, '', '   ', 'a b', 'x'.repeat(33), 'u/1']) {
      for (const ch of CHANNELS) expect(await call(ch, bad, 'rt_0123456789abcdef', 'x'), ch + ' ' + String(bad)).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'unitId' });
    }
  });
  it('eventId: /^rt_[0-9a-f]{16}$/ and owned by the unit', async () => {
    const p = await call('repair-timeline:get', fx.UNIT);
    const id = p.events[0].id;
    expect(await call('repair-timeline:hide-event', fx.UNIT, 'rt_XYZ')).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'eventId' });
    expect(await call('repair-timeline:hide-event', fx.UNIT, 'rt_0123456789abcdef')).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    expect(await call('repair-timeline:hide-event', 'OTHER1', id)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });
  it('text: string, newlines -> spaces, 1-300 chars; entryText must start with "MM/DD - " and be <= 600', async () => {
    const id = (await call('repair-timeline:get', fx.UNIT)).events[0].id;
    expect(await call('repair-timeline:edit-event', fx.UNIT, id, '   ')).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'text' });
    expect(await call('repair-timeline:edit-event', fx.UNIT, id, 'x'.repeat(301))).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'text' });
    expect(await call('repair-timeline:edit-event', fx.UNIT, id, 42)).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'text' });
    expect(await call('repair-timeline:edit-event', fx.UNIT, id, 'line one\nline two')).toEqual({ ok: true, headline: 'line one line two' });
    for (const bad of ['no date', '11/28 no dash', '11/28 - ' + 'x'.repeat(600), 7]) {
      expect(await call('repair-timeline:note-manual', fx.UNIT, bad)).toEqual({ ok: false, code: 'INVALID_INPUT', field: 'entryText' });
    }
  });
});

describe('hide / edit / note-manual', () => {
  it('hide and edit persist across a reopened database', async () => {
    const p = await call('repair-timeline:get', fx.UNIT);
    const [a, b] = p.events;
    expect(await call('repair-timeline:hide-event', fx.UNIT, a.id)).toEqual({ ok: true });
    expect(await call('repair-timeline:edit-event', fx.UNIT, b.id, 'Reworded by me')).toEqual({ ok: true, headline: 'Reworded by me' });
    engine.close();
    rtSchema._resetForTests();
    S._resetForTests();
    now += 60e3;
    const q = await call('repair-timeline:get', fx.UNIT, { limit: 50 });
    expect(q.events.some((e) => e.id === a.id)).toBe(false);
    const eb = q.events.find((e) => e.id === b.id);
    expect(eb.headline).toBe('Reworded by me');
    expect(eb.originalHeadline).toBe(b.headline);
    expect(q.rev).toBeGreaterThan(p.rev);
  });
  it('note-manual writes rt_manual_meta with the OS alias, rebuilds, and pushes notes:updated { unitId, rt: { rev } }', async () => {
    await call('repair-timeline:get', fx.UNIT);
    const ns = store.load('notesStore', {});
    ns[fx.UNIT].manualEntries.push('11/29 - Called Uptime for tow ETA');
    store.save('notesStore', ns);
    now += 5 * 60e3;
    expect(await call('repair-timeline:note-manual', fx.UNIT, '11/29 - Called Uptime for tow ETA')).toEqual({ ok: true });
    const meta = S.manualMetaOf(fx.UNIT);
    expect(meta).toEqual([{ unitId: fx.UNIT, episodeId: '320170:202611261545', mmdd: '11/29', sig: 'called uptime for tow eta', at: now, author: 'tester', createdAt: now }]);
    expect(pushes.length).toBe(1);
    expect(pushes[0].unitId).toBe(fx.UNIT);
    expect(pushes[0].rt.rev).toBe(S.getUnitState(fx.UNIT).rev);
    const p = await call('repair-timeline:get', fx.UNIT);
    const m = p.events.find((e) => e.kind === 'manual');
    expect(m).toMatchObject({ atPrecision: 'minute', at: now, sourceLabel: 'Manual \u00b7 Amazon', entry: '11/29 - Called Uptime for tow ETA' });
    expect(JSON.stringify(p)).not.toMatch(/tester/);
  });
});
