'use strict';
/**
 * repair-timeline/store.js — the DAO for the rt_* tables (design §6.1, §6.3). The only file in
 * src/repair-timeline/ with SQL. Every write names an rt_ table; the ap_fu_ledger, ap_fu_commitment
 * and ap_case reads are SELECTs behind a sqlite_master check (missing table -> empty).
 *
 * Upsert rules (§6.3): a new (unit, source, ref) inserts; an existing one updates only span_json,
 * sort_at, evidence confirmations, updated_at, and context when the method upgrades to 'ai'.
 * headline / at / prev / new are rewritten only when template_v increases. The one exception is the
 * manual time upgrade (date -> minute, source 'manual', from rt_manual_meta). The build never sets
 * hidden back to 0 and never touches user_headline.
 */

const crypto = require('crypto');
const engine = require('../store/sqlite_engine');
const schema = require('./schema');

const DAY = 24 * 60 * 60 * 1000;
const BATCH = 500;

let _readyPath = null;
let _readyVal = false;

function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function eventIdOf(unitId, source, sourceRef) { return 'rt_' + sha1(unitId + '|' + source + '|' + sourceRef).slice(0, 16); }
function _json(v, dflt) {
  if (v == null || v === '') return dflt;
  try { return JSON.parse(v); } catch (_) { return dflt; }
}
function _str(v) { return v == null ? null : JSON.stringify(v); }

/** ready() -> true when the rt_* schema is usable (lazy, memoized per database path). */
function ready() {
  let p = null;
  try { p = engine._currentDbPath(); } catch (_) { p = null; }
  if (_readyPath === p && _readyVal) return true;
  _readyVal = !!schema.ensureSchema();
  _readyPath = p;
  return _readyVal;
}
function _resetForTests() { _readyPath = null; _readyVal = false; }

function tx(fn) { return engine.tx(fn); }

function tableExists(name) {
  try { return !!engine.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name); } catch (_) { return false; }
}

