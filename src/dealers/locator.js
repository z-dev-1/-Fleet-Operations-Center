'use strict';
/**
 * dealers/locator.js — live OEM Dealer Locator (public JSON), main process only.
 *
 * On demand only (no timer, nothing fetches at app start): 10-minute memory
 * reuse, single-flight, disk offline copy (`dealerLocatorCache`), validation
 * and caps. All deps are injectable so tests need no network and no real store.
 *
 *   createLocator(deps) -> {ensureFresh, peek, listForOrigin, candidatesForPick,
 *                           dealerByName, siteInfo, onsiteVendor, openUnits}
 *   getLocator()          lazily built singleton with real deps
 *
 * deps: { httpGet, now, store, geocoder, fleetRows(), logger, ttlMs,
 *         flags() -> byKey doc, settings() -> {capacity,...} }
 */
const { fetchJson } = require('./fetch-json');
const { validateData, validateCounts, SITE_RE } = require('./validate');
const { dealerKey, normName, routeOf, networkOf } = require('./route');
const { phonesOf } = require('./phone');
const { miles, inRange } = require('./geo');

const LOCATOR_HOST = 'd8k3pklqid03v.cloudfront.net';
const DATA_URL = 'https://' + LOCATOR_HOST + '/data.json';
const COUNTS_URL = 'https://' + LOCATOR_HOST + '/dealer_counts.json';
const LOCATOR_PAGE_URL = 'https://' + LOCATOR_HOST + '/';
const CACHE_KEY = 'dealerLocatorCache';
const DATA_MAX_BYTES = 5 * 1024 * 1024;
const COUNTS_MAX_BYTES = 1024 * 1024;
const FETCH_TIMEOUT_MS = 15000;
const FORCE_MIN_GAP_MS = 15000;
const DEFAULT_TTL_MS = 600000;
const DEFAULT_CAPACITY = 4;
const UNIT_TYPES = ['tractor', 'trailer', 'hostler'];
const NETWORKS = ['volvo', 'paccar', 'dtna', 'independent'];
const MODES = ['site', 'address', 'latlng', 'unit'];

const QUERY_KEYS = ['mode', 'siteCode', 'address', 'lat', 'lng', 'unitId', 'unitType', 'filters'];
const FILTER_KEYS = ['show', 'radiusMi', 'networks', 'reach', 'mobile', 'cng', 'hideFull'];

const _noop = () => {};
const _nullLogger = { info: _noop, warn: _noop, error: _noop, debug: _noop };

/**
 * validateQuery(q) -> {ok:true, query} | {ok:false, code:'INVALID_INPUT', field}
 * Same strictness at the IPC boundary and inside the module (DESIGN 3.5).
 */
function validateQuery(q) {
  const bad = (field) => ({ ok: false, code: 'INVALID_INPUT', field });
  if (!q || typeof q !== 'object' || Array.isArray(q)) return bad('query');
  for (const k of Object.keys(q)) if (!QUERY_KEYS.includes(k)) return bad(k);
  if (!MODES.includes(q.mode)) return bad('mode');
  const out = { mode: q.mode };
  if (q.mode === 'site') {
    if (typeof q.siteCode !== 'string' || !SITE_RE.test(q.siteCode)) return bad('siteCode');
    out.siteCode = q.siteCode.toUpperCase();
  } else if (q.mode === 'address') {
    // eslint-disable-next-line no-control-regex
    if (typeof q.address !== 'string' || q.address.length < 3 || q.address.length > 200 || /[\u0000-\u001f\u007f]/.test(q.address)) return bad('address');
    out.address = q.address;
  } else if (q.mode === 'latlng') {
    if (typeof q.lat !== 'number' || typeof q.lng !== 'number' || !inRange(q.lat, q.lng)) return bad('lat');
    out.lat = q.lat; out.lng = q.lng;
  } else if (q.mode === 'unit') {
    if (typeof q.unitId !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(q.unitId)) return bad('unitId');
    out.unitId = q.unitId;
  }
  out.unitType = UNIT_TYPES.includes(q.unitType) ? q.unitType : null;
  const f = q.filters == null ? {} : q.filters;
  if (typeof f !== 'object' || Array.isArray(f)) return bad('filters');
  for (const k of Object.keys(f)) if (!FILTER_KEYS.includes(k)) return bad('filters.' + k);
  let radius = Number.isFinite(f.radiusMi) ? Math.round(f.radiusMi) : 60;
  radius = Math.max(5, Math.min(300, radius));
  out.filters = {
    show: f.show === 'all' ? 'all' : 'eligible',
    radiusMi: radius,
    networks: Array.isArray(f.networks) ? f.networks.filter((n) => NETWORKS.includes(n)) : [],
    reach: f.reach === true,
    mobile: f.mobile === true,
    cng: f.cng === true,
    hideFull: f.hideFull === true,
  };
  return { ok: true, query: out };
}

