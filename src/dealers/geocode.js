'use strict';
/**
 * dealers/geocode.js — Nominatim client for sites the locator does not list.
 *
 *   - serial queue, `minGapMs` 1100 between request starts (> 1 request/second)
 *   - identifying User-Agent, only nominatim.openstreetmap.org, 64 KB cap, 10 s timeout
 *   - disk cache `geocodeCache` per normalized address: hits forever, misses 7 days
 *   - network/HTTP errors are NOT cached (retry on the next search)
 *   - HTTP 429/403 opens a 10-minute circuit breaker (GEOCODE_PAUSED)
 *   - concurrent calls for the same key share one promise
 *
 * createGeocoder({httpGet, now, sleep, store, logger, userAgent, minGapMs}) ->
 *   { geocode(address) -> {ok:true, lat, lng, label, cached?} | {ok:true, miss:true}
 *                         | {ok:false, error:'GEOCODE_FAILED'|'GEOCODE_PAUSED'|'INVALID_ADDRESS'} }
 */
const { fetchJson } = require('./fetch-json');
const { inRange } = require('./geo');

const HOST = 'nominatim.openstreetmap.org';
const CACHE_KEY = 'geocodeCache';
const MAX_ENTRIES = 500;
const EVICT_COUNT = 100;
const MISS_TTL_MS = 7 * 24 * 3600 * 1000;
const BREAKER_MS = 10 * 60 * 1000;
const MIN_GAP_MS = 1100;

const _noop = () => {};

function normKey(address) {
  if (typeof address !== 'string') return '';
  return address.toLowerCase().replace(/\s+/g, ' ').replace(/^[\s,.;]+|[\s,.;]+$/g, '');
}

function _version() {
  try { return require('../../package.json').version || '0'; } catch (_) { return '0'; }
}

function createGeocoder(deps) {
  const d = deps || {};
  const now = d.now || Date.now;
  const sleep = d.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = d.logger || { info: _noop, warn: _noop, error: _noop, debug: _noop };
  const store = d.store || null;
  const minGap = Number.isFinite(d.minGapMs) ? d.minGapMs : MIN_GAP_MS;
  const userAgent = d.userAgent || ('FleetOperationsCenter/' + _version() + ' (internal fleet tool)');

  let chain = Promise.resolve();
  let lastStart = null;
  let breakerUntil = 0;
  const inflight = new Map();

  function _doc() {
    let doc = null;
    try { doc = store ? store.load(CACHE_KEY, null) : null; } catch (_) { doc = null; }
    if (!doc || doc.version !== 1 || !doc.entries || typeof doc.entries !== 'object') doc = { version: 1, entries: {} };
    return doc;
  }

  function _put(key, entry) {
    if (!store) return;
    try {
      const doc = _doc();
      const keys = Object.keys(doc.entries);
      if (keys.length >= MAX_ENTRIES && !doc.entries[key]) {
        keys.sort((a, b) => (doc.entries[a].at || 0) - (doc.entries[b].at || 0));
        for (const k of keys.slice(0, EVICT_COUNT)) delete doc.entries[k];
      }
      doc.entries[key] = entry;
      store.save(CACHE_KEY, doc);
    } catch (e) { log.warn('[geocode] cache not written: ' + (e && e.code || 'ERR')); }
  }

  function _cached(key) {
    const e = _doc().entries[key];
    if (!e || typeof e !== 'object') return null;
    if (Number.isFinite(e.lat) && Number.isFinite(e.lng)) return { ok: true, lat: e.lat, lng: e.lng, label: e.label || '', cached: true };
    if (e.miss === true && Number.isFinite(e.at) && now() - e.at < MISS_TTL_MS) return { ok: true, miss: true, cached: true };
    return null;
  }

  async function _request(address, key) {
    if (breakerUntil > now()) return { ok: false, error: 'GEOCODE_PAUSED' };
    if (lastStart != null) {
      const wait = minGap - (now() - lastStart);
      if (wait > 0) await sleep(wait);
    }
    lastStart = now();
    const url = 'https://' + HOST + '/search?format=jsonv2&limit=1&countrycodes=us,ca&q=' + encodeURIComponent(address);
    const r = await fetchJson(url, {
      maxBytes: 64 * 1024,
      timeoutMs: 10000,
      hosts: [HOST],
      httpGet: d.httpGet,
      headers: { 'User-Agent': userAgent, 'Accept-Language': 'en' },
    });
    if (!r.ok) {
      if (r.code === 'HTTP_429' || r.code === 'HTTP_403') {
        breakerUntil = now() + BREAKER_MS;
        log.warn('[geocode] paused: ' + r.code);
        return { ok: false, error: 'GEOCODE_PAUSED' };
      }
      log.warn('[geocode] request failed: ' + r.code);
      return { ok: false, error: 'GEOCODE_FAILED' };
    }
    if (!Array.isArray(r.json)) return { ok: false, error: 'GEOCODE_FAILED' };
    if (r.json.length === 0) {
      _put(key, { miss: true, at: now() });
      return { ok: true, miss: true };
    }
    const first = r.json[0];
    const lat = Number(first && first.lat);
    const lng = Number(first && first.lon);
    if (!first || !inRange(lat, lng)) return { ok: false, error: 'GEOCODE_FAILED' };
    const label = typeof first.display_name === 'string' ? first.display_name.slice(0, 200) : '';
    _put(key, { lat, lng, label, at: now() });
    return { ok: true, lat, lng, label };
  }

  function geocode(address) {
    const key = normKey(address);
    if (!key) return Promise.resolve({ ok: false, error: 'INVALID_ADDRESS' });
    const hit = _cached(key);
    if (hit) return Promise.resolve(hit);
    if (breakerUntil > now()) return Promise.resolve({ ok: false, error: 'GEOCODE_PAUSED' });
    if (inflight.has(key)) return inflight.get(key);
    const run = () => _request(address, key);
    const p = chain.then(run, run);
    chain = p.then(_noop, _noop);
    const tracked = p.then((v) => { inflight.delete(key); return v; }, (e) => {
      inflight.delete(key);
      log.warn('[geocode] failed: ' + (e && e.code || 'ERR'));
      return { ok: false, error: 'GEOCODE_FAILED' };
    });
    inflight.set(key, tracked);
    return tracked;
  }

  return { geocode, _breakerUntil: () => breakerUntil };
}

module.exports = { createGeocoder, normKey, HOST, MIN_GAP_MS };
