// tests/rt-store.test.js — repair-timeline schema, config and DAO (design §6.1, §6.3, §17; plan item 5).
process.env.TZ = 'America/New_York';
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { createRequire } from 'module';
import { freshDb, engine, rtSchema, rtStore as S, apSchema, insertLedger } from './helpers/rt-env.js';
const require = createRequire(import.meta.url);
const config = require('../src/repair-timeline/config');

const NOW = Date.parse('2026-11-30T01:30:00Z');
const DAY = 86400000;
const ev = (over) => Object.assign({
  unitId: 'U1', episodeId: 'U1:202611260000', kind: 'dealer_replied', at: NOW - DAY, atPrecision: 'minute', sortAt: NOW - DAY,
  source: 'decisiv', sourceRef: 'dn:abc', verification: 'Reported', owner: 'dealer', actorSide: 'theirs',
  headline: 'Dealer replied', context: 'Waiting on parts', contextMethod: 'clip', evidence: { confirmations: [] }, span: null,
  prevValue: null, newValue: null, conflict: null, templateV: 1,
}, over || {});

afterAll(() => { try { engine.close(); } catch (_) {} });
beforeEach(() => { freshDb('store'); });

describe('schema', () => {
  it('creates the six rt_* tables, the indexes and the schema version; ensureSchema is idempotent', () => {
    expect(rtSchema.ensureSchema()).toBe(true);
    expect(rtSchema.ensureSchema()).toBe(true);
    const names = engine.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name LIKE '%rt\\_%' ESCAPE '\\'").all().map((r) => r.name);
    for (const t of ['rt_meta', 'rt_episode', 'rt_event', 'rt_unit_state', 'rt_manual_meta', 'rt_geocode',
      'ix_rt_episode_unit', 'ux_rt_event_ref', 'ix_rt_event_list', 'ix_rt_manual_meta_unit']) expect(names).toContain(t);
    expect(S.ready()).toBe(true);
    expect(S.getMeta('schema_version')).toBe(String(rtSchema.SCHEMA_VERSION));
  });
  it('autopilot defects item 4: the additive migration adds rt_unit_state.journey_json once (idempotent) and the DAO round-trips it', () => {
    expect(rtSchema.MIGRATED_COLUMNS_BY_TABLE).toEqual({ rt_unit_state: [['journey_json', 'TEXT']] });
    expect(rtSchema.ensureSchema()).toBe(true);
    rtSchema._migrate();
    rtSchema._resetForTests();
    expect(rtSchema.ensureSchema()).toBe(true);
    const cols = engine.prepare('PRAGMA table_info(rt_unit_state)').all().map((r) => r.name);
    expect(cols.filter((c) => c === 'journey_json')).toHaveLength(1);
    S.setJourneyState('U9', { episodeId: 'U9:1', members: [] }, NOW);
    expect(S.getUnitState('U9')).toMatchObject({ rev: 0, journey: { episodeId: 'U9:1', members: [] }, location: null });
  });
  it('alters no existing table (ap_* / ri_* / kv columns unchanged)', () => {
    apSchema.ensureSchema();
    const q = "SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'rt\\_%' ESCAPE '\\' AND name NOT LIKE 'ix_rt%' AND name NOT LIKE 'ux_rt%' AND name NOT LIKE 'sqlite_autoindex_rt%' ORDER BY name";
    const before = engine.prepare(q).all();
    rtSchema._resetForTests();
    S._resetForTests();
    expect(S.ready()).toBe(true);
    const after = engine.prepare(q).all();
    expect(after).toEqual(before);
  });
});

