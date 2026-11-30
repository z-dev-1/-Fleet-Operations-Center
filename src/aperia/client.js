'use strict';
/**
 * src/aperia/client.js — READ-ONLY Aperia client on top of transport.getJson (GET, allow-listed paths).
 *
 * - _get: one session.reauth + one retry on APERIA_SESSION_EXPIRED / APERIA_SIGNIN_REQUIRED; concurrent
 *   callers share the reauth.
 * - Unit index (memory only): unitKey -> vehicle id, built from /vehicles pages on the first lookup,
 *   reused for C.INDEX_TTL_MS, rebuilt once on a miss when older than C.INDEX_MISS_REBUILD_MS.
 * - Scoped reads (toggle "Aperia: fetch only my domiciles/operators", src/aperia/scope-pref.js, default
 *   ON): listIssues and buildIndex search each fleet domicile's account (accountId=) and each non-AZNG
 *   operator group (vehicleGroupId=) resolved by src/aperia/account-scope.js, merge, de-duplicate by
 *   vehicle id and keep the fleet's units. Fleet units those searches miss: a per-unit /vehicles search
 *   (account-scope.js), and only if that cannot be verified one full learning pull. Unverified server filtering or a non-fatal error -> today's full
 *   pull for that call, and the scope stays off until its next rebuild. The WebSocket alert path and
 *   getVehicle(id) are not scoped.
 * - Bulk / full-fleet tire pulls run a worker pool of C.CONCURRENCY.
 * - DTNA cross-link reads the dtna case cache (src/dtna/store) only; never the DTNA client or session.
 * Logs carry op names, counts, codes and ms only.
 */
const C = require('./constants');
const P = require('./parsers');
const { normUnit } = require('../dtna/join');
const { fmtEt } = require('./rules');
const { safeErr } = require('./redact');
const log = require('../utils/logger')('aperia');

// Test seam: { transport, session, dtnaStore, now, scopePref, store (fleetData rows for the scope) }.
let _deps = {};
function _setDeps(d) { _deps = d || {}; }
function _transport() { return _deps.transport || require('./transport'); }
function _session() { return _deps.session || require('./session'); }
function _dtnaStore() { return _deps.dtnaStore || require('../dtna/store'); }
function _scopePref() { return _deps.scopePref || require('./scope-pref'); }
function _accountScope() { return require('./account-scope'); }
function _fleetScope() { return require('./fleet-scope'); }
function _now() { return typeof _deps.now === 'function' ? _deps.now() : Date.now(); }

const FATAL = new Set(['APERIA_SIGNIN_REQUIRED', 'APERIA_SESSION_EXPIRED']);
// Codes a scoped read passes through unchanged; any other failure falls back to the full pull.
const SCOPE_STOP = new Set(['APERIA_SIGNIN_REQUIRED', 'APERIA_SESSION_EXPIRED', 'APERIA_CANCELLED']);

// ── GET with one reauth + one retry ────────────────────────────────────────
let _reauthP = null;
let _authGen = 0;

function _reauth(ctx) {
  if (!_reauthP) {
    _reauthP = Promise.resolve()
      .then(() => _session().reauth(ctx))
      .then((r) => { if (r && r.ok) _authGen++; return r; })
      .catch((e) => { log.warn('[aperia] reauth', safeErr(e)); return { ok: false, code: 'APERIA_SESSION_EXPIRED' }; })
      .finally(() => { _reauthP = null; });
  }
  return _reauthP;
}

/**
 * _get(path, ctx) -> transport result; on APERIA_SESSION_EXPIRED (a 401) or APERIA_SIGNIN_REQUIRED (no
 * Bearer held, e.g. it expired in memory): reauth once (a hidden background sign-in), retry once.
 */
async function _get(apiPath, ctx) {
  const gen = _authGen;
  const r = await _transport().getJson(apiPath);
  if (r && !r.ok && FATAL.has(r.code)) {
    if (_authGen === gen) {
      const a = await _reauth(ctx);
      if (!a || !a.ok) return { ok: false, code: r.code };
    }
    return _transport().getJson(apiPath);
  }
  return r;
}

function _aborted(signal) { return !!(signal && signal.aborted); }

/**
 * _allPages(pathFn, parse, {ctx, signal, maxPages}) -> { ok:true, rows, totalPages, totalElements, totalUnfiltered } | { ok:false, code }
 * totalUnfiltered: page 0's totalUnfilteredElements (null when absent). maxPages (default C.MAX_PAGES)
 * caps the pages read; the per-unit search uses 1.
 */
