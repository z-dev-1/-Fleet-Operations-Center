'use strict';
/**
 * dealers/flags-store.js — the user's own dealer data (DESIGN 5.4-5.6):
 *   dealerFlags    {version:1, byKey:{[dealerKey]:{on, st, stars, note, name, setAt}}}  cap 2000
 *   dealerSettings {version:1, capacity, lessBy, starsUp, tieMi, pickMaxAgeMin}
 *   dealerPicks    {version:1, picks:{[unitId]:{dealerKey, name, setAt, journeyKey}}}   cap 2000
 * Never written from locator data, so a locator refresh cannot change them.
 */
const FLAGS = 'dealerFlags';
const SETTINGS = 'dealerSettings';
const PICKS = 'dealerPicks';
const CAP = 2000;
const ST = ['normal', 'last', 'dnu'];
const SETTING_RANGES = {
  capacity: { lo: 1, hi: 20, int: true, d: 4 },
  lessBy: { lo: 1, hi: 10, int: true, d: 2 },
  starsUp: { lo: 1, hi: 4, int: true, d: 2 },
  tieMi: { lo: 0, hi: 50, int: false, d: 5 },
  pickMaxAgeMin: { lo: 10, hi: 1440, int: true, d: 120 },
};

// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const bad = (field) => ({ ok: false, code: 'INVALID_INPUT', field });
const _plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function _clamp(v, r) {
  let n = Number(v);
  if (!Number.isFinite(n)) return null;
  n = Math.max(r.lo, Math.min(r.hi, n));
  return r.int ? Math.round(n) : Math.round(n * 10) / 10;
}

function createFlagsStore(deps) {
  const store = deps.store;
  const now = deps.now || Date.now;

  function _doc(key, shape) {
    let d = null;
    try { d = store.load(key, null); } catch (_) { d = null; }
    if (!_plain(d) || d.version !== 1 || !_plain(d[shape])) d = { version: 1, [shape]: {} };
    return d;
  }

  function _evict(map) {
    const keys = Object.keys(map);
    if (keys.length <= CAP) return;
    keys.sort((a, b) => (map[a].setAt || 0) - (map[b].setAt || 0));
    for (const k of keys.slice(0, keys.length - CAP)) delete map[k];
  }

  function getFlags() { return _doc(FLAGS, 'byKey'); }

  /** setFlag({key, name, on?, st?, stars?, note?}) -> {ok, flag}; key = dealerKey (resolved by the caller). */
  function setFlag(input) {
    if (!_plain(input) || typeof input.key !== 'string' || !input.key) return bad('key');
    const allowed = ['key', 'name', 'on', 'st', 'stars', 'note'];
    for (const k of Object.keys(input)) if (!allowed.includes(k)) return bad(k);
    if (input.on !== undefined && typeof input.on !== 'boolean') return bad('on');
    if (input.st !== undefined && !ST.includes(input.st)) return bad('st');
    if (input.stars !== undefined && input.stars !== null && !(Number.isInteger(input.stars) && input.stars >= 1 && input.stars <= 5)) return bad('stars');
    if (input.note !== undefined && typeof input.note !== 'string') return bad('note');
    const doc = getFlags();
    const cur = Object.assign({ on: true, st: 'normal', stars: null, note: '' }, doc.byKey[input.key] || {});
    if (input.on !== undefined) cur.on = input.on;
    if (input.st !== undefined) cur.st = input.st;
    if (input.stars !== undefined) cur.stars = input.stars;
    if (input.note !== undefined) cur.note = input.note.replace(CTRL_RE, ' ').trim().slice(0, 200);
    if (typeof input.name === 'string') cur.name = input.name.slice(0, 200);
    cur.setAt = now();
    const isDefault = cur.on === true && cur.st === 'normal' && cur.stars == null && !cur.note;
    if (isDefault) delete doc.byKey[input.key]; else doc.byKey[input.key] = cur;
    _evict(doc.byKey);
    store.save(FLAGS, doc);
    return { ok: true, flag: { on: cur.on, st: cur.st, stars: cur.stars == null ? null : cur.stars, note: cur.note } };
  }

  function getSettings() {
    let doc = null;
    try { doc = store.load(SETTINGS, null); } catch (_) { doc = null; }
    if (!_plain(doc)) doc = {};
    const out = {};
    for (const [k, r] of Object.entries(SETTING_RANGES)) {
      const v = _clamp(doc[k], r);
      out[k] = v == null ? r.d : v;
    }
    return out;
  }

  /** saveSettings(patch) -> {ok, settings}; at least one known key, extras rejected. */
  function saveSettings(patch) {
    if (!_plain(patch)) return bad('input');
    const keys = Object.keys(patch);
    if (!keys.length) return bad('input');
    for (const k of keys) if (!SETTING_RANGES[k]) return bad(k);
    const next = Object.assign({ version: 1 }, getSettings());
    for (const k of keys) {
      const v = _clamp(patch[k], SETTING_RANGES[k]);
      if (v == null) return bad(k);
      next[k] = v;
    }
    store.save(SETTINGS, next);
    return { ok: true, settings: getSettings() };
  }

  /** The override dealer key for a unit while its journey matches; a stale one is dropped lazily. */
  function getOverride(unitId, journeyKey) {
    const doc = _doc(PICKS, 'picks');
    const p = doc.picks[unitId];
    if (!p) return null;
    if (p.journeyKey && journeyKey && p.journeyKey === journeyKey) return p.dealerKey;
    delete doc.picks[unitId];
    try { store.save(PICKS, doc); } catch (_) { /* lazy cleanup only */ }
    return null;
  }

  function setOverride(o) {
    if (!_plain(o) || typeof o.unitId !== 'string' || !o.unitId || typeof o.dealerKey !== 'string' || !o.dealerKey) return bad('input');
    const doc = _doc(PICKS, 'picks');
    doc.picks[o.unitId] = { dealerKey: o.dealerKey, name: String(o.name || '').slice(0, 200), setAt: now(), journeyKey: String(o.journeyKey || '') };
    _evict(doc.picks);
    store.save(PICKS, doc);
    return { ok: true };
  }

  function clearOverride(unitId) {
    const doc = _doc(PICKS, 'picks');
    if (doc.picks[unitId]) { delete doc.picks[unitId]; store.save(PICKS, doc); }
    return { ok: true };
  }

  return { getFlags, setFlag, getSettings, saveSettings, getOverride, setOverride, clearOverride };
}

module.exports = { createFlagsStore, SETTING_RANGES, FLAGS, SETTINGS, PICKS };