describe('config (§17)', () => {
  it('defaults, valid overrides, and out-of-range values falling back with one warn per value', () => {
    config._resetForTests();
    const warns = [];
    const logger = { warn: (m) => warns.push(m) };
    expect(config.resolve(undefined, { logger })).toEqual({ enabled: true, ai: { enabled: true, dailyMax: 60 }, noteWatch: { enabled: true, maxUnits: 40 },
      location: { enabled: true, aperiaFallback: true, staleHours: 24, yardRadiusMi: 0.5 } });
    const r = config.resolve({ enabled: false, ai: { dailyMax: 501 }, noteWatch: { maxUnits: 80 }, location: { yardRadiusMi: 0.05, staleHours: 12 } }, { logger });
    expect(r.enabled).toBe(false);
    expect(r.ai.dailyMax).toBe(60);
    expect(r.noteWatch.maxUnits).toBe(80);
    expect(r.location.yardRadiusMi).toBe(0.5);
    expect(r.location.staleHours).toBe(12);
    config.resolve({ ai: { dailyMax: 'x' }, location: { yardRadiusMi: 99 } }, { logger });
    expect(warns.length).toBe(2);
  });
});

describe('upsertEvent (§6.3)', () => {
  it('is idempotent: the same event twice writes one row and reports no change the second time', () => {
    S.ready();
    const a = S.upsertEvent(ev(), NOW);
    const b = S.upsertEvent(ev(), NOW + 1000);
    expect(a).toMatchObject({ inserted: true, changed: true });
    expect(b).toMatchObject({ inserted: false, changed: false });
    expect(engine.prepare('SELECT COUNT(*) AS n FROM rt_event').get().n).toBe(1);
    expect(a.eventId).toMatch(/^rt_[0-9a-f]{16}$/);
    expect(S.getEvent(a.eventId).updatedAt).toBe(NOW);
  });
  it('unique (unit, source, ref): a newer value never rewrites headline / at / prev / new; template_v increase does', () => {
    S.ready();
    const { eventId } = S.upsertEvent(ev({ kind: 'etr_revised', headline: 'ETR revised \u2192 11/26', newValue: '2026-11-26' }), NOW);
    S.upsertEvent(ev({ kind: 'etr_revised', headline: 'ETR revised \u2192 11/30', newValue: '2026-11-30', at: NOW }), NOW + 1);
    expect(S.getEvent(eventId)).toMatchObject({ headline: 'ETR revised \u2192 11/26', newValue: '2026-11-26', at: NOW - DAY });
    S.upsertEvent(ev({ kind: 'etr_revised', headline: 'ETR revised to 11/26', newValue: '2026-11-26', templateV: 2 }), NOW + 2);
    expect(S.getEvent(eventId)).toMatchObject({ headline: 'ETR revised to 11/26', templateV: 2 });
    expect(() => engine.prepare(`INSERT INTO rt_event (event_id, unit_id, episode_id, kind, at, at_precision, sort_at, source, source_ref, verification,
      owner, actor_side, headline, template_v, first_seen_at, updated_at) VALUES ('rt_x', 'U1', 'e', 'k', 1, 'date', 1, 'decisiv', 'dn:abc', 'R', '', 'theirs', 'h', 1, 1, 1)`).run()).toThrow();
  });
  it('updates span / confirmations / sort_at, keeps stored evidence text, upgrades context only to ai', () => {
    S.ready();
    const { eventId } = S.upsertEvent(ev({ evidence: { confirmations: [], text: 'kept' } }), NOW);
    S.upsertEvent(ev({ evidence: { confirmations: [{ at: NOW, source: 'decisiv' }] }, context: 'other', contextMethod: 'clip',
      span: { since: NOW - DAY, lastConfirmedAt: NOW, count: 2, endedAt: null } }), NOW + 1);
    let e = S.getEvent(eventId);
    expect(e.evidence).toMatchObject({ text: 'kept', confirmations: [{ at: NOW, source: 'decisiv' }] });
    expect(e.context).toBe('Waiting on parts');
    expect(e.sortAt).toBe(NOW);
    S.upsertEvent(ev({ context: 'AI condensed.', contextMethod: 'ai' }), NOW + 2);
    e = S.getEvent(eventId);
    expect(e).toMatchObject({ context: 'AI condensed.', contextMethod: 'ai' });
  });
  it('manual date -> minute upgrade only for source manual from rt_manual_meta', () => {
    S.ready();
    const man = ev({ kind: 'manual', source: 'manual', sourceRef: 'man:U1:202611260000:1128:abc', atPrecision: 'date', at: NOW - DAY });
    const { eventId } = S.upsertEvent(man, NOW);
    S.upsertEvent(Object.assign({}, man, { at: NOW - DAY + 3600e3, atPrecision: 'minute' }), NOW + 1);
    expect(S.getEvent(eventId).atPrecision).toBe('date');
    S.upsertEvent(Object.assign({}, man, { at: NOW - DAY + 3600e3, atPrecision: 'minute', metaTime: true }), NOW + 2);
    expect(S.getEvent(eventId)).toMatchObject({ atPrecision: 'minute', at: NOW - DAY + 3600e3 });
    const dec = ev({ sourceRef: 'dn:zzz', atPrecision: 'date' });
    const d = S.upsertEvent(dec, NOW).eventId;
    S.upsertEvent(Object.assign({}, dec, { atPrecision: 'minute', at: NOW, metaTime: true }), NOW + 3);
    expect(S.getEvent(d).atPrecision).toBe('date');
  });
  it('hidden is never reset to 0 and user_headline survives a rebuild', () => {
    S.ready();
    const { eventId } = S.upsertEvent(ev(), NOW);
    expect(S.setHidden(eventId, NOW)).toBe(true);
    expect(S.setHidden(eventId, NOW)).toBe(false);
    S.setUserHeadline(eventId, 'My wording', NOW);
    S.upsertEvent(ev({ evidence: { confirmations: [{ at: NOW, source: 'relay' }] } }), NOW + 5);
    const e = S.getEvent(eventId);
    expect(e.hidden).toBe(1);
    expect(e.userHeadline).toBe('My wording');
    expect(S.listEvents('U1', 'U1:202611260000', {})).toEqual([]);
    expect(S.countEvents('U1', 'U1:202611260000')).toBe(0);
  });
});