async function _allPages(pathFn, parse, opts) {
  const o = opts || {};
  const rows = [];
  let totalPages = 1;
  let totalElements = 0;
  let totalUnfiltered = null;
  for (let page = 0; page < Math.min(totalPages, o.maxPages || C.MAX_PAGES); page++) {
    if (_aborted(o.signal)) return { ok: false, code: 'APERIA_CANCELLED', cancelled: true };
    const r = await _get(pathFn(page), o.ctx);
    if (!r || !r.ok) return { ok: false, code: (r && r.code) || 'APERIA_INTERNAL' };
    const p = parse(r.value);
    if (!p.ok) return { ok: false, code: p.code };
    if (page === 0) {
      totalPages = Math.max(1, p.totalPages);
      totalElements = p.totalElements;
      totalUnfiltered = Number.isInteger(p.totalUnfiltered) ? p.totalUnfiltered : null;
    }
    rows.push(...p.rows);
  }
  return { ok: true, rows, totalPages, totalElements, totalUnfiltered };
}

// ── Scoped reads (domicile accounts + operator groups) ─────────────────────
/** _scopeOn() -> the "fetch only my domiciles/operators" toggle (default ON; a read failure counts as ON). */
function _scopeOn() {
  try { return _scopePref().load().enabled !== false; } catch (_) { return true; }
}

/** _unitParams() -> the per-unit search param try order (scope-pref "unitParams"; default C.UNIT_SEARCH_PARAMS). */
function _unitParams() {
  try {
    const p = _scopePref();
    return typeof p.unitParams === 'function' ? p.unitParams() : C.UNIT_SEARCH_PARAMS;
  } catch (_) { return C.UNIT_SEARCH_PARAMS; }
}

/**
 * _pull(kind, q, {ctx, signal}, expectCount) -> _allPages result (+ verified when q is set).
 * q: null (today's unscoped path) | { accountId } | { vehicleGroupId }. A scoped response is verified only
 * when the server filter applied: totalElements < totalUnfilteredElements, or (vehicles, no unfiltered
 * total) totalElements === the account's vehiclesCount.
 */
async function _pull(kind, q, o, expectCount) {
  const scope = q || undefined;
  const pathFn = kind === 'vehicles' ? (pg) => C.vehiclesPath(pg, scope) : (pg) => C.issuesByVehiclePath(pg, scope);
  if (!pathFn(0)) return { ok: false, code: 'APERIA_INVALID_INPUT' };
  const r = await _allPages(pathFn, kind === 'vehicles' ? P.parseVehiclesPage : P.parseIssuesPage, o);
  if (!r.ok || !q) return r;
  const u = r.totalUnfiltered;
  r.verified = u !== null
    ? r.totalElements < u
    : kind === 'vehicles' && Number.isInteger(expectCount) && r.totalElements === expectCount;
  return r;
}

/**
 * _scopedPages(kind, ctx, signal) -> { ok:true, scoped:true, rows, totalPages, totalElements }
 *   | { ok:true, scoped:false } (do today's full pull) | { ok:false, code } (sign-in / cancel codes only).
 * One call per resolved account (accountId=) and per resolved operator group (vehicleGroupId=), merged,
 * de-duplicated by Aperia vehicle id and kept to the fleet's units (fleet-scope). An unverified response or
 * a non-fatal error discards every scoped row, marks the scope unverified and returns scoped:false.
 */
