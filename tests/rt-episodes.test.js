// tests/rt-episodes.test.js — episodes (design §14, D7, D8, D27, MF-10; plan item 6).
process.env.TZ = 'America/New_York';
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import * as u39582 from './fixtures/repair-timeline/u39582.js';
import * as u39351 from './fixtures/repair-timeline/u39351.js';
import * as u320170 from './fixtures/repair-timeline/u320170.js';
const require = createRequire(import.meta.url);
const EP = require('../src/repair-timeline/episodes');

const H = 3600e3;
const D = 24 * H;
const NOW = Date.parse('2026-11-30T01:30:00Z');
const plan = (fx, extra) => EP.plan(Object.assign({ unitId: fx.UNIT, row: fx.row(), isDown: true, episodes: [], apCase: fx.apCase()[0], now: NOW }, extra || {}));

describe('episode start (live checks)', () => {
  it('39582 -> 09/23 18:06Z basis ap_case', () => {
    const p = plan(u39582);
    expect(p.action).toBe('open');
    expect(new Date(p.episode.openedAt).toISOString().slice(0, 16)).toBe('2026-09-23T18:06');
    expect(p.episode.openedBasis).toBe('ap_case');
    expect(p.episode.episodeId).toBe('39582:202609231806');
  });
  it('39351 -> 10/20 00:06Z basis ap_case', () => {
    const p = plan(u39351);
    expect(new Date(p.episode.openedAt).toISOString().slice(0, 16)).toBe('2026-10-20T00:06');
    expect(p.episode.openedBasis).toBe('ap_case');
  });
  it('320170 -> 11/26 15:45:50Z basis wr_created (stale ap_case for the Amerit WR ignored)', () => {
    const p = plan(u320170);
    expect(new Date(p.episode.openedAt).toISOString()).toBe('2026-11-26T15:45:50.489Z');
    expect(p.episode.openedBasis).toBe('wr_created');
    expect(p.events).toEqual([{ kind: 'lifecycle_oos', at: p.episode.openedAt, sourceRef: 'oos:' + p.episode.episodeId }]);
  });
  it('no ap_case and no WR created -> observed now', () => {
    const p = EP.plan({ unitId: 'U1', row: { equipmentId: 'U1' }, isDown: true, episodes: [], apCase: null, now: NOW });
    expect(p.episode).toMatchObject({ openedAt: NOW, openedBasis: 'observed' });
  });
});

describe('MF-10 wo_ids_json', () => {
  it('object shape {primary, secondary:[...]} : every string value counts, arrays included', () => {
    expect(EP.woIdsOf('{"primary":"a","secondary":["b","c"],"ids":["d"]}')).toEqual(['a', 'b', 'c', 'd']);
    const row = { workRequestId: 'c', created: new Date(NOW - 10 * D).toISOString() };
    expect(EP.isCurrentCase({ wo_ids_json: '{"primary":"a","secondary":["b","c"]}', episode_opened_at: NOW - 30 * D }, row)).toBe(true);
  });
  it('malformed JSON -> not current (even when the open time is close)', () => {
    const row = { workRequestId: 'c', created: new Date(NOW - D).toISOString() };
    expect(EP.woIdsOf('{bad')).toBe(null);
    expect(EP.isCurrentCase({ wo_ids_json: '{bad', episode_opened_at: NOW - D, down_since: NOW - D }, row)).toBe(false);
  });
  it('a case opened within 2 days before the WR created is current even without the id', () => {
    const row = { workRequestId: 'x', created: new Date(NOW - D).toISOString() };
    expect(EP.isCurrentCase({ wo_ids_json: '{"primary":"y"}', episode_opened_at: NOW - 2.5 * D }, row)).toBe(true);
    expect(EP.isCurrentCase({ wo_ids_json: '{"primary":"y"}', episode_opened_at: NOW - 3.5 * D }, row)).toBe(false);
  });
});

describe('open / join / close / blip', () => {
  const open = { episodeId: 'U1:202611200000', unitId: 'U1', openedAt: NOW - 10 * D, openedBasis: 'wr_created', closedAt: null, closedBasis: null, reopenCount: 0 };
  it('a second WR while down joins the open episode; an older secondary WR never moves the start', () => {
    const row = { equipmentId: 'U1', created: new Date(NOW - D).toISOString(), _secondaryWRs: [{ id: 'old', created: new Date(NOW - 40 * D).toISOString() }] };
    const p = EP.plan({ unitId: 'U1', row, isDown: true, episodes: [open], apCase: null, now: NOW });
    expect(p).toMatchObject({ action: 'none', episode: open, events: [] });
    const fresh = EP.plan({ unitId: 'U1', row, isDown: true, episodes: [], apCase: null, now: NOW });
    expect(fresh.episode.openedAt).toBe(NOW - D);
  });
  it('close on Active with a lifecycle_active event', () => {
    const p = EP.plan({ unitId: 'U1', row: {}, isDown: false, episodes: [open], apCase: null, now: NOW });
    expect(p.action).toBe('close');
    expect(p.episode).toMatchObject({ closedAt: NOW, closedBasis: 'observed_active' });
    expect(p.events[0]).toMatchObject({ kind: 'lifecycle_active', days: 10 });
  });
  it('down again within 12 h reopens the same episode with a blip; after 12 h a new episode starting no earlier than the close', () => {
    const closed = Object.assign({}, open, { closedAt: NOW - 6 * H, closedBasis: 'observed_active' });
    const p = EP.plan({ unitId: 'U1', row: {}, isDown: true, episodes: [closed], apCase: null, now: NOW });
    expect(p).toMatchObject({ action: 'reopen', blip: true });
    expect(p.episode).toMatchObject({ episodeId: open.episodeId, closedAt: null, reopenCount: 1 });
    expect(p.events[0].kind).toBe('lifecycle_blip');
    const old = Object.assign({}, open, { closedAt: NOW - 13 * H, closedBasis: 'observed_active' });
    const q = EP.plan({ unitId: 'U1', row: { created: new Date(NOW - 20 * D).toISOString() }, isDown: true, episodes: [old], apCase: null, now: NOW });
    expect(q.action).toBe('open');
    expect(q.episode.openedAt).toBe(NOW - 13 * H);
    expect(q.episode.episodeId).not.toBe(open.episodeId);
  });
  it('currentEpisode: the open one, else one closed < 24 h ago, else null', () => {
    expect(EP.currentEpisode([open], NOW)).toBe(open);
    const c1 = Object.assign({}, open, { closedAt: NOW - 2 * H });
    expect(EP.currentEpisode([c1], NOW)).toBe(c1);
    expect(EP.currentEpisode([Object.assign({}, open, { closedAt: NOW - 30 * H })], NOW)).toBe(null);
  });
});