function _prefLabel(p) {
  if (!p || p === '0') return '';
  if (p === 'C') return 'CUMMINS/EATON';
  if (p === 'S') return 'SPECIALIST';
  return 'PREF #' + p;
}

function _prefRank(p) {
  if (/^[1-9]$/.test(p)) return Number(p);
  if (p === 'C' || p === 'S') return 50;
  return 99;
}

function _buildIndex(state) {
  const idx = {
    byKey: new Map(), byName: new Map(), assignBySite: new Map(), assignByDealer: new Map(),
    countsByKey: new Map(),
  };
  for (const d of state.data.dealers) { idx.byKey.set(d.key, d); idx.byName.set(d.name, d); }
  for (const a of state.data.assignments) {
    if (!idx.assignBySite.has(a.site)) idx.assignBySite.set(a.site, []);
    idx.assignBySite.get(a.site).push(a);
    if (!idx.assignByDealer.has(a.dealer)) idx.assignByDealer.set(a.dealer, []);
    idx.assignByDealer.get(a.dealer).push(a);
  }
  const map = state.counts && state.counts.map;
  if (map) {
    for (const n of Object.keys(map)) {
      const k = dealerKey(n);
      if (k && !idx.countsByKey.has(k)) idx.countsByKey.set(k, map[n]);
    }
  }
  state.idx = idx;
  return state;
}