describe('episodes, unit state, manual meta', () => {
  it('upsertEpisode inserts then only changes on close / reopen', () => {
    S.ready();
    const ep = { episodeId: 'U1:202611260000', unitId: 'U1', openedAt: NOW - 3 * DAY, openedBasis: 'wr_created', closedAt: null, closedBasis: null, reopenCount: 0 };
    expect(S.upsertEpisode(ep, NOW)).toBe(true);
    expect(S.upsertEpisode(ep, NOW)).toBe(false);
    expect(S.upsertEpisode(Object.assign({}, ep, { closedAt: NOW, closedBasis: 'observed_active' }), NOW)).toBe(true);
    expect(S.episodesOf('U1')[0]).toMatchObject({ closedAt: NOW, closedBasis: 'observed_active' });
  });
  it('putUnitState bumps rev only on request; manual meta keeps the first row', () => {
    S.ready();
    expect(S.putUnitState('U1', { inputsFp: 'a', statusJson: '{}', bump: true }, NOW)).toBe(1);
    expect(S.putUnitState('U1', { inputsFp: 'b', statusJson: '{}', bump: false }, NOW)).toBe(1);
    expect(S.bumpRev('U1', NOW)).toBe(2);
    expect(S.noteManualMeta({ unitId: 'U1', episodeId: 'e', mmdd: '11/28', sig: 's', at: 5, author: 'alias' }, NOW)).toBe(true);
    expect(S.noteManualMeta({ unitId: 'U1', episodeId: 'e', mmdd: '11/28', sig: 's', at: 9, author: 'other' }, NOW + 1)).toBe(false);
    expect(S.manualMetaOf('U1')).toEqual([{ unitId: 'U1', episodeId: 'e', mmdd: '11/28', sig: 's', at: 5, author: 'alias', createdAt: NOW }]);
    expect(S.maxManualMetaCreated('U1')).toBe(NOW);
  });
});

