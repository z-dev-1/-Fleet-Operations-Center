'use strict';
/**
 * repair-timeline/location.js — where a down unit is (design §16, MF-4, MF-5, MF-9).
 *
 * Source chain: the AAP asset fix on the row (row.assetGeofence / assetGeofenceAt / assetLatLng,
 * set by aap_api.buildFleetDataset from the bulk search, no extra call), then Aperia GPS as a
 * fallback for stale AAP fixes only. Classes: AT_YARD, AT_DEALER, IN_TRANSIT, ELSEWHERE, UNKNOWN.
 * A new class must be seen on two consecutive cycles with different fix times before it is
 * confirmed; confirmed changes become transitions (left_yard, arrived_dealer, left_dealer,
 * back_at_yard) that build.js turns into events. UNKNOWN never emits or resets.
 *
 * refresh(x) is async and runs inside the repair-timeline cycle (no own timer). stampRows(rows) is
 * synchronous and runs right before the API load saves fleetData: it copies the stored class onto
 * each down row as row.rtLocation (one indexed SQLite read per down row). All state lives in
 * rt_unit_state.location_json and rt_geocode.
 */

const SRC = require('./sources');
const CFG = require('./config');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const SITE_RE = /^[A-Z]{3}\d{1,2}$/;
const DEALER_MIN_MI = 2;
// Autopilot defects item 7.1: a GPS fix this far from the last dealer GPS fix is a positive "left the dealer" signal.
const LEFT_DEALER_MI = 2;
const GEOCODE_MAX = 10;
const GEOCODE_TIMEOUT_MS = 8000;
const GEOCODE_TTL_MS = 30 * DAY;
const APERIA_MAX = 5;
const APERIA_UNIT_GAP_MS = 30 * MIN;
const APERIA_MISS_TTL_MS = DAY;
const TRANSITIONS_KEEP = 20;
const CLASSES = Object.freeze(['AT_YARD', 'AT_DEALER', 'IN_TRANSIT', 'ELSEWHERE', 'UNKNOWN']);
// Words that never identify one dealer (MF-5): generic business words, OEM program names, places.
const STOP = new Set(['truck', 'trucks', 'center', 'centers', 'centre', 'sales', 'service', 'services', 'inc', 'llc', 'co', 'corp',
  'company', 'the', 'and', 'of', 'uptime', 'amazon', 'asist', 'paccar', 'daimler', 'volvo', 'mack', 'kenworth', 'peterbilt',
  'freightliner', 'international', 'navistar', 'western', 'star', 'fleet', 'repair', 'shop', 'dealer', 'parts', 'group']);

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _isDown(row) { return /unavail/i.test(_s(row && (row.lifecycleState || row.atsState))); }
function _norm(s) { return _s(s).toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, ' ').trim(); }

let _log = null;
function _logger(d) {
  if (d && d.log) return d.log;
  if (_log) return _log;
  try { _log = require('../utils/logger')('repair-timeline'); } catch (_) { _log = { info() {}, warn() {}, debug() {} }; }
  return _log;
}
function _debug(d, m) { try { const l = _logger(d); (l.debug || l.info).call(l, m); } catch (_) {} }

/** dealerTokens(names[]) -> distinctive lowercase words (>= 3 chars) of the dealer / vendor names. */
function dealerTokens(names) {
  const out = new Set();
  for (const n of Array.isArray(names) ? names : []) {
    const base = _s(n).split(/\s+[-\u2013]\s+|,/)[0];
    for (const w of _norm(base).split(' ')) if (w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)) out.add(w);
  }
  return [...out];
}

/** geofenceKind(name, { domicile, tokens, city, knownSites }) -> 'yard' | 'dealer' | '' (MF-5). */
function geofenceKind(name, o) {
  const x = o || {};
  const g = _s(name).trim();
  if (!g) return '';
  const up = g.toUpperCase();
  if ((x.domicile && up === _s(x.domicile).trim().toUpperCase()) || SITE_RE.test(g) || (x.knownSites && x.knownSites.has(up))) return 'yard';
  const words = new Set(_norm(g).split(' ').filter(Boolean));
  if ((x.tokens || []).some((t) => words.has(t))) return 'dealer';
  const city = _norm(x.city);
  if (city && (' ' + _norm(g) + ' ').includes(' ' + city + ' ')) return 'dealer';
  return '';
}