function createLocator(deps) {
  const d = deps || {};
  const now = d.now || Date.now;
  const log = d.logger || _nullLogger;
  const ttlMs = Number.isFinite(d.ttlMs) ? d.ttlMs : DEFAULT_TTL_MS;
  const store = d.store || null;

  let state = null;        // {data, counts, fetchedAt, idx}
  let lastOkAt = null;     // ms of the last accepted data.json fetch this process
  let lastForceAt = null;
  let offline = false;
  let lastRejected = null;
  let inflight = null;
  let diskTried = false;

  function _loadDisk() {
    if (diskTried) return;
    diskTried = true;
    if (!store) return;
    try {
      const doc = store.load(CACHE_KEY, null);
      if (!doc || doc.version !== 1 || !doc.data || !Array.isArray(doc.data.dealers)
        || !Array.isArray(doc.data.assignments) || !doc.data.sites) return;
      state = _buildIndex({
        data: doc.data,
        counts: doc.counts && doc.counts.map ? doc.counts : null,
        fetchedAt: doc.fetchedAt || null,
      });
    } catch (e) { log.warn('[dealers] disk copy unreadable: ' + (e && e.code || 'ERR')); }
  }

  function _meta(extra) {
    if (!state) return Object.assign({ ok: false, error: 'NO_DATA', offline: true }, extra || {});
    const fetchedMs = state.fetchedAt ? Date.parse(state.fetchedAt) : NaN;
    const m = {
      ok: true,
      offline,
      dealersUpdated: state.data.lastUpdated || null,
      countsUpdated: state.counts ? (state.counts.lastUpdated || null) : null,
      fetchedAt: state.fetchedAt || null,
      ageMs: Number.isFinite(fetchedMs) ? Math.max(0, now() - fetchedMs) : null,
      dealerCount: state.data.dealers.length,
      countsAvailable: !!(state.counts && state.counts.map),
    };
    if (lastRejected) m.rejected = lastRejected;
    return Object.assign(m, extra || {});
  }

  function _persist() {
    if (!store || !state) return;
    try {
      store.save(CACHE_KEY, { version: 1, fetchedAt: state.fetchedAt, data: state.data, counts: state.counts });
    } catch (e) { log.warn('[dealers] disk copy not written: ' + (e && e.code || 'ERR')); }
  }

  async function _doFetch() {
    const httpGet = d.httpGet;
    const [dr, cr] = await Promise.all([
      fetchJson(DATA_URL, { maxBytes: DATA_MAX_BYTES, timeoutMs: FETCH_TIMEOUT_MS, hosts: [LOCATOR_HOST], httpGet }),
      fetchJson(COUNTS_URL, { maxBytes: COUNTS_MAX_BYTES, timeoutMs: FETCH_TIMEOUT_MS, hosts: [LOCATOR_HOST], httpGet }),
    ]);
    let accepted = null;
    lastRejected = null;
    if (dr.ok) {
      const v = validateData(dr.json);
      if (!v.ok) lastRejected = v.code;
      else if (v.stats.dealers < 50) lastRejected = 'NO_VALID_DEALERS';
      else if (state && v.stats.dealers < state.data.dealers.length * 0.5) lastRejected = 'SUSPICIOUS_SHRINK';
      else accepted = v;
    } else {
      lastRejected = dr.code;
    }
    if (!accepted) {
      offline = true;
      log.warn('[dealers] data.json not used: ' + lastRejected);
      return _meta();
    }
    let counts = state ? state.counts : null;
    if (cr.ok) {
      const vc = validateCounts(cr.json);
      if (vc.ok) {
        counts = {
          map: vc.counts, lastUpdated: vc.lastUpdated, totalOpen: vc.totalOpen,
          fetchedAt: new Date(now()).toISOString(),
        };
      } else {
        log.warn('[dealers] counts rejected: ' + vc.code);
      }
    } else {
      log.warn('[dealers] counts fetch failed: ' + cr.code);
    }
    state = _buildIndex({ data: accepted.data, counts, fetchedAt: new Date(now()).toISOString() });
    lastOkAt = now();
    offline = false;
    _persist();
    return _meta();
  }

  /** ensureFresh({force}) -> Meta. Single-flight; 10-minute memory reuse. */
  async function ensureFresh(opts) {
    const o = opts || {};
    _loadDisk();
    const t = now();
    let force = o.force === true;
    if (force) {
      if (lastForceAt != null && t - lastForceAt < FORCE_MIN_GAP_MS && state) return _meta();
      lastForceAt = t;
    }
    if (!force && state && lastOkAt != null && t - lastOkAt < ttlMs) return _meta();
    if (inflight) return inflight;
    inflight = _doFetch().then((m) => { inflight = null; return m; }, (e) => {
      inflight = null;
      offline = true;
      log.warn('[dealers] refresh failed: ' + (e && e.code || 'ERR'));
      return _meta();
    });
    return inflight;
  }

  function _flags() {
    try {
      const doc = d.flags ? d.flags() : null;
      return (doc && doc.byKey) || {};
    } catch (_) { return {}; }
  }

  function _capacity() {
    try {
      const s = d.settings ? d.settings() : null;
      const c = s && Number(s.capacity);
      return Number.isInteger(c) && c >= 1 && c <= 20 ? c : DEFAULT_CAPACITY;
    } catch (_) { return DEFAULT_CAPACITY; }
  }

  function _ownOpen() {
    const out = new Map();
    let rows = [];
    try { rows = (d.fleetRows && d.fleetRows()) || []; } catch (_) { rows = []; }
    for (const r of rows) {
      if (!r || !r.workRequestId || !/unavail/i.test(String(r.lifecycleState || ''))) continue;
      const k = dealerKey(String(r.vendor || ''));
      if (k) out.set(k, (out.get(k) || 0) + 1);
    }
    return out;
  }

  /** open units at a dealer: max(UMDB count, own open dealer WRs); null = counts unavailable. */
  function _openFn() {
    if (!state || !state.counts || !state.counts.map) return () => null;
    const own = _ownOpen();
    const map = state.counts.map;
    return (dealer) => {
      let c = Object.prototype.hasOwnProperty.call(map, dealer.name) ? map[dealer.name] : state.idx.countsByKey.get(dealer.key);
      if (!Number.isInteger(c)) c = 0;
      return Math.max(c, own.get(dealer.key) || 0);
    };
  }

  function openUnits(name) {
    if (!state) return null;
    const dealer = state.idx.byName.get(name) || state.idx.byKey.get(dealerKey(name));
    if (!dealer) return null;
    return _openFn()(dealer);
  }

  function siteInfo(code) {
    if (!state || typeof code !== 'string') return null;
    const s = state.data.sites[code.toUpperCase()];
    if (!s) return null;
    const assigns = (state.idx.assignBySite.get(s.code) || []).map((a) => {
      const dl = state.idx.byKey.get(a.dealer);
      return { dealer: a.dealer, name: dl ? dl.name : a.dealer, preference: a.preference };
    });
    return Object.assign({}, s, { assignments: assigns });
  }

  function onsiteVendor(code) {
    if (!state || typeof code !== 'string') return [];
    const out = [];
    for (const a of (state.idx.assignBySite.get(code.toUpperCase()) || [])) {
      if (a.preference !== '0') continue;
      const dl = state.idx.byKey.get(a.dealer);
      if (dl && !out.includes(dl.name)) out.push(dl.name);
    }
    return out;
  }

  /** dealerByName(name, {siteCode}) -> {dealer|null, ambiguous:[names<=5]} (deterministic, never guesses). */
  function dealerByName(name, opts) {
    const none = { dealer: null, ambiguous: [] };
    if (!state || typeof name !== 'string' || !name.trim()) return none;
    const siteCode = opts && typeof opts.siteCode === 'string' ? opts.siteCode.toUpperCase() : '';
    const all = state.data.dealers;
    const q = normName(name);
    if (!q) return none;
    const assignedHere = new Set(siteCode ? (state.idx.assignBySite.get(siteCode) || []).map((a) => a.dealer) : []);
    const tiers = [
      (x) => x.name === name,
      (x) => x.key.replace(/#\d+$/, '') === q,
      (x) => x.key.startsWith(q),
      (x) => {
        const toks = q.split(' ').filter((t) => t.length >= 3);
        if (!toks.length) return false;
        const set = new Set(x.key.split(' '));
        return toks.every((t) => set.has(t));
      },
      (x) => normName(x.name.split(/\s+[-\u2013]\s+/)[0] + ' ' + x.city) === q,
    ];
    for (const test of tiers) {
      let hits = all.filter(test);
      if (!hits.length) continue;
      if (siteCode && hits.length > 1) {
        const narrowed = hits.filter((x) => assignedHere.has(x.key));
        if (narrowed.length) hits = narrowed;
      }
      if (hits.length === 1) return { dealer: hits[0], ambiguous: [] };
      return { dealer: null, ambiguous: hits.slice(0, 5).map((x) => x.name) };
    }
    return none;
  }

  /** Meta without fetching (loads the disk copy once). */
  function status() {
    _loadDisk();
    return _meta();
  }

  function _snapshotView() {
    if (!state) return null;
    return {
      dealers: state.data.dealers,
      sites: state.data.sites,
      assignments: state.data.assignments,
      counts: state.counts,
      lastUpdated: state.data.lastUpdated,
      fetchedAt: state.fetchedAt,
      offline,
      dealerByName,
      siteInfo,
      onsiteVendor,
      openUnits,
    };
  }

  /** Sync read of the current snapshot; never fetches (AI prompts, tool registry). */
  function peek() {
    _loadDisk();
    return _snapshotView();
  }

  function _cardOf(dealer, ctx) {
    const route = routeOf(dealer);
    const flag = Object.assign({ on: true, st: 'normal', stars: null, note: '' }, ctx.flags[dealer.key] || {});
    const open = ctx.open(dealer);
    const pref = ctx.prefs.has(dealer.key) ? ctx.prefs.get(dealer.key) : null;
    const mi = dealer.geo && ctx.origin ? miles(ctx.origin, dealer.geo) : null;
    let excludedWhy = null;
    if (flag.on === false) excludedWhy = 'Turned off by you';
    else if (flag.st === 'dnu') excludedWhy = 'Marked Do not use';
    return {
      key: dealer.key,
      name: dealer.name,
      address: dealer.address,
      city: dealer.city,
      state: dealer.state,
      geo: dealer.geo,
      phone: dealer.phone.length > 60 ? dealer.phone.slice(0, 60) : dealer.phone,
      email: dealer.email,
      poc: dealer.poc,
      hours: dealer.hours,
      unitTypes: dealer.unitTypes,
      tags: dealer.tags,
      miles: mi == null ? null : Math.round(mi * 10) / 10,
      openUnits: open,
      full: open != null && open >= ctx.capacity,
      pref,
      prefLabel: _prefLabel(pref),
      integrated: route.integrated,
      method: route.method,
      routeText: route.label,
      phones: phonesOf(dealer.phone),
      mobile: dealer.tags.includes('mobile'),
      cng: dealer.tags.includes('cng'),
      network: networkOf(dealer),
      networkMatch: false,
      isNearest: false,
      isOverride: false,
      isAutoPick: false,
      flag: { on: flag.on !== false, st: flag.st || 'normal', stars: flag.stars == null ? null : flag.stars, note: flag.note || '' },
      excludedWhy,
    };
  }

  /** The origin for a validated query. Extended with geocode origins in a later slice. */
  async function _resolveOrigin(query) {
    if (query.mode === 'site') {
      const info = siteInfo(query.siteCode);
      if (info && info.geo) {
        return {
          origin: { kind: 'locator', label: info.code, geo: info.geo, how: 'locator', siteCode: info.code },
        };
      }
      return { origin: { kind: 'none', label: query.siteCode, geo: null, how: 'none', reason: 'SITE_NOT_IN_LOCATOR' } };
    }
    return { origin: { kind: 'none', label: '', geo: null, how: 'none', reason: 'MODE_NOT_SUPPORTED' } };
  }

  /** listForOrigin(query) -> Result (DESIGN 3.1). */
  async function listForOrigin(rawQuery) {
    const v = validateQuery(rawQuery);
    if (!v.ok) return v;
    const query = v.query;
    const meta = await ensureFresh();
    if (!state) return { ok: false, code: 'NO_DATA', meta };
    const resolved = await _resolveOrigin(query);
    if (resolved.error) return Object.assign({ ok: false, meta }, resolved.error);
    const origin = resolved.origin;
    const unitType = query.unitType || resolved.unitType || 'tractor';
    const f = query.filters;
    const siteCode = origin.siteCode || null;
    const prefs = new Map();
    if (siteCode) {
      for (const a of (state.idx.assignBySite.get(siteCode) || [])) {
        const cur = prefs.get(a.dealer);
        if (cur == null || _prefRank(a.preference) < _prefRank(cur)) prefs.set(a.dealer, a.preference);
      }
    }
    const ctx = { origin: origin.geo, flags: _flags(), open: _openFn(), capacity: _capacity(), prefs };
    const cards = [];
    for (const dealer of state.data.dealers) {
      if (!dealer.geo || dealer.rating === '0' || dealer.onsiteOnly) continue;
      if (dealer.unitTypes.length && !dealer.unitTypes.includes(unitType)) continue;
      const card = _cardOf(dealer, ctx);
      if (card.excludedWhy && f.show !== 'all') continue;
      if (card.miles == null || card.miles > f.radiusMi) continue;
      if (f.reach && !card.integrated) continue;
      if (f.mobile && !card.mobile) continue;
      if (f.cng && !card.cng) continue;
      if (f.networks.length && !f.networks.includes(card.network)) continue;
      if (f.hideFull && card.full) continue;
      cards.push(card);
    }
    cards.sort((a, b) => (a.full - b.full) || (a.miles - b.miles) || a.name.localeCompare(b.name));
    const nearest = cards.find((c) => !c.full && !c.excludedWhy);
    if (nearest) nearest.isNearest = true;
    return {
      ok: true,
      meta,
      origin,
      onsite: siteCode ? onsiteVendor(siteCode) : [],
      dealers: cards,
      autoPick: null,
      override: null,
      primaryVendor: null,
    };
  }

  /** Candidates for the pure pick (DESIGN 5.3 shape), sync on the snapshot. */
  function candidatesForPick(origin) {
    if (!state) return [];
    const siteCode = origin && origin.kind === 'locator' && origin.siteCode ? origin.siteCode : null;
    const prefs = new Map();
    if (siteCode) {
      for (const a of (state.idx.assignBySite.get(siteCode) || [])) {
        const cur = prefs.get(a.dealer);
        if (cur == null || _prefRank(a.preference) < _prefRank(cur)) prefs.set(a.dealer, a.preference);
      }
    }
    const out = [];
    for (const dl of state.data.dealers) {
      if (!dl.geo) continue;
      out.push({
        key: dl.key,
        name: dl.name,
        geo: dl.geo,
        city: dl.city,
        state: dl.state,
        address: dl.address,
        phone: dl.phone,
        poc: dl.poc,
        rating: dl.rating,
        tags: dl.tags,
        unitTypes: dl.unitTypes,
        makes: dl.makes,
        allMakes: dl.allMakes,
        onsiteOnly: dl.onsiteOnly,
        pref: prefs.has(dl.key) ? prefs.get(dl.key) : null,
        integrated: routeOf(dl).integrated,
      });
    }
    return out;
  }

  return {
    ensureFresh, status, peek, listForOrigin, candidatesForPick, dealerByName, siteInfo, onsiteVendor, openUnits,
    _state: () => state,
  };
}

let _singleton = null;
function getLocator() {
  if (_singleton) return _singleton;
  const store = require('../store');
  let logger = null;
  try { logger = require('../utils/logger')('dealers'); } catch (_) { logger = null; }
  _singleton = createLocator({
    store,
    logger,
    fleetRows: () => {
      const f = store.load('fleetData', null);
      return f && Array.isArray(f.rows) ? f.rows : [];
    },
  });
  return _singleton;
}

function _resetSingleton() { _singleton = null; }

module.exports = {
  createLocator, getLocator, validateQuery, _resetSingleton,
  DATA_URL, COUNTS_URL, LOCATOR_PAGE_URL, LOCATOR_HOST, CACHE_KEY,
};
