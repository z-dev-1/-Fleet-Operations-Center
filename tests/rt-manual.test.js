// tests/rt-manual.test.js — manual entries in structured mode (design §6.3, §15.5, §21, MF-7; plan item 8).
// The legacy notes IPC (src/ipc/notes.js, unchanged) and repair-history.archiveAndClearTimeline run for
// real against the temp store; electron is a stub that captures the handlers.
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtStore as S } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const handlers = {};
{
  const resolved = require.resolve('electron');
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } } } };
}
const store = require('../src/store');
const { registerNotesIPC } = require('../src/ipc/notes');
const repairHistory = require('../src/orcha/repair-history');
const B = require('../src/repair-timeline/build');
registerNotesIPC();

const H = 3600e3;
const D = 24 * H;
const T0 = Date.parse('2026-11-28T15:00:00Z');
const UNIT = 'M1';
const down = (over) => Object.assign({ equipmentId: UNIT, lifecycleState: 'Unavailable', workRequestId: 'wr-a', created: new Date(T0 - 3 * D).toISOString(),
  vendor: 'Amerit', fullConversation: 'Conversation', asistNotes: '', offsiteFacts: { facts: [], events: [] }, relayFacts: { facts: [], events: [] } }, over || {});
const active = (over) => down(Object.assign({ lifecycleState: 'Available' }, over || {}));
const call = (ch, ...args) => handlers[ch]({}, ...args);
const build = (row, now, extra) => B.buildUnit(row, Object.assign({ now, stores: { notesStore: store.load('notesStore', {}) } }, extra || {}));
const manualOf = (episodeId) => S.eventsOfEpisode(UNIT, episodeId).filter((e) => e.source === 'manual');
const visible = (episodeId) => manualOf(episodeId).filter((e) => !e.hidden).map((e) => e.headline);
const epNow = () => S.episodesOf(UNIT)[0];

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => {
  freshDb('man');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  store.save('fleetData', { rows: [down()] });
  store.save('notesStore', {});
});
afterEach(() => { vi.useRealTimers(); });

describe('identity', () => {
  it('the same text on two dates gives two manual events', async () => {
    await call('notes:add-timeline', UNIT, '11/27 - Called dealer, no answer');
    await call('notes:add-timeline', UNIT, '11/28 - Called dealer, no answer');
    build(down(), T0);
    const m = manualOf(epNow().episodeId);
    expect(m.length).toBe(2);
    expect(new Set(m.map((e) => e.sourceRef)).size).toBe(2);
    expect(m.every((e) => e.atPrecision === 'date' && e.verification === 'Manual')).toBe(true);
  });
  it('the same text typed in a new episode lands in the new episode; the old one keeps its own', async () => {
    await call('notes:add-timeline', UNIT, '11/27 - Tow booked');
    build(down(), T0);
    const ep1 = epNow().episodeId;
    build(active(), T0 + H);
    vi.setSystemTime(T0 + H + 60e3);
    repairHistory.archiveAndClearTimeline(UNIT);
    vi.setSystemTime(T0 + 2 * D);
    await call('notes:add-timeline', UNIT, '11/27 - Tow booked');
    build(down({ workRequestId: 'wr-b', created: new Date(T0 + 2 * D - H).toISOString() }), T0 + 2 * D);
    const ep2 = epNow().episodeId;
    expect(ep2).not.toBe(ep1);
    expect(visible(ep1)).toEqual(['Tow booked']);
    expect(visible(ep2)).toEqual(['Tow booked']);
    expect(manualOf(ep1)[0].sourceRef).not.toBe(manualOf(ep2)[0].sourceRef);
  });
});