/** distanceMi(a, b) -> great-circle distance in miles between {lat, lng} points. */
function distanceMi(a, b) {
  const R = 3958.8;
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

let _placeholder = null;
/** validGps(lat, lng) -> false for non-finite, 0,0 and the Aperia placeholder point. */
function validGps(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return false;
  if (!_placeholder) {
    try { _placeholder = require('../aperia/rules').isPlaceholderGps; } catch (_) { _placeholder = (a, b) => Math.abs(a + 11.11111) < 1e-4 && Math.abs(b - 11.11111) < 1e-4; }
  }
  return !_placeholder(lat, lng);
}

/** aapFix(row, now, staleMs) -> fresh fix { kind, source, at, lat?, lng?, geofence? } | { stale: true, at } | null. */
function aapFix(row, now, staleMs) {
  const r = row || {};
  const at = _ms(r.assetGeofenceAt);
  const ll = _isObj(r.assetLatLng) ? r.assetLatLng : null;
  const gps = ll && validGps(Number(ll.lat), Number(ll.lng)) ? { lat: Number(ll.lat), lng: Number(ll.lng) } : null;
  const geofence = _s(r.assetGeofence).trim();
  if (!gps && !geofence) return null;
  if (at == null || now - at > staleMs || at > now + HOUR) return { stale: true, at };
  if (gps) return { kind: 'gps', source: 'AAP GPS', at, lat: gps.lat, lng: gps.lng, geofence };
  return { kind: 'geofence', source: 'AAP geofence', at, geofence };
}

/** dealerOf(row, dc, dtna) -> { names, city, state, label } for the case dealer. */
function dealerOf(row, dc, dtna) {
  const r = row || {};
  const names = [r.dealerName, dc && dc.dealerName, dc && dc.dealerShortName, r.vendor, dtna && dtna.dealerName].filter((n) => _s(n).trim());
  const city = _s(dc && dc.dealerCity).trim() || _s(dtna && dtna.dealerCity).trim();
  const state = _s(dc && dc.dealerState).trim() || _s(dtna && dtna.dealerState).trim();
  let label = '';
  try { label = SRC.shortParty(r.dealerName || (dc && dc.dealerName) || '', dc) || ''; } catch (_) { label = ''; }
  return { names, city, state, label };
}

function _cell(lat, lng) { return lat.toFixed(3) + ',' + lng.toFixed(3); }
function _sameCity(geo, dealer) {
  if (!geo || !dealer.city) return false;
  if (_norm(geo.city) !== _norm(dealer.city)) return false;
  return !dealer.state || !geo.state || _norm(geo.state) === _norm(dealer.state);
}

// MF-4: city / state come from aap_api.reverseGeocodeGps (locCity / locState), 8 s timeout,
// cached per 0.001 degree cell for 30 days, at most GEOCODE_MAX lookups per cycle.
async function _geocode(lat, lng, run) {
  const S = run.S;
  const cell = _cell(lat, lng);
  try {
    const c = S.getGeocode(cell);
    if (c && run.now - c.at <= GEOCODE_TTL_MS) return { city: c.city, state: c.state };
  } catch (_) {}
  if (run.geocodes >= GEOCODE_MAX) return null;
  run.geocodes += 1;
  const fn = run.d.reverseGeocodeGps || ((a, b) => require('../scrapers/aap_api').reverseGeocodeGps(a, b));
  let timer = null;
  try {
    const r = await Promise.race([
      Promise.resolve().then(() => fn(lat, lng)),
      new Promise((resolve) => { timer = setTimeout(() => resolve('__timeout'), run.d.geocodeTimeoutMs || GEOCODE_TIMEOUT_MS); if (timer && timer.unref) timer.unref(); }),
    ]);
    if (r === '__timeout' || !_isObj(r)) { _debug(run.d, '[rt] geocode ' + (r === '__timeout' ? 'timeout' : 'no result')); return null; }
    const out = { city: _s(r.locCity).trim(), state: _s(r.locState).trim() };
    try { S.putGeocode(cell, out.city, out.state, run.now); } catch (_) {}
    return out;
  } catch (e) {
    _debug(run.d, '[rt] geocode error: ' + ((e && e.code) || 'error'));
    return null;
  } finally { if (timer) clearTimeout(timer); }
}

// MF-9: the Aperia fallback runs only while the Aperia session is connected. client._get does one
// hidden reauth on a 401, so a call on an expired session could start a background sign-in; the
// status check keeps the timeline from ever doing that.
function _aperiaConnected(run) {
  if (run.aperiaState !== undefined) return run.aperiaState;
  try {
    const sess = run.d.aperiaSession || require('../aperia/session');
    const st = sess.status();
    run.aperiaState = !!(st && st.state === 'connected');
  } catch (_) { run.aperiaState = false; }
  return run.aperiaState;
}

async function _aperiaFix(row, loc, run, wanted) {
  const now = run.now;
  if (loc.aperiaFix && Number.isFinite(loc.aperiaAt) && now - loc.aperiaAt < APERIA_UNIT_GAP_MS) {
    const f = loc.aperiaFix;
    return now - f.at <= run.staleMs ? { kind: 'gps', source: 'Aperia GPS', at: f.at, lat: f.lat, lng: f.lng } : null;
  }
  if (!wanted || !run.cfg.location.aperiaFallback) return null;
  if (Number.isFinite(loc.aperiaMissAt) && now - loc.aperiaMissAt < APERIA_MISS_TTL_MS) return null;
  if (Number.isFinite(loc.aperiaAt) && now - loc.aperiaAt < APERIA_UNIT_GAP_MS) return null;
  if (run.aperia >= APERIA_MAX || !_aperiaConnected(run)) return null;
  run.aperia += 1;
  loc.aperiaAt = now;
  try {
    const client = run.d.aperiaClient || require('../aperia/client');
    const r = await client.lookupUnit(_s(row.equipmentId), run.ctx);
    if (r && r.code === 'APERIA_UNIT_NOT_FOUND') { loc.aperiaMissAt = now; return null; }
    const g = r && r.ok && r.unit ? r.unit.gps : null;            // parsers.js via rules.gpsOf: null unless gpsReason 'OK'
    const at = g ? _ms(g.at) : null;
    if (!g || g.outsideUs || at == null || !validGps(Number(g.lat), Number(g.lng))) { loc.aperiaFix = null; return null; }
    loc.aperiaFix = { lat: Number(g.lat), lng: Number(g.lng), at };
    return now - at <= run.staleMs ? { kind: 'gps', source: 'Aperia GPS', at, lat: loc.aperiaFix.lat, lng: loc.aperiaFix.lng } : null;
  } catch (e) {
    _debug(run.d, '[rt] aperia lookup skipped: ' + ((e && e.code) || 'error'));
    return null;
  }
}

/**
 * classify(fix, info, run) -> class (async only for the reverse geocode).
 * Item 7.1 debounce: when the confirmed class is AT_DEALER (info.prevCls) and the fix matches no geofence and cannot
 * place the dealer, the result is UNKNOWN (no transition), never ELSEWHERE. Leaving the dealer then needs a positive
 * signal: an AT_YARD fix, a geocode in a different city, or a GPS fix more than LEFT_DEALER_MI from the last dealer fix.
 */
async function classify(fix, info, run) {
  if (!fix) return 'UNKNOWN';
  const kind = fix.geofence ? geofenceKind(fix.geofence, info) : '';
  if (kind === 'yard') return 'AT_YARD';
  if (kind === 'dealer') return 'AT_DEALER';
  let left = false;
  if (fix.kind === 'gps') {
    const home = info.homeCoords;
    const dist = home ? distanceMi({ lat: fix.lat, lng: fix.lng }, home) : null;
    if (dist != null && dist <= run.cfg.location.yardRadiusMi) return 'AT_YARD';
    if ((dist == null || dist > DEALER_MIN_MI) && info.city) {
      const geo = await _geocode(fix.lat, fix.lng, run);
      if (_sameCity(geo, info)) return 'AT_DEALER';
      if (geo && _s(geo.city).trim()) left = true;
    }
    const last = _isObj(info.lastDealerFix) ? info.lastDealerFix : null;
    if (last && Number.isFinite(last.lat) && Number.isFinite(last.lng) && distanceMi({ lat: fix.lat, lng: fix.lng }, last) > LEFT_DEALER_MI) left = true;
  }
  if (info.prevCls === 'AT_DEALER' && !left) return 'UNKNOWN';
  // Approval §28.1: IN_TRANSIT only once the unit is known to have left the yard (a confirmed AT_YARD it
  // moved away from, or a left_yard already recorded). A yard without known coordinates cannot place the
  // unit, so a tow-pending fix there stays ELSEWHERE and never reads as "left the yard".
  return info.towPending && info.yardKnown ? 'IN_TRANSIT' : 'ELSEWHERE';
}

function _transitions(prev, next) {
  const out = [];
  if (!prev) return out;
  if (prev === 'AT_YARD' && next !== 'AT_YARD') out.push('left_yard');
  if (next === 'AT_DEALER') out.push('arrived_dealer');
  if (prev === 'AT_DEALER' && next !== 'AT_DEALER') out.push('left_dealer');
  if (prev !== 'AT_YARD' && next === 'AT_YARD') out.push('back_at_yard');
  return out;
}

/**
 * observe(loc, obs, meta) -> true when a class change was confirmed (mutates loc). Pure.
 * obs: { cls, source, fixAt }. Two consecutive observations with different fix times confirm.
 */
function observe(loc, obs, meta) {
  const m = meta || {};
  loc.current = { cls: obs.cls, source: obs.source || '', fixAt: obs.fixAt == null ? null : obs.fixAt };
  if (obs.cls === 'UNKNOWN') return false;
  loc.lastFix = { source: obs.source, at: obs.fixAt };
  if (obs.cls === loc.cls) {
    loc.pending = null;
    loc.fixAt = obs.fixAt;
    loc.source = obs.source;
    return false;
  }
  const p = loc.pending;
  if (!(p && p.cls === obs.cls && p.fixAt !== obs.fixAt)) {
    loc.pending = { cls: obs.cls, fixAt: obs.fixAt, source: obs.source };
    return false;
  }
  const prev = loc.cls || null;
  loc.cls = obs.cls;
  loc.fixAt = obs.fixAt;
  loc.source = obs.source;
  loc.pending = null;
  if (!prev && obs.cls === 'AT_DEALER') loc.everAtDealer = true;     // baseline: no event, arrival time unknown
  for (const kind of _transitions(prev, obs.cls)) {
    if (kind === 'left_yard') loc.leftYardAt = obs.fixAt;
    if (kind === 'arrived_dealer') { loc.everAtDealer = true; loc.arrivedAt = obs.fixAt; }
    const t = { kind, at: obs.fixAt, from: prev, to: obs.cls, source: obs.source, episodeId: loc.episodeId || null };
    if (kind === 'arrived_dealer') { t.dealer = m.dealer || ''; t.city = m.city || ''; }
    if (kind === 'back_at_yard') t.site = m.site || '';
    loc.transitions = (Array.isArray(loc.transitions) ? loc.transitions : []).concat([t]).slice(-TRANSITIONS_KEEP);
  }
  return true;
}

function _openEpisodeId(S, unitId) {
  try {
    const ep = S.episodesOf(unitId).find((e) => e.closedAt == null);
    return ep ? ep.episodeId : null;
  } catch (_) { return null; }
}

/**
 * refresh({ rows, now, cfg, stores, ctx, deps }) -> { units, confirmed, changed: [unitId], geocodes, aperia }.
 * deps (tests): { rtStore, reverseGeocodeGps, aperiaSession, aperiaClient, domicileCoords, geocodeTimeoutMs, log }
 */
async function refresh(x) {
  const o = x || {};
  const d = o.deps || {};
  const S = d.rtStore || require('./store');
  const out = { units: 0, confirmed: 0, changed: [], geocodes: 0, aperia: 0 };
  if (!S.ready()) return out;
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const cfg = o.cfg || CFG.load();
  if (!cfg.location.enabled) return out;
  const stores = o.stores || {};
  let coords = d.domicileCoords;
  if (!coords) { try { coords = require('../scrapers/aap_create_wr').DOMICILE_COORDS; } catch (_) { coords = {}; } }
  const knownSites = new Set(Object.keys(coords || {}).map((k) => k.toUpperCase()));
  const run = { S, d, cfg, now, ctx: o.ctx, staleMs: cfg.location.staleHours * HOUR, geocodes: 0, aperia: 0, aperiaState: undefined };
  const B = require('./build');
  const CE = require('../autopilot/completion-evidence');
  const FL = require('../autopilot/fu-ledger');
  for (const row of Array.isArray(o.rows) ? o.rows : []) {
    if (!_isObj(row) || !_isDown(row)) continue;
    const unitId = _s(row.equipmentId).trim();
    if (!unitId) continue;
    out.units += 1;
    try {
      const st = S.getUnitState(unitId);
      const before = JSON.stringify(st && st.location ? st.location : null);
      const loc = st && _isObj(st.location) ? JSON.parse(before) : {};
      const epId = _openEpisodeId(S, unitId);
      if (epId && loc.episodeId !== epId) {
        if (loc.episodeId) { loc.everAtDealer = false; loc.arrivedAt = null; loc.leftYardAt = null; loc.transitions = []; loc.dealerFix = null; }
        loc.episodeId = epId;
      }
      const dc = B.decisivCaseOf(row, stores.decisivCaseCache);
      const dtna = B.dtnaCaseOf(row, stores.dtnaCaseCache);
      const dealer = dealerOf(row, dc, dtna);
      let notes = [];
      try { notes = FL.parseNotes(row); } catch (_) { notes = []; }
      const tow = CE.towPending({ row, dcEntry: dc, notes, now });
      const domicile = _s(row.domicileSite || row.domicile).trim().toUpperCase();
      const home = coords && coords[domicile] ? { lat: coords[domicile].latitude, lng: coords[domicile].longitude } : null;
      let fix = aapFix(row, now, run.staleMs);
      if (!fix || fix.stale) {
        const wanted = CE.offsiteDealer(row) || tow.pending;
        fix = await _aperiaFix(row, loc, run, wanted);
      }
      const info = { domicile, tokens: dealerTokens(dealer.names), city: dealer.city, state: dealer.state, knownSites, homeCoords: home, towPending: tow.pending,
        yardKnown: loc.cls === 'AT_YARD' || Number.isFinite(loc.leftYardAt), prevCls: loc.cls || null, lastDealerFix: loc.dealerFix || null };
      const cls = await classify(fix, info, run);
      const confirmed = observe(loc, { cls, source: fix ? fix.source : '', fixAt: fix ? fix.at : null },
        { dealer: dealer.label, city: dealer.city, site: domicile });
      if (confirmed) out.confirmed += 1;
      // Item 7.1: the last GPS point seen at the dealer, for the "moved away from the dealer" signal. It is cleared
      // once the unit is no longer confirmed at the dealer (left_dealer), so dealer A's point never judges dealer B.
      // A unit confirmed at the dealer without a point yet (e.g. before this shipped) is seeded from its first GPS
      // fix that gives no leave signal.
      if (loc.cls !== 'AT_DEALER') { if (loc.dealerFix) loc.dealerFix = null; }
      else if (fix && fix.kind === 'gps' && (cls === 'AT_DEALER' || (cls === 'UNKNOWN' && !loc.dealerFix))) loc.dealerFix = { lat: fix.lat, lng: fix.lng };
      const after = JSON.stringify(loc);
      if (after !== before) {
        S.setLocationState(unitId, loc, now);
        if (confirmed) out.changed.push(unitId);
      }
    } catch (e) {
      try { _logger(d).warn('[rt] location ' + unitId + ': ' + (e && e.message)); } catch (_) {}
    }
  }
  out.geocodes = run.geocodes;
  out.aperia = run.aperia;
  return out;
}

/** rtLocationOf(loc, now, staleMs) -> the row.rtLocation shape, or null when nothing is confirmed. */
function rtLocationOf(loc, now, staleMs) {
  if (!_isObj(loc) || !loc.cls) return null;
  const fixAt = Number.isFinite(loc.fixAt) ? loc.fixAt : null;
  const fresh = fixAt != null && now - fixAt <= staleMs;
  const cls = fresh ? loc.cls : 'UNKNOWN';
  const leftYardAt = Number.isFinite(loc.leftYardAt) ? loc.leftYardAt : null;
  const out = {
    cls, source: loc.source || '', fixAt, everAtDealer: !!loc.everAtDealer,
    arrivedAt: Number.isFinite(loc.arrivedAt) ? loc.arrivedAt : null,
    leftYard: leftYardAt != null && cls !== 'AT_YARD', leftYardAt: leftYardAt != null && cls !== 'AT_YARD' ? leftYardAt : null,
  };
  // Item 7.2: the first time this episode shows the unit at the dealer (its first arrived_dealer, or a left_dealer,
  // which means it was there before). Present only when known, so Autopilot can tell a repeat arrival from a first one.
  const seen = transitionsOf(loc, loc.episodeId || null).filter((t) => t.kind === 'arrived_dealer' || t.kind === 'left_dealer').map((t) => t.at);
  if (seen.length) out.firstAtDealerAt = Math.min(...seen);
  return out;
}

/**
 * stampRows(rows, deps) -> number of rows stamped. Synchronous; never throws. Copies the stored
 * location class onto each down row as row.rtLocation (Autopilot and canonical read it there).
 */
function stampRows(rows, deps) {
  const d = deps || {};
  let n = 0;
  try {
    const cfg = d.cfg || CFG.load(d.store ? { store: d.store } : undefined);
    if (!cfg.enabled || !cfg.location.enabled) return 0;
    const S = d.rtStore || require('./store');
    if (!S.ready()) return 0;
    const now = Number.isFinite(d.now) ? d.now : Date.now();
    const staleMs = cfg.location.staleHours * HOUR;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!_isObj(row) || !_isDown(row) || !row.equipmentId) continue;
      const st = S.getUnitState(_s(row.equipmentId).trim());
      const rl = rtLocationOf(st && st.location, now, staleMs);
      if (!rl) continue;
      row.rtLocation = rl;
      n += 1;
    }
  } catch (e) {
    try { _logger(d).warn('[rt] stampRows skipped: ' + (e && e.message)); } catch (_) {}
  }
  return n;
}

/** transitionsOf(loc, episodeId) -> the confirmed transitions of that episode (for build.js). */
function transitionsOf(loc, episodeId) {
  if (!_isObj(loc) || !Array.isArray(loc.transitions)) return [];
  return loc.transitions.filter((t) => _isObj(t) && t.episodeId === episodeId && Number.isFinite(t.at));
}

module.exports = {
  CLASSES, SITE_RE, GEOCODE_MAX, APERIA_MAX, APERIA_UNIT_GAP_MS, APERIA_MISS_TTL_MS,
  dealerTokens, geofenceKind, distanceMi, validGps, aapFix, dealerOf, classify, observe,
  refresh, stampRows, rtLocationOf, transitionsOf,
};
