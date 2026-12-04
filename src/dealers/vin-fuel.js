'use strict';
/**
 * dealers/vin-fuel.js — fuel type as a feature (DESIGN 20, A12).
 *
 * Order of trust (resolve): (1) AAP `attributesText.fuelType`, (2) NHTSA vPIC VIN decode
 * (cached forever), (3) an explicit "CNG" in the model text, (4) unknown. Model text alone
 * never proves diesel. The cache `vinFuelCache` never expires (fuel does not change); a decode
 * with no answer is cached as {fuel:null} and retried after 30 days.
 *
 *   createVinFuel({store, httpPost, now, logger}) ->
 *     noteAsset(aaid, vin, rawFuel)      record an AAP fuel value once (never throws)
 *     applyToRow(row, {aaid, raw})       set row.fuelType / row.fuelSource from live > cache > model
 *     resolve(row)                       {value:'cng'|'diesel'|'ev'|'unknown', source:'AAP'|'VIN'|'model'|''}
 *     decodeBatch(vins)                  one vPIC request (<= 50 VINs)
 *     afterSync(rows)                    decode down rows still without fuel (<= 50 VINs, one request)
 */
const https = require('https');
const { normalizeFuel } = require('./fuel-normalize');

const CACHE_KEY = 'vinFuelCache';
const MAX_ENTRIES = 5000;
const MAX_VINS = 50;
const RETRY_NULL_MS = 30 * 24 * 3600 * 1000;
const VIN_RE = /^[A-HJ-NPR-Z0-9]{17}$/;
const VPIC_HOST = 'vpic.nhtsa.dot.gov';
const VPIC_URL = 'https://' + VPIC_HOST + '/api/vehicles/DecodeVINValuesBatch/';

const _noop = () => {};

/** Default form POST (https only). Injected in tests. */
function defaultHttpPost(url, opts) {
  const o = opts || {};
  const maxBytes = o.maxBytes || 256 * 1024;
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    const req = https.request(url, {
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(o.body || ''),
        Accept: 'application/json',
      }, o.headers || {}),
    }, (res) => {
      const chunks = []; let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { const e = new Error('TOO_LARGE'); e.code = 'TOO_LARGE'; req.destroy(); done(reject, e); return; }
        chunks.push(c);
      });
      res.on('end', () => done(resolve, { status: res.statusCode, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', (e) => done(reject, e));
    });
    req.setTimeout(o.timeoutMs || 10000, () => { const e = new Error('TIMEOUT'); e.code = 'TIMEOUT'; req.destroy(); done(reject, e); });
    req.on('error', (e) => done(reject, e));
    req.write(o.body || '');
    req.end();
  });
}

function _fuelOfVpic(rec) {
  const hay = [rec && rec.FuelTypePrimary, rec && rec.FuelTypeSecondary].filter((s) => typeof s === 'string' && s).join(' | ');
  if (/natural gas|cng/i.test(hay)) return 'CNG';
  if (/diesel/i.test(hay)) return 'Diesel';
  if (/electric/i.test(hay)) return 'EV';
  return null;
}