describe('read-only Autopilot tables', () => {
  it('missing ap_* tables read as empty (commitments null = parser fallback)', () => {
    S.ready();
    expect(S.ledgerRows('U1', 0)).toEqual([]);
    expect(S.commitmentRows('U1', 0)).toBe(null);
    expect(S.currentApCase('U1')).toBe(null);
  });
  it('ledger rows are status sent only; commitments skip due-less and pending_ai rows', () => {
    S.ready();
    apSchema.ensureSchema();
    insertLedger({ ledger_id: 'fl_1', unit_id: 'U1', episode_key: 'k', channel: 'decisiv', what: 'asks', fp: 'f', keys_json: '["ETR"]', status: 'sent', source: 'thread', at: NOW, updated_at: NOW });
    insertLedger({ ledger_id: 'fl_2', unit_id: 'U1', episode_key: 'k', channel: 'decisiv', what: 'asks', fp: 'f', keys_json: '["ETR"]', status: 'pending', source: 'write_gate', at: NOW, updated_at: NOW });
    const ins = engine.prepare(`INSERT INTO ap_fu_commitment (msg_key, unit_id, episode_key, side, source, at, due_at, kind, text, via, ai_tried, created_at)
      VALUES (?, 'U1', 'k', 'oem', 'decisiv', ?, ?, 'follow_up', 't', ?, 0, ?)`);
    ins.run('a', NOW, NOW + DAY, 'parser', NOW);
    ins.run('b', NOW, null, 'pending_ai', NOW);
    ins.run('c', NOW, NOW + DAY, 'pending_ai', NOW);
    expect(S.ledgerRows('U1', 0).map((r) => r.ledger_id)).toEqual(['fl_1']);
    expect(S.commitmentRows('U1', 0).map((r) => r.msg_key)).toEqual(['a']);
  });
});

describe('retention (§6.1)', () => {
  it('drops events and episodes closed > 365 days ago, caps a unit at 400 events, drops old geocode cells', () => {
    S.ready();
    const old = { episodeId: 'U1:202501010000', unitId: 'U1', openedAt: NOW - 400 * DAY, openedBasis: 'wr_created', closedAt: NOW - 380 * DAY, closedBasis: 'observed_active', reopenCount: 0 };
    const mid = { episodeId: 'U1:202601010000', unitId: 'U1', openedAt: NOW - 200 * DAY, openedBasis: 'wr_created', closedAt: NOW - 100 * DAY, closedBasis: 'observed_active', reopenCount: 0 };
    const cur = { episodeId: 'U1:202611260000', unitId: 'U1', openedAt: NOW - 3 * DAY, openedBasis: 'wr_created', closedAt: null, closedBasis: null, reopenCount: 0 };
    for (const e of [old, mid, cur]) S.upsertEpisode(e, NOW);
    S.tx(() => {
      for (let i = 0; i < 3; i++) S.upsertEvent(ev({ episodeId: old.episodeId, sourceRef: 'o' + i, at: old.openedAt + i, sortAt: old.openedAt + i }), NOW);
      for (let i = 0; i < 420; i++) S.upsertEvent(ev({ episodeId: mid.episodeId, sourceRef: 'm' + i, at: mid.openedAt + i, sortAt: mid.openedAt + i }), NOW);
      for (let i = 0; i < 5; i++) S.upsertEvent(ev({ episodeId: cur.episodeId, sourceRef: 'c' + i, at: cur.openedAt + i, sortAt: cur.openedAt + i }), NOW);
    });
    engine.prepare("INSERT INTO rt_geocode (cell, city, state, at) VALUES ('1,1', 'A', 'PA', ?), ('2,2', 'B', 'PA', ?)").run(NOW - 40 * DAY, NOW - DAY);
    const r = S.retention(NOW);
    expect(r.episodes).toBe(1);
    expect(r.geocode).toBe(1);
    expect(S.episodesOf('U1').map((e) => e.episodeId)).toEqual([cur.episodeId, mid.episodeId]);
    const n = engine.prepare("SELECT COUNT(*) AS n FROM rt_event WHERE unit_id = 'U1'").get().n;
    expect(n).toBe(400);
    expect(S.countEvents('U1', cur.episodeId)).toBe(5);
  });
});