async function _scopedPages(kind, ctx, signal) {
  const o = { ctx, signal };
  const AS = _accountScope();
  const res = await AS.resolve({
    ctx,
    deps: { store: _deps.store, now: _now },
    pullAccounts: () => _allPages(C.accountsPath, P.parseAccountsPage, o),
    pullGroups: () => _allPages(C.vehicleGroupsPath, P.parseVehicleGroupsPage, o),
    pullVehicles: (q, expectCount) => _pull('vehicles', q, o, expectCount),
    // Page 0 only (small size): an ignored param returns the whole fleet, so never page through it.
    pullUnit: (param, unit) => (C.vehiclesUnitPath(0, param, unit)
      ? _allPages((pg) => C.vehiclesUnitPath(pg, param, unit), P.parseVehiclesPage, { ctx, signal, maxPages: 1 })
      : Promise.resolve({ ok: false, code: 'APERIA_INVALID_INPUT' })),
    unitParams: _unitParams(),
  });
  if (!res || !res.ok) return { ok: false, code: (res && res.code) || 'APERIA_INTERNAL' };
  const sc = res.scope;
  if (!sc || !sc.verified || !sc.accounts.length || !(res.units && res.units.size)) return { ok: true, scoped: false };
  const queries = [];
  for (const a of sc.accounts) queries.push({ q: { accountId: a.id }, expectCount: a.vehiclesCount });
  for (const g of sc.groups) if (g.id) queries.push({ q: { vehicleGroupId: g.id }, expectCount: g.vehiclesCount });
  const byId = new Map();
  for (const x of queries) {
    const r = await _pull(kind, x.q, o, x.expectCount);
    let code = null;
    if (!r.ok) code = r.code;
    else if (!r.verified) code = 'APERIA_SCOPE_UNVERIFIED';
    if (code) {
      if (SCOPE_STOP.has(code)) return { ok: false, code };
      AS.markUnverified(code);
      log.warn('[aperia] scope', { op: kind, code, fallback: 'full' });
      return { ok: true, scoped: false };
    }
    for (const row of r.rows) {
      const k = kind === 'vehicles' ? row.id : row.vehicleId;
      if (k && !byId.has(k)) byId.set(k, row);
    }
  }
  const FSc = _fleetScope();
  const rows = Array.from(byId.values()).filter((row) => FSc.inScope(res.units, row.fleetVehicleId));
  return { ok: true, scoped: true, rows, totalPages: queries.length, totalElements: rows.length, dropped: byId.size - rows.length };
}

/** invalidateScope() — drop the resolved scope and the unit index (the toggle flipped). */
function invalidateScope() {
  _accountScope().invalidate();
  _index = null;
}

/** scopeStatus() -> account-scope status for the status IPC (codes, ids, counts). */
function scopeStatus() { return _accountScope().status(_scopeOn()); }

// ── Unit index ─────────────────────────────────────────────────────────────
let _index = null;   // { map: Map(unitKey -> id), rows, builtAt, scoped }
let _indexP = null;

/**
 * buildIndex(ctx, {force, signal, unscoped}) -> { ok:true, size } | { ok:false, code } (single-flight).
 * With the scope toggle ON (and unless `unscoped`), the index holds the fleet's units from the scoped
 * account / group reads; otherwise (or on a scope fallback) every /vehicles page, as before.
 */
function buildIndex(ctx, opts) {
  const o = opts || {};
  if (_indexP) return _indexP;
  if (!o.force && _index && _now() - _index.builtAt < C.INDEX_TTL_MS) return Promise.resolve({ ok: true, size: _index.map.size });
  const t0 = Date.now();
  _indexP = (async () => {
    let r = !o.unscoped && _scopeOn() ? await _scopedPages('vehicles', ctx, o.signal) : { ok: true, scoped: false };
    if (r.ok && !r.scoped) r = await _allPages(C.vehiclesPath, P.parseVehiclesPage, { ctx, signal: o.signal });
    if (!r.ok) {
      log.warn('[aperia] index', { op: 'index', code: r.code, ms: Date.now() - t0 });
      return { ok: false, code: r.code };
    }
    const map = new Map();
    for (const row of r.rows) if (row.unitKey && !map.has(row.unitKey)) map.set(row.unitKey, row.id);
    _index = { map, rows: r.rows, builtAt: _now(), scoped: !!r.scoped };
    log.info('[aperia] index', { op: 'index', size: map.size, pages: r.totalPages, scoped: !!r.scoped, ms: Date.now() - t0 });
    return { ok: true, size: map.size };
  })().finally(() => { _indexP = null; });
  return _indexP;
}

/** indexRows() -> the vehicle rows of the current index (copy) | []. */
function indexRows() { return _index ? _index.rows.slice() : []; }

/** getVehicle(id, ctx) -> { ok:true, unit } | { ok:false, code }. */
async function getVehicle(id, ctx) {
  const p = C.vehiclePath(id);
  if (!p) return { ok: false, code: 'APERIA_INVALID_INPUT' };
  const r = await _get(p, ctx);
  if (!r || !r.ok) return { ok: false, code: (r && r.code) || 'APERIA_INTERNAL' };
  const d = P.parseVehicleDetail(r.value, { now: _now() });
  return d.ok ? { ok: true, unit: d.unit } : { ok: false, code: d.code };
}

