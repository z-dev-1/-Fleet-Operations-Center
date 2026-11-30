'use strict';
/**
 * ipc/repair-timeline.js — the structured Repair Timeline channels (design §15.1, §15.5, §17).
 *
 *   repair-timeline:get          (unitId, { episodeId?, offset?, limit? }) -> payload (builds the unit first; no AI, no network)
 *   repair-timeline:episodes     (unitId)                                  -> { ok, episodes }
 *   repair-timeline:hide-event   (unitId, eventId)                         -> { ok } | { ok:false, code }
 *   repair-timeline:edit-event   (unitId, eventId, text)                   -> { ok, headline } | { ok:false, code }
 *   repair-timeline:note-manual  (unitId, entryText)                       -> { ok } | { ok:false, code }
 *
 * Manual entries stay in notesStore through src/ipc/notes.js (unchanged); note-manual only records
 * the entry's time and author in rt_manual_meta. Nothing here writes a JSON store.
 */

const { handle } = require('./_safe');

const UNIT_RE = /^[A-Za-z0-9_-]+$/;
const EVENT_RE = /^rt_[0-9a-f]{16}$/;
const EPISODE_RE = /^[A-Za-z0-9_-]+:\d{12}$/;
const ENTRY_RE = /^(\d{2})\/(\d{2}) - /;

let _logger = null;
function _log() {
  if (_logger) return _logger;
  try { _logger = require('../utils/logger')('ipc:repair-timeline'); } catch (_) { _logger = { warn() {}, info() {}, debug() {} }; }
  return _logger;
}
function _bad(field) { return { ok: false, code: 'INVALID_INPUT', field }; }
function _unit(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  return t.length >= 1 && t.length <= 32 && UNIT_RE.test(t) ? t : null;
}
function _sig(entry) { return String(entry || '').replace(/^\d{2}\/\d{2}\s*[-\u2013]\s*/, '').trim().toLowerCase(); }

function _notify(unitId, rev) {
  try {
    const wins = require('electron').BrowserWindow.getAllWindows();
    const main = wins.find((w) => !w.isDestroyed() && w.webContents.getURL().includes('localhost:5173'));
    if (main) main.webContents.send('notes:updated', { unitId, rt: { rev } });
  } catch (_) {}
}