describe('hide / edit through the legacy IPC (notesStore stays the source of truth)', () => {
  it('MF-7: hiding one of two same-text entries hides BOTH (notes.js removes every same-signature entry; unchanged legacy behaviour)', async () => {
    await call('notes:add-timeline', UNIT, '11/27 - Same text');
    await call('notes:add-timeline', UNIT, '11/28 - Same text');
    build(down(), T0);
    await call('notes:hide-timeline-entry', UNIT, '11/28 - Same text');
    expect(store.load('notesStore', {})[UNIT].manualEntries).toEqual([]);
    build(down(), T0 + 60e3);
    const m = manualOf(epNow().episodeId);
    expect(m.length).toBe(2);
    expect(m.every((e) => e.hidden === 1)).toBe(true);
  });
  it('an edit hides the old event and the new text arrives as its own manual event', async () => {
    await call('notes:add-timeline', UNIT, '11/27 - Original wording');
    build(down(), T0);
    await call('notes:edit-timeline-entry', UNIT, '11/27 - Original wording', '11/27 - Better wording');
    build(down(), T0 + 60e3);
    expect(visible(epNow().episodeId)).toEqual(['Better wording']);
  });
});

describe('return to service and blips', () => {
  it('archive then build: the closed episode keeps its manual events visible', async () => {
    await call('notes:add-timeline', UNIT, '11/27 - Kept entry');
    build(down(), T0);
    const ep = epNow().episodeId;
    repairHistory.archiveAndClearTimeline(UNIT);
    build(active(), T0 + H);
    expect(epNow().closedAt).toBe(T0 + H);
    expect(visible(ep)).toEqual(['Kept entry']);
  });
  it('build then archive: the closed episode keeps its manual events visible', async () => {
    await call('notes:add-timeline', UNIT, '11/27 - Kept entry');
    build(down(), T0);
    const ep = epNow().episodeId;
    build(active(), T0 + H);
    repairHistory.archiveAndClearTimeline(UNIT);
    build(active(), T0 + 2 * H, { force: true });
    expect(visible(ep)).toEqual(['Kept entry']);
  });
  it('a blip reopen after the archive hides nothing from before the reset; a legacy hide of an entry added after the reset still hides it', async () => {
    await call('notes:add-timeline', UNIT, '11/27 - Before reset');
    build(down(), T0);
    const ep = epNow().episodeId;
    build(active(), T0 + H);
    vi.setSystemTime(T0 + H + 60e3);
    repairHistory.archiveAndClearTimeline(UNIT);
    build(down(), T0 + 3 * H);
    expect(epNow()).toMatchObject({ episodeId: ep, closedAt: null, reopenCount: 1 });
    build(down(), T0 + 4 * H, { force: true });
    expect(visible(ep)).toEqual(['Before reset']);
    vi.setSystemTime(T0 + 5 * H);
    await call('notes:add-timeline', UNIT, '11/28 - After reset');
    build(down(), T0 + 5 * H);
    expect(visible(ep).sort()).toEqual(['After reset', 'Before reset']);
    await call('notes:hide-timeline-entry', UNIT, '11/28 - After reset');
    build(down(), T0 + 6 * H);
    expect(visible(ep)).toEqual(['Before reset']);
    expect(S.eventsOfEpisode(UNIT, ep).some((e) => e.kind === 'lifecycle_blip')).toBe(true);
  });
});

describe('time and author race (§15.5)', () => {
  it('a build before rtNoteManual creates a date-only event; the next build after the meta write upgrades it to minute precision (no second event)', async () => {
    await call('notes:add-timeline', UNIT, '11/28 - Spoke with service manager');
    build(down(), T0);
    const ep = epNow().episodeId;
    let m = manualOf(ep);
    expect(m.length).toBe(1);
    expect(m[0].atPrecision).toBe('date');
    S.tx(() => S.noteManualMeta({ unitId: UNIT, episodeId: ep, mmdd: '11/28', sig: 'spoke with service manager', at: T0 + 5 * 60e3, author: 'alias' }, T0 + 6 * 60e3));
    const r = build(down(), T0 + 10 * 60e3);
    expect(r.changed).toBe(true);
    m = manualOf(ep);
    expect(m.length).toBe(1);
    expect(m[0]).toMatchObject({ atPrecision: 'minute', at: T0 + 5 * 60e3 });
    expect(JSON.stringify(m[0])).not.toMatch(/alias/);
  });
});