/** lookupUnit(assetId, ctx, {signal}) -> { ok:true, unit } | { ok:false, code } (APERIA_UNIT_NOT_FOUND on a miss). */
async function lookupUnit(assetId, ctx, opts) {
  const key = P.unitKey(assetId);
  if (!key) return { ok: false, code: 'APERIA_INVALID_INPUT' };
  const signal = opts && opts.signal;
  const b = await buildIndex(ctx, { signal });
  if (!b.ok) return b;
  let id = _index.map.get(key);
  // A scoped index holds only the fleet's units: a miss there does one full (unscoped) build at once, so a
  // lookup of a unit outside the fleet rows still works. A miss on a full index keeps the 15-min gate.
  if (!id && (_index.scoped || _now() - _index.builtAt > C.INDEX_MISS_REBUILD_MS)) {
    const r = await buildIndex(ctx, { force: true, signal, unscoped: true });
    if (!r.ok) return r;
    id = _index.map.get(key);
  }
  if (!id) return { ok: false, code: 'APERIA_UNIT_NOT_FOUND' };
  return getVehicle(id, ctx);
}

// ── Issues feed ────────────────────────────────────────────────────────────
/** listIssues(ctx, {signal}) -> { ok:true, rows (flattened), vehicles, domiciles, pulledAt } | { ok:false, code }. */
async function listIssues(ctx, opts) {
  const t0 = Date.now();
  const signal = opts && opts.signal;
  // Toggle ON: the fleet's domicile accounts + operator groups only (merged, de-duplicated, fleet units
  // only). Scope fallback or toggle OFF: today's full feed (callers keep their client-side fleet filter).
  let r = _scopeOn() ? await _scopedPages('issues', ctx, signal) : { ok: true, scoped: false };
  if (r.ok && !r.scoped) r = await _allPages(C.issuesByVehiclePath, P.parseIssuesPage, { ctx, signal });
  if (!r.ok) {
    log.warn('[aperia] issues', { op: 'issues', code: r.code, ms: Date.now() - t0 });
    return { ok: false, code: r.code };
  }
  const rows = P.flattenIssues(r.rows);
  const pulledAt = new Date(_now()).toISOString();
  try { _session().notePull(pulledAt); } catch (_) {}
  log.info('[aperia] issues', { op: 'issues', vehicles: r.rows.length, issues: rows.length, scoped: !!r.scoped, calls: r.totalPages, ms: Date.now() - t0 });
  return { ok: true, rows, vehicles: r.rows.length, domiciles: P.domicilesOf(r.rows), pulledAt };
}

// ── Worker pool ────────────────────────────────────────────────────────────
/**
 * _pool(items, job, {onProgress, signal, op}) -> { ok, results, total, failed, cancelled, code? }
 * job(item) -> { assetId, found, unit?, code? }. A fatal code stops scheduling; abort -> cancelled.
 */
async function _pool(items, job, opts) {
  const o = opts || {};
  const total = items.length;
  const results = new Array(total);
  let next = 0;
  let done = 0;
  let failed = 0;
  let fatal = null;
  const t0 = Date.now();
  const progress = () => {
    if (typeof o.onProgress !== 'function') return;
    try { o.onProgress({ done, total, failed }); } catch (e) { log.warn('[aperia] progress', safeErr(e)); }
  };
  async function worker() {
    while (!fatal && !_aborted(o.signal) && next < total) {
      const i = next++;
      let r;
      try { r = await job(items[i]); } catch (e) { log.warn('[aperia] ' + o.op, safeErr(e)); r = { found: false, code: 'APERIA_INTERNAL' }; }
      results[i] = r;
      done++;
      if (!r.found) {
        failed++;
        if (FATAL.has(r.code) && !fatal) fatal = r.code;
      }
      progress();
    }
  }
  const n = Math.min(C.CONCURRENCY, total);
  await Promise.all(Array.from({ length: n }, worker));
  const cancelled = !fatal && _aborted(o.signal) && done < total;
  const out = { ok: !fatal, results: results.filter(Boolean), total, failed, cancelled };
  if (fatal) out.code = fatal;
  log.info('[aperia] ' + o.op, { op: o.op, total, done, failed, cancelled, code: fatal || 'OK', ms: Date.now() - t0 });
  return out;
}

function _result(assetId, r) {
  return r.ok ? { assetId, found: true, unit: r.unit } : { assetId, found: false, code: r.code };
}

/** bulkLookup(list, {ctx, onProgress, signal}) -> pool result over unit ids. */
async function bulkLookup(list, opts) {
  const o = opts || {};
  const items = (Array.isArray(list) ? list : []).map((s) => String(s ?? ''));
  return _pool(items, async (assetId) => _result(assetId, await lookupUnit(assetId, o.ctx, { signal: o.signal })),
    { onProgress: o.onProgress, signal: o.signal, op: 'bulk' });
}