// ── rt_meta ────────────────────────────────────────────────────────────────
function getMeta(key) {
  const r = engine.prepare('SELECT value FROM rt_meta WHERE key = ?').get(key);
  return r ? r.value : null;
}
function setMeta(key, value) {
  engine.prepare('INSERT INTO rt_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// ── rt_episode ─────────────────────────────────────────────────────────────
function _ep(r) {
  return r ? {
    episodeId: r.episode_id, unitId: r.unit_id, openedAt: r.opened_at, openedBasis: r.opened_basis,
    closedAt: r.closed_at == null ? null : r.closed_at, closedBasis: r.closed_basis || null, reopenCount: r.reopen_count,
    createdAt: r.created_at, updatedAt: r.updated_at,
  } : null;
}
function episodesOf(unitId) {
  return engine.prepare('SELECT * FROM rt_episode WHERE unit_id = ? ORDER BY opened_at DESC').all(unitId).map(_ep);
}
function getEpisode(episodeId) { return _ep(engine.prepare('SELECT * FROM rt_episode WHERE episode_id = ?').get(episodeId)); }
/** upsertEpisode(ep, now) -> true when a row was inserted or changed. */
function upsertEpisode(ep, now) {
  const ex = getEpisode(ep.episodeId);
  if (!ex) {
    engine.prepare(`INSERT INTO rt_episode (episode_id, unit_id, opened_at, opened_basis, closed_at, closed_basis, reopen_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(ep.episodeId, ep.unitId, ep.openedAt, ep.openedBasis, ep.closedAt == null ? null : ep.closedAt,
      ep.closedBasis || null, ep.reopenCount || 0, now, now);
    return true;
  }
  const same = ex.closedAt === (ep.closedAt == null ? null : ep.closedAt) && (ex.closedBasis || null) === (ep.closedBasis || null)
    && ex.reopenCount === (ep.reopenCount || 0);
  if (same) return false;
  engine.prepare('UPDATE rt_episode SET closed_at = ?, closed_basis = ?, reopen_count = ?, updated_at = ? WHERE episode_id = ?')
    .run(ep.closedAt == null ? null : ep.closedAt, ep.closedBasis || null, ep.reopenCount || 0, now, ep.episodeId);
  return true;
}

// ── rt_event ───────────────────────────────────────────────────────────────
function _row(r) {
  if (!r) return null;
  return {
    eventId: r.event_id, unitId: r.unit_id, episodeId: r.episode_id, kind: r.kind, at: r.at, atPrecision: r.at_precision,
    sortAt: r.sort_at, source: r.source, sourceRef: r.source_ref, verification: r.verification, owner: r.owner,
    actorSide: r.actor_side, headline: r.headline, context: r.context, contextMethod: r.context_method,
    evidence: _json(r.evidence_json, {}), span: _json(r.span_json, null), prevValue: r.prev_value, newValue: r.new_value,
    conflict: _json(r.conflict_json, null), hidden: r.hidden ? 1 : 0, userHeadline: r.user_headline, userAt: r.user_at,
    templateV: r.template_v, firstSeenAt: r.first_seen_at, updatedAt: r.updated_at,
  };
}
function getEvent(eventId) { return _row(engine.prepare('SELECT * FROM rt_event WHERE event_id = ?').get(eventId)); }
function getEventByRef(unitId, source, sourceRef) {
  return _row(engine.prepare('SELECT * FROM rt_event WHERE unit_id = ? AND source = ? AND source_ref = ?').get(unitId, source, sourceRef));
}
/** All events of an episode (hidden included), oldest first. */
function eventsOfEpisode(unitId, episodeId) {
  return engine.prepare('SELECT * FROM rt_event WHERE unit_id = ? AND episode_id = ? ORDER BY sort_at ASC, event_id ASC').all(unitId, episodeId).map(_row);
}
/** listEvents(unit, episode, { offset, limit }) -> visible events, newest first. */
function listEvents(unitId, episodeId, opts) {
  const o = opts || {};
  const limit = Number.isInteger(o.limit) ? o.limit : 5;
  const offset = Number.isInteger(o.offset) ? o.offset : 0;
  return engine.prepare(`SELECT * FROM rt_event WHERE unit_id = ? AND episode_id = ? AND hidden = 0
    ORDER BY sort_at DESC, event_id DESC LIMIT ? OFFSET ?`).all(unitId, episodeId, limit, offset).map(_row);
}
function countEvents(unitId, episodeId) {
  const r = engine.prepare('SELECT COUNT(*) AS n FROM rt_event WHERE unit_id = ? AND episode_id = ? AND hidden = 0').get(unitId, episodeId);
  return r ? r.n : 0;
}

function _mergeEvidence(exEv, newEv) {
  const merged = Object.assign({}, newEv || {}, exEv || {});
  if (newEv && newEv.confirmations !== undefined) merged.confirmations = newEv.confirmations;
  return merged;
}

/**
 * upsertEvent(ev, now) -> { eventId, inserted, changed }.
 * ev: { unitId, episodeId, kind, at, atPrecision, sortAt, source, sourceRef, verification, owner, actorSide,
 *       headline, context, contextMethod, evidence, span, prevValue, newValue, conflict, templateV, metaTime }
 */
function upsertEvent(ev, now) {
  const eventId = eventIdOf(ev.unitId, ev.source, ev.sourceRef);
  const ex = getEventByRef(ev.unitId, ev.source, ev.sourceRef);
  const evidence = ev.evidence || {};
  if (!ex) {
    engine.prepare(`INSERT INTO rt_event (event_id, unit_id, episode_id, kind, at, at_precision, sort_at, source, source_ref,
      verification, owner, actor_side, headline, context, context_method, evidence_json, span_json, prev_value, new_value,
      conflict_json, hidden, template_v, first_seen_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`)
      .run(eventId, ev.unitId, ev.episodeId, ev.kind, ev.at, ev.atPrecision, ev.sortAt != null ? ev.sortAt : ev.at, ev.source, ev.sourceRef,
        ev.verification, ev.owner || '', ev.actorSide, ev.headline, ev.context || '', ev.contextMethod || 'template',
        JSON.stringify(evidence), _str(ev.span), ev.prevValue == null ? null : String(ev.prevValue), ev.newValue == null ? null : String(ev.newValue),
        _str(ev.conflict), ev.templateV || 1, now, now);
    return { eventId, inserted: true, changed: true };
  }
  const next = {
    at: ex.at, atPrecision: ex.atPrecision, headline: ex.headline, context: ex.context, contextMethod: ex.contextMethod,
    prevValue: ex.prevValue, newValue: ex.newValue, templateV: ex.templateV,
  };
  if ((ev.templateV || 1) > ex.templateV) {
    Object.assign(next, {
      at: ev.at, atPrecision: ev.atPrecision, headline: ev.headline, context: ev.context || '', contextMethod: ev.contextMethod || 'template',
      prevValue: ev.prevValue == null ? null : String(ev.prevValue), newValue: ev.newValue == null ? null : String(ev.newValue), templateV: ev.templateV,
    });
  }
  if (ev.contextMethod === 'ai' && ex.contextMethod !== 'ai') { next.context = ev.context || ''; next.contextMethod = 'ai'; }
  // Manual time upgrade: date -> minute only, source 'manual', only from rt_manual_meta.
  if (ev.source === 'manual' && ex.atPrecision === 'date' && ev.atPrecision === 'minute' && ev.metaTime === true) {
    next.at = ev.at; next.atPrecision = 'minute';
  }
  const span = ev.span == null ? null : ev.span;
  const sortAt = span && span.endedAt == null && span.lastConfirmedAt != null ? span.lastConfirmedAt : next.at;
  const evJson = JSON.stringify(_mergeEvidence(ex.evidence, evidence));
  const spanJson = _str(span);
  const changed = next.at !== ex.at || next.atPrecision !== ex.atPrecision || next.headline !== ex.headline
    || next.context !== ex.context || next.contextMethod !== ex.contextMethod || next.prevValue !== ex.prevValue
    || next.newValue !== ex.newValue || next.templateV !== ex.templateV || sortAt !== ex.sortAt
    || evJson !== JSON.stringify(ex.evidence) || spanJson !== _str(ex.span);
  if (!changed) return { eventId, inserted: false, changed: false };
  engine.prepare(`UPDATE rt_event SET at = ?, at_precision = ?, sort_at = ?, headline = ?, context = ?, context_method = ?,
    evidence_json = ?, span_json = ?, prev_value = ?, new_value = ?, template_v = ?, updated_at = ? WHERE event_id = ?`)
    .run(next.at, next.atPrecision, sortAt, next.headline, next.context, next.contextMethod, evJson, spanJson,
      next.prevValue, next.newValue, next.templateV, now, eventId);
  return { eventId, inserted: false, changed: true };
}

/** setHidden(eventId, now) -> true when the row went from visible to hidden. Never sets 0. */
function setHidden(eventId, now) {
  const r = engine.prepare('UPDATE rt_event SET hidden = 1, updated_at = ? WHERE event_id = ? AND hidden = 0').run(now, eventId);
  return !!(r && r.changes);
}
function setUserHeadline(eventId, text, now) {
  const r = engine.prepare('UPDATE rt_event SET user_headline = ?, user_at = ?, updated_at = ? WHERE event_id = ?').run(text, now, now, eventId);
  return !!(r && r.changes);
}

// ── rt_unit_state ──────────────────────────────────────────────────────────
function getUnitState(unitId) {
  const r = engine.prepare('SELECT * FROM rt_unit_state WHERE unit_id = ?').get(unitId);
  if (!r) return null;
  return {
    unitId: r.unit_id, rev: r.rev, inputsFp: r.inputs_fp, status: _json(r.status_json, null), statusJson: r.status_json,
    situation: _json(r.situation_json, null), location: _json(r.location_json, null), notewatch: _json(r.notewatch_json, null),
    journey: _json(r.journey_json, null),
    builtAt: r.built_at, updatedAt: r.updated_at,
  };
}
/** putUnitState(unitId, { inputsFp, statusJson, builtAt, bump }, now) -> the new rev. */
function putUnitState(unitId, s, now) {
  const ex = getUnitState(unitId);
  const rev = (ex ? ex.rev : 0) + (s.bump ? 1 : 0);
  if (!ex) {
    engine.prepare(`INSERT INTO rt_unit_state (unit_id, rev, inputs_fp, status_json, built_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(unitId, rev, s.inputsFp || null, s.statusJson == null ? null : s.statusJson, s.builtAt || now, now);
    return rev;
  }
  engine.prepare('UPDATE rt_unit_state SET rev = ?, inputs_fp = ?, status_json = ?, built_at = ?, updated_at = ? WHERE unit_id = ?')
    .run(rev, s.inputsFp || null, s.statusJson === undefined ? ex.statusJson : s.statusJson, s.builtAt || now, now, unitId);
  return rev;
}
// The location / note-watch / AI columns of rt_unit_state (FEAT-003). A unit that was never built
// gets a rev-0 row first; putUnitState never touches these columns.
function _ensureUnitRow(unitId, now) {
  engine.prepare('INSERT INTO rt_unit_state (unit_id, rev, updated_at) VALUES (?, 0, ?) ON CONFLICT(unit_id) DO NOTHING').run(unitId, now);
}
function setLocationState(unitId, obj, now) {
  _ensureUnitRow(unitId, now);
  engine.prepare('UPDATE rt_unit_state SET location_json = ?, updated_at = ? WHERE unit_id = ?').run(_str(obj), now, unitId);
}
function setNotewatchState(unitId, obj, now) {
  _ensureUnitRow(unitId, now);
  engine.prepare('UPDATE rt_unit_state SET notewatch_json = ?, updated_at = ? WHERE unit_id = ?').run(_str(obj), now, unitId);
}
function setSituationState(unitId, obj, now) {
  _ensureUnitRow(unitId, now);
  engine.prepare('UPDATE rt_unit_state SET situation_json = ?, updated_at = ? WHERE unit_id = ?').run(_str(obj), now, unitId);
}
/** setJourneyState(unitId, journey, now): the unit repair journey (journey.js; FIX-PLAN item 4). */
function setJourneyState(unitId, obj, now) {
  _ensureUnitRow(unitId, now);
  engine.prepare('UPDATE rt_unit_state SET journey_json = ?, updated_at = ? WHERE unit_id = ?').run(_str(obj), now, unitId);
}
/** setEventAiContext(eventId, text, now) -> true when the context changed (AI note condensation, §12). */
function setEventAiContext(eventId, text, now) {
  const r = engine.prepare("UPDATE rt_event SET context = ?, context_method = 'ai', updated_at = ? WHERE event_id = ? AND NOT (context = ? AND context_method = 'ai')")
    .run(text, now, eventId, text);
  return !!(r && r.changes);
}
/** Units with an open episode (the cycle builds them so a return to service closes it). */
function openEpisodeUnits() {
  return engine.prepare('SELECT DISTINCT unit_id FROM rt_episode WHERE closed_at IS NULL').all().map((r) => r.unit_id);
}

// ── rt_geocode (0.001 degree cells, 30-day cache) ──────────────────────────
function getGeocode(cell) {
  const r = engine.prepare('SELECT cell, city, state, at FROM rt_geocode WHERE cell = ?').get(cell);
  return r ? { cell: r.cell, city: r.city || '', state: r.state || '', at: r.at } : null;
}
function putGeocode(cell, city, state, at) {
  engine.prepare('INSERT INTO rt_geocode (cell, city, state, at) VALUES (?, ?, ?, ?) ON CONFLICT(cell) DO UPDATE SET city = excluded.city, state = excluded.state, at = excluded.at')
    .run(cell, city || '', state || '', at);
}

/** bumpRev(unitId, now) -> new rev (user hide / edit). */
function bumpRev(unitId, now) {
  const ex = getUnitState(unitId);
  if (!ex) return putUnitState(unitId, { bump: true, inputsFp: null, statusJson: null }, now);
  engine.prepare('UPDATE rt_unit_state SET rev = rev + 1, updated_at = ? WHERE unit_id = ?').run(now, unitId);
  return ex.rev + 1;
}

// ── rt_manual_meta ─────────────────────────────────────────────────────────
/** noteManualMeta({ unitId, episodeId, mmdd, sig, at, author }, now) -> true when a new row was written (first wins). */
function noteManualMeta(m, now) {
  const r = engine.prepare(`INSERT INTO rt_manual_meta (unit_id, episode_id, mmdd, sig, at, author, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(unit_id, episode_id, mmdd, sig) DO NOTHING`)
    .run(m.unitId, m.episodeId || '', m.mmdd, m.sig, m.at, m.author || '', now);
  return !!(r && r.changes);
}
function manualMetaOf(unitId) {
  return engine.prepare('SELECT * FROM rt_manual_meta WHERE unit_id = ? ORDER BY created_at ASC').all(unitId).map((r) => ({
    unitId: r.unit_id, episodeId: r.episode_id, mmdd: r.mmdd, sig: r.sig, at: r.at, author: r.author, createdAt: r.created_at,
  }));
}
function maxManualMetaCreated(unitId) {
  const r = engine.prepare('SELECT MAX(created_at) AS m FROM rt_manual_meta WHERE unit_id = ?').get(unitId);
  return r && r.m != null ? r.m : 0;
}

// ── Read-only Autopilot tables ─────────────────────────────────────────────
function ledgerRows(unitId, sinceMs) {
  if (!tableExists('ap_fu_ledger')) return [];
  try {
    return engine.prepare(`SELECT ledger_id, unit_id, episode_key, channel, what, fp, keys_json, facts_json, status, source, source_ref, at, updated_at
      FROM ap_fu_ledger WHERE unit_id = ? AND at >= ? AND status = 'sent' ORDER BY at ASC`).all(unitId, sinceMs || 0);
  } catch (_) { return []; }
}
function commitmentRows(unitId, sinceMs) {
  if (!tableExists('ap_fu_commitment')) return null;
  try {
    return engine.prepare(`SELECT msg_key, unit_id, side, source, at, due_at, kind, text, via FROM ap_fu_commitment
      WHERE unit_id = ? AND at >= ? AND due_at IS NOT NULL AND via <> 'pending_ai' ORDER BY at ASC`).all(unitId, sinceMs || 0);
  } catch (_) { return null; }
}
function currentApCase(unitId) {
  if (!tableExists('ap_case')) return null;
  try {
    return engine.prepare('SELECT down_since, episode_opened_at, wo_ids_json FROM ap_case WHERE unit_id = ? ORDER BY episode_opened_at DESC LIMIT 1').get(unitId) || null;
  } catch (_) { return null; }
}

// ── Retention (§6.1), batches of 500 inside short transactions ────────────
function _deleteBatches(selectSql, args, deleteSql) {
  let total = 0;
  for (;;) {
    const ids = engine.prepare(selectSql).all(...args).map((r) => r.id);
    if (!ids.length) break;
    engine.tx(() => {
      const st = engine.prepare(deleteSql);
      for (const id of ids) st.run(id);
    });
    total += ids.length;
    if (ids.length < BATCH) break;
  }
  return total;
}
/** retention(now) -> { events, episodes, geocode } rows removed. */
function retention(now) {
  const cutoff = now - 365 * DAY;
  const out = { events: 0, episodes: 0, geocode: 0 };
  out.events += _deleteBatches(`SELECT event_id AS id FROM rt_event WHERE episode_id IN
    (SELECT episode_id FROM rt_episode WHERE closed_at IS NOT NULL AND closed_at < ?) LIMIT ${BATCH}`, [cutoff],
  'DELETE FROM rt_event WHERE event_id = ?');
  out.episodes += _deleteBatches(`SELECT episode_id AS id FROM rt_episode WHERE closed_at IS NOT NULL AND closed_at < ? LIMIT ${BATCH}`, [cutoff],
    'DELETE FROM rt_episode WHERE episode_id = ?');
  const over = engine.prepare('SELECT unit_id, COUNT(*) AS n FROM rt_event GROUP BY unit_id HAVING n > 400').all();
  for (const u of over) {
    let extra = u.n - 400;
    while (extra > 0) {
      const ids = engine.prepare(`SELECT e.event_id AS id FROM rt_event e JOIN rt_episode p ON p.episode_id = e.episode_id
        WHERE e.unit_id = ? AND p.closed_at IS NOT NULL ORDER BY e.sort_at ASC LIMIT ?`).all(u.unit_id, Math.min(extra, BATCH)).map((r) => r.id);
      if (!ids.length) break;
      engine.tx(() => { const st = engine.prepare('DELETE FROM rt_event WHERE event_id = ?'); for (const id of ids) st.run(id); });
      out.events += ids.length;
      extra -= ids.length;
    }
  }
  out.geocode += _deleteBatches(`SELECT cell AS id FROM rt_geocode WHERE at < ? LIMIT ${BATCH}`, [now - 30 * DAY], 'DELETE FROM rt_geocode WHERE cell = ?');
  return out;
}

module.exports = {
  ready, tx, tableExists, eventIdOf, sha1,
  getMeta, setMeta,
  episodesOf, getEpisode, upsertEpisode,
  getEvent, getEventByRef, eventsOfEpisode, listEvents, countEvents, upsertEvent, setHidden, setUserHeadline,
  getUnitState, putUnitState, bumpRev,
  setLocationState, setNotewatchState, setSituationState, setJourneyState, setEventAiContext, openEpisodeUnits, getGeocode, putGeocode,
  noteManualMeta, manualMetaOf, maxManualMetaCreated,
  ledgerRows, commitmentRows, currentApCase,
  retention, _resetForTests,
};