/** createHandlers(deps) -> { get, episodes, hideEvent, editEvent, noteManual } (exported for tests). */
function createHandlers(deps) {
  const d = deps || {};
  const store = () => d.store || require('../store');
  const rt = () => d.rtStore || require('../repair-timeline/store');
  const build = () => d.buildUnit || require('../repair-timeline/build').buildUnit;
  const view = () => d.view || require('../repair-timeline/view');
  const nowOf = () => (typeof d.now === 'function' ? d.now() : Date.now());
  const notify = d.notify || _notify;
  const author = () => {
    try { return (d.getCurrentUsername || require('../config/beta-gate').getCurrentUsername)() || ''; } catch (_) { return ''; }
  };
  const load = (key, dflt) => { try { const v = store().load(key, dflt); return v == null ? dflt : v; } catch (_) { return dflt; } };
  const enabled = () => {
    try { return require('../repair-timeline/config').load({ store: store() }).enabled; } catch (_) { return true; }
  };
  const rowOf = (unitId) => {
    const fd = load('fleetData', {});
    const rows = fd && Array.isArray(fd.rows) ? fd.rows : [];
    return rows.find((r) => r && String(r.equipmentId) === unitId) || null;
  };
  const ctxOf = (notesStore, now, extra) => Object.assign({
    now, rtStore: rt(),
    stores: {
      notesStore, decisivCaseCache: load('decisivCaseCache', {}), dtnaCaseCache: load('dtnaCaseCache', {}), canonicalState: load('canonicalState', {}),
      emailLedger: load('emailIntelTimelineLedger', {}), loadEmailMessages: () => load('emailIntelMessages', {}),
    },
  }, extra || {});

  function get(unitIdIn, opts) {
    const unitId = _unit(unitIdIn);
    if (!unitId) return _bad('unitId');
    const o = opts && typeof opts === 'object' ? opts : {};
    if (o.episodeId != null && (typeof o.episodeId !== 'string' || o.episodeId.length > 64 || !EPISODE_RE.test(o.episodeId) || !o.episodeId.startsWith(unitId + ':'))) {
      return _bad('episodeId');
    }
    if (!enabled() || !rt().ready()) return { ok: true, available: false, unitId };
    const now = nowOf();
    const notesStore = load('notesStore', {});
    const notesEntry = notesStore && notesStore[unitId] ? notesStore[unitId] : {};
    const row = rowOf(unitId);
    let stale = false;
    if (row) {
      try { build()(row, ctxOf(notesStore, now)); } catch (e) { stale = true; _log().warn('[rt] build ' + unitId + ': ' + (e && e.message)); }
    }
    const toInt = (v) => (Number.isInteger(v) ? v : undefined);
    const out = view().get({ unitId, row: row || {}, notesEntry, episodeId: o.episodeId || null, offset: toInt(o.offset), limit: toInt(o.limit), now, rtStore: rt() });
    if (stale && out && out.ok) out.stale = true;
    return out;
  }

  function episodes(unitIdIn) {
    const unitId = _unit(unitIdIn);
    if (!unitId) return _bad('unitId');
    if (!rt().ready()) return { ok: true, episodes: [] };
    return view().episodes({ unitId, rtStore: rt() });
  }

  function _event(unitId, eventId) {
    if (typeof eventId !== 'string' || !EVENT_RE.test(eventId)) return { err: _bad('eventId') };
    if (!rt().ready()) return { err: { ok: false, code: 'UNAVAILABLE' } };
    const ev = rt().getEvent(eventId);
    if (!ev || ev.unitId !== unitId) return { err: { ok: false, code: 'NOT_FOUND', field: 'eventId' } };
    return { ev };
  }

  function hideEvent(unitIdIn, eventId) {
    const unitId = _unit(unitIdIn);
    if (!unitId) return _bad('unitId');
    const r = _event(unitId, eventId);
    if (r.err) return r.err;
    try {
      const now = nowOf();
      rt().tx(() => { if (rt().setHidden(r.ev.eventId, now)) rt().bumpRev(unitId, now); });
      return { ok: true };
    } catch (e) {
      _log().warn('[rt] hide ' + unitId + ': ' + (e && e.message));
      return { ok: false, code: 'DB_ERROR' };
    }
  }

  function editEvent(unitIdIn, eventId, text) {
    const unitId = _unit(unitIdIn);
    if (!unitId) return _bad('unitId');
    if (typeof text !== 'string') return _bad('text');
    const t = text.replace(/[\r\n]+/g, ' ').trim();
    if (t.length < 1 || t.length > 300) return _bad('text');
    const r = _event(unitId, eventId);
    if (r.err) return r.err;
    try {
      const now = nowOf();
      rt().tx(() => { rt().setUserHeadline(r.ev.eventId, t, now); rt().bumpRev(unitId, now); });
      return { ok: true, headline: t };
    } catch (e) {
      _log().warn('[rt] edit ' + unitId + ': ' + (e && e.message));
      return { ok: false, code: 'DB_ERROR' };
    }
  }

  function noteManual(unitIdIn, entryText) {
    const unitId = _unit(unitIdIn);
    if (!unitId) return _bad('unitId');
    if (typeof entryText !== 'string' || entryText.length > 600 || !ENTRY_RE.test(entryText)) return _bad('entryText');
    if (!rt().ready()) return { ok: false, code: 'UNAVAILABLE' };
    const m = ENTRY_RE.exec(entryText);
    const now = nowOf();
    try {
      const open = rt().episodesOf(unitId).find((e) => e.closedAt == null);
      rt().tx(() => rt().noteManualMeta({ unitId, episodeId: open ? open.episodeId : '', mmdd: m[1] + '/' + m[2], sig: _sig(entryText), at: now, author: author() }, now));
    } catch (e) {
      _log().warn('[rt] note-manual ' + unitId + ': ' + (e && e.message));
      return { ok: false, code: 'DB_ERROR' };
    }
    let rev = null;
    const row = rowOf(unitId);
    if (row) {
      try {
        const res = build()(row, ctxOf(load('notesStore', {}), now));
        rev = res && res.rev != null ? res.rev : null;
      } catch (e) { _log().warn('[rt] build ' + unitId + ': ' + (e && e.message)); }
    }
    if (rev == null) { const st = rt().getUnitState(unitId); rev = st ? st.rev : 0; }
    notify(unitId, rev);
    return { ok: true };
  }

  return { get, episodes, hideEvent, editEvent, noteManual };
}

function registerRepairTimelineIPC(ctx, deps) {
  const h = createHandlers(deps);
  handle('repair-timeline:get', (_e, unitId, opts) => h.get(unitId, opts));
  handle('repair-timeline:episodes', (_e, unitId) => h.episodes(unitId));
  handle('repair-timeline:hide-event', (_e, unitId, eventId) => h.hideEvent(unitId, eventId));
  handle('repair-timeline:edit-event', (_e, unitId, eventId, text) => h.editEvent(unitId, eventId, text));
  handle('repair-timeline:note-manual', (_e, unitId, entryText) => h.noteManual(unitId, entryText));
}

module.exports = { registerRepairTimelineIPC, createHandlers, notifyRev: _notify };