function createVinFuel(deps) {
  const d = deps || {};
  const now = d.now || Date.now;
  const log = d.logger || { info: _noop, warn: _noop, error: _noop, debug: _noop };
  const store = d.store || null;
  let mem = null;

  function _doc() {
    if (mem) return mem;
    let doc = null;
    try { doc = store ? store.load(CACHE_KEY, null) : null; } catch (_) { doc = null; }
    if (!doc || doc.version !== 1) doc = { version: 1, byVin: {}, byAaid: {} };
    if (!doc.byVin || typeof doc.byVin !== 'object') doc.byVin = {};
    if (!doc.byAaid || typeof doc.byAaid !== 'object') doc.byAaid = {};
    mem = doc;
    return mem;
  }

  function _evict(map) {
    const keys = Object.keys(map);
    if (keys.length <= MAX_ENTRIES) return;
    keys.sort((a, b) => (map[a].at || 0) - (map[b].at || 0));
    for (const k of keys.slice(0, keys.length - MAX_ENTRIES)) delete map[k];
  }

  function _save() {
    if (!store) return;
    try {
      const doc = _doc();
      _evict(doc.byVin); _evict(doc.byAaid);
      store.save(CACHE_KEY, doc);
    } catch (e) { log.warn('[vin-fuel] cache not written: ' + (e && e.code || 'ERR')); }
  }

  const _vinKey = (vin) => (typeof vin === 'string' && VIN_RE.test(vin.trim().toUpperCase()) ? vin.trim().toUpperCase() : '');

  /** Record the AAP fuel value for an asset once; fuel never changes, so an existing entry is kept. */
  function noteAsset(aaid, vin, rawFuel) {
    try {
      const fuel = normalizeFuel(rawFuel);
      if (!fuel) return false;
      const doc = _doc();
      let changed = false;
      const at = now();
      const entry = { fuel, raw: String(rawFuel).slice(0, 40), at, src: 'AAP' };
      if (aaid && typeof aaid === 'string' && !(doc.byAaid[aaid] && doc.byAaid[aaid].fuel === fuel && doc.byAaid[aaid].src === 'AAP')) {
        doc.byAaid[aaid] = entry; changed = true;
      }
      const vk = _vinKey(vin);
      if (vk && !(doc.byVin[vk] && doc.byVin[vk].fuel === fuel && doc.byVin[vk].src === 'AAP')) {
        doc.byVin[vk] = entry; changed = true;
      }
      if (changed) _save();
      return changed;
    } catch (_) { return false; }
  }

  function _cached(row, aaid) {
    const doc = _doc();
    const id = aaid || (row && (row.assetId || row.aaid)) || '';
    const a = id && doc.byAaid[id];
    if (a && a.fuel) return { fuel: a.fuel, source: a.src || 'AAP' };
    const vk = _vinKey(row && row.vin);
    const v = vk && doc.byVin[vk];
    if (v && v.fuel) return { fuel: v.fuel, source: v.src || 'VIN' };
    return null;
  }

  /** live raw AAP fuel > aaid cache > vin cache > model text. Never throws. */
  function applyToRow(row, o) {
    if (!row || typeof row !== 'object') return row;
    try {
      const opts = o || {};
      const live = normalizeFuel(opts.raw);
      if (live) {
        noteAsset(opts.aaid || row.assetId, row.vin, opts.raw);
        row.fuelType = live; row.fuelSource = 'AAP';
        return row;
      }
      const c = _cached(row, opts.aaid);
      if (c) { row.fuelType = c.fuel; row.fuelSource = c.source; return row; }
      if (/\bCNG\b/i.test(String(row.model || ''))) { row.fuelType = 'CNG'; row.fuelSource = 'model'; return row; }
      if (row.fuelType === undefined) row.fuelType = '';
      if (row.fuelSource === undefined) row.fuelSource = '';
    } catch (e) { log.warn('[vin-fuel] applyToRow failed: ' + (e && e.code || 'ERR')); }
    return row;
  }

  function resolve(row) {
    const r = row || {};
    const lower = (f) => String(f).toLowerCase();
    if (r.fuelType && r.fuelSource === 'AAP') return { value: lower(r.fuelType), source: 'AAP' };
    const c = _cached(r);
    if (c) return { value: lower(c.fuel), source: c.source };
    if (/\bCNG\b/i.test(String(r.model || ''))) return { value: 'cng', source: 'model' };
    return { value: 'unknown', source: '' };
  }

  /** One vPIC batch request (<= 50 VINs). Results are cached forever; "no answer" is retried after 30 days. */
  async function decodeBatch(vins, opts) {
    const o = opts || {};
    const list = [];
    for (const v of Array.isArray(vins) ? vins : []) {
      const k = _vinKey(v);
      if (k && !list.includes(k)) list.push(k);
      if (list.length >= MAX_VINS) break;
    }
    if (!list.length) return { ok: true, decoded: 0, sent: 0 };
    const post = d.httpPost || defaultHttpPost;
    let res;
    try {
      res = await post(VPIC_URL, {
        body: 'format=json&data=' + list.map(encodeURIComponent).join(';'),
        timeoutMs: o.timeoutMs || 10000,
        maxBytes: 256 * 1024,
      });
    } catch (e) {
      log.warn('[vin-fuel] vPIC request failed: ' + (e && e.code || 'ERR'));
      return { ok: false, code: 'NETWORK' };
    }
    if (!res || res.status !== 200) return { ok: false, code: 'HTTP_' + (res && res.status) };
    let json;
    try { json = JSON.parse(String(res.body || '')); } catch (_) { return { ok: false, code: 'BAD_JSON' }; }
    if (!json || !Array.isArray(json.Results)) return { ok: false, code: 'BAD_SHAPE' };
    const sent = new Set(list);
    const doc = _doc();
    const at = now();
    let decoded = 0;
    for (const rec of json.Results) {
      const vin = rec && typeof rec.VIN === 'string' ? rec.VIN.trim().toUpperCase() : '';
      if (!vin || !sent.has(vin)) continue;
      const fuel = _fuelOfVpic(rec);
      doc.byVin[vin] = fuel
        ? { fuel, raw: String(rec.FuelTypePrimary || '').slice(0, 40), at, src: 'VIN' }
        : { fuel: null, at, src: 'VIN' };
      if (fuel) decoded++;
    }
    _save();
    return { ok: true, decoded, sent: list.length };
  }

  /** VINs of DOWN rows that still have no fuel and no usable cache entry. */
  function pendingVins(rows) {
    const doc = _doc();
    const out = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || !/unavail/i.test(String(r.lifecycleState || ''))) continue;
      if (r.fuelType) continue;
      const vk = _vinKey(r.vin);
      if (!vk || out.includes(vk)) continue;
      const e = doc.byVin[vk];
      if (e && (e.fuel || (Number.isFinite(e.at) && now() - e.at < RETRY_NULL_MS))) continue;
      out.push(vk);
      if (out.length >= MAX_VINS) break;
    }
    return out;
  }

  /** After a fleet sync: decode down rows without fuel (<= 50 VINs, one request; steady state zero). */
  async function afterSync(rows) {
    try {
      // Never reach the real vPIC host from a test run that did not inject httpPost.
      if (!d.httpPost && process.env.VITEST) return { ok: true, sent: 0, skipped: 'TEST_ENV' };
      const vins = pendingVins(rows);
      if (!vins.length) return { ok: true, sent: 0 };
      const r = await decodeBatch(vins);
      if (r.ok) for (const row of rows) { if (row && !row.fuelType) applyToRow(row); }
      return r;
    } catch (e) {
      log.warn('[vin-fuel] afterSync failed: ' + (e && e.code || 'ERR'));
      return { ok: false, code: 'ERR' };
    }
  }

  return { noteAsset, applyToRow, resolve, decodeBatch, pendingVins, afterSync, _doc };
}

let _singleton = null;
function getVinFuel() {
  if (_singleton) return _singleton;
  let logger = null;
  try { logger = require('../utils/logger')('vin-fuel'); } catch (_) { logger = null; }
  _singleton = createVinFuel({ store: require('../store'), logger: logger || undefined });
  return _singleton;
}

module.exports = { createVinFuel, getVinFuel, defaultHttpPost, VPIC_URL, VPIC_HOST, VIN_RE };