/** fleetTires({ctx, onProgress, signal}) -> pool result over every vehicle of a fresh index (scoped: the fleet's units). */
async function fleetTires(opts) {
  const o = opts || {};
  const b = await buildIndex(o.ctx, { force: true, signal: o.signal });
  if (!b.ok) {
    const cancelled = b.code === 'APERIA_CANCELLED';
    return cancelled
      ? { ok: true, results: [], total: 0, failed: 0, cancelled: true }
      : { ok: false, results: [], total: 0, failed: 0, cancelled: false, code: b.code };
  }
  const rows = indexRows();
  return _pool(rows, async (row) => _result(row.fleetVehicleId, await getVehicle(row.id, o.ctx)),
    { onProgress: o.onProgress, signal: o.signal, op: 'fleet' });
}

// ── DTNA cross-link ────────────────────────────────────────────────────────
function _isClosed(e) { return /closed/i.test(String((e && e.caseStatus) ?? '')); }
function _ms(v) { const ms = Date.parse(String(v || '')); return Number.isFinite(ms) ? ms : 0; }

/**
 * crossLinkCriticalNoCase(issueRows, {dtnaEntries, fleetRows}) -> rows, newest first.
 * A unit is listed when it has >= 1 non-muted CRITICAL issue and no DTNA case for the same normUnit whose
 * caseStatus is not /closed/i (closed-only counts as no case).
 */
function crossLinkCriticalNoCase(issueRows, opts) {
  const o = opts || {};
  const entries = (Array.isArray(o.dtnaEntries) ? o.dtnaEntries : []).filter((e) => e && typeof e === 'object');
  const fleet = new Set((Array.isArray(o.fleetRows) ? o.fleetRows : [])
    .filter((r) => r && typeof r === 'object').map((r) => normUnit(r.equipmentId)).filter(Boolean));
  const byUnit = new Map();
  for (const x of Array.isArray(issueRows) ? issueRows : []) {
    if (!x || x.severity !== 'CRITICAL' || x.muted === true) continue;
    const k = normUnit(x.fleetVehicleId);
    if (!k) continue;
    if (!byUnit.has(k)) byUnit.set(k, []);
    byUnit.get(k).push(x);
  }
  const out = [];
  for (const [k, list] of byUnit) {
    const cases = entries.filter((e) => normUnit(e.unitId) === k);
    if (cases.some((e) => !_isClosed(e))) continue;
    const latest = list.reduce((a, x) => (_ms(x.dateDetected) > _ms(a) ? x.dateDetected : a), '');
    out.push({
      fleetVehicleId: list[0].fleetVehicleId,
      domicile: list[0].domicile || '',
      criticalCount: list.length,
      states: Array.from(new Set(list.map((x) => x.state).filter(Boolean))),
      positions: Array.from(new Set(list.map((x) => x.positionName || x.position).filter(Boolean))),
      latestDetected: latest,
      latestDetectedEt: fmtEt(latest),
      inFleet: fleet.has(k),
      closedDtnaCases: cases.length,
    });
  }
  return out.sort((a, b) => _ms(b.latestDetected) - _ms(a.latestDetected));
}

/** criticalNoCase(ctx, {fleetRows, signal}) -> { ok:true, rows, domiciles, pulledAt, count } | { ok:false, code }. */
async function criticalNoCase(ctx, opts) {
  const o = opts || {};
  const li = await listIssues(ctx, { signal: o.signal });
  if (!li.ok) return li;
  let dtnaEntries = [];
  try { dtnaEntries = _dtnaStore().all() || []; } catch (e) { log.warn('[aperia] crosslink', safeErr(e)); }
  const rows = crossLinkCriticalNoCase(li.rows, { dtnaEntries, fleetRows: o.fleetRows });
  log.info('[aperia] crosslink', { op: 'crosslink', issues: li.rows.length, cases: dtnaEntries.length, rows: rows.length });
  return { ok: true, rows, domiciles: P.domicilesOf(rows), pulledAt: li.pulledAt, count: rows.length };
}

function _resetForTests() {
  _deps = {}; _index = null; _indexP = null; _reauthP = null; _authGen = 0;
  _accountScope()._resetForTests();
}

module.exports = {
  _get, _allPages, buildIndex, indexRows, getVehicle, lookupUnit, listIssues, bulkLookup, fleetTires,
  crossLinkCriticalNoCase, criticalNoCase, invalidateScope, scopeStatus, _setDeps, _resetForTests,
};
