'use strict';
/**
 * src/aperia/account-scope.js — resolves the fleet's search scope (fleet-scope.scopeFromRows) to Aperia
 * ids: one account id per domicile and one vehicle-group id per non-AZNG operator group.
 *
 *   resolve({ ctx, deps:{store, now}, pullAccounts, pullGroups, pullVehicles })
 *     -> { ok:true, scope|null, units } | { ok:false, code }   (fatal / cancelled codes only)
 *     pullAccounts() -> { ok, rows:[{id,name,vehiclesCount}] }   (all /api/v1/accounts pages)
 *     pullGroups()   -> { ok, rows:[{id,name,accountId,accountName,vehiclesCount}] } (all /api/v1/vehiclegroups pages)
 *     pullVehicles(q|null, expectCount) -> { ok, rows, verified } (q = { accountId }; null = the full pull)
 *     pullUnit(param, unit) -> { ok, rows, totalElements, totalUnfiltered } (one per-unit /vehicles search, page 0 only)
 *     unitParams -> the per-unit param try order (scope-pref.unitParams(); default C.UNIT_SEARCH_PARAMS)
 *     scope = { sig, builtAt, accounts:[{domicile,id,name,vehiclesCount,learned}],
 *               groups:[{name,domicile,operator,id,vehiclesCount}], unmatched, unresolvedGroups, notInAperia,
 *               verified, code }
 *     scope is null when the fleet rows carry no domicile (the caller does today's full pull).
 *   markUnverified(code) -> later calls use the full pull until the next rebuild.
 *   invalidate()         -> drop the cache (toggle flip).
 *   status(enabled)      -> codes, ids and counts for the status IPC (no names beyond domicile / group codes).
 *
 * Build (single-flight, memory only, reused while the sig is unchanged and younger than C.INDEX_TTL_MS):
 *  1. Accounts: normCode(account.name) === domicile (exact). Several accounts with the same name: all.
 *  2. One scoped /vehicles pull per matched account. Each must be verified (the server filter applied).
 *  3. Fleet units the scoped pulls did not find (an unmatched domicile such as BUF, or a unit filed
 *     elsewhere): a per-unit search first (_perUnit: GET /vehicles?<param>=<unit>, param from
 *     resolve's unitParams, verified per response, cached with C.INDEX_TTL_MS). Only when no per-unit param
 *     verifies, or a per-unit search errors, the learning pass: ONE full /vehicles pull. Either way a
 *     missing fleet unit that is found adds its account (by name) to the scope; still missing -> notInAperia.
 *  4. Operator groups (only when the fleet has a non-AZNG operator): the /vehiclegroups list; a group is
 *     the domicile's account id + a name ending in '-<OPERATOR>' (all such groups). Unresolved groups are
 *     logged; the domicile search still covers their units. A list failure leaves every group unresolved.
 * Any unverified account pull or non-fatal account / vehicles error -> scope.verified=false (the caller
 * falls back to the full pull).
 * Logs: one '[aperia] scope' line per rebuild (domicile / group codes, account ids, counts, code, ms).
 * Raw account / group objects, contacts and tokens never reach this module (parsers.parseAccountsPage,
 * parsers.parseVehicleGroupsPage).
 */
const C = require('./constants');
const FS = require('./fleet-scope');
const { normUnit } = require('../dtna/join');
const log = require('../utils/logger')('aperia');

const STOP = new Set(['APERIA_SIGNIN_REQUIRED', 'APERIA_SESSION_EXPIRED', 'APERIA_CANCELLED']);

let _cache = null;
let _buildP = null;
// Per-unit search cache: { builtAt, param, map: Map(unit -> {id, domicile} | null = not in Aperia) }.
// Kept across scope rebuilds and invalidate(); expires with C.INDEX_TTL_MS.
let _units = null;

function _nowOf(deps) { return deps && typeof deps.now === 'function' ? deps.now() : Date.now(); }

/** _endsWithOp(name, op) -> the group name (whitespace removed, upper-case) ends with '-<OP>' or '_<OP>'. */
function _endsWithOp(name, op) {
  const n = String(name || '').toUpperCase().replace(/\s+/g, '');
  return n.endsWith('-' + op) || n.endsWith('_' + op);
}

/**
 * _unitCheck(r, unit) -> 'found' | 'none' | 'unverified' for one per-unit search response. Verified only when
 * the server filter applied (totalElements < totalUnfilteredElements) and every returned row's
 * fleetVehicleId equals the unit (normUnit). 'none' = filter applied, 0 rows (not in Aperia). Only page 0
 * is read, so more matches than page-0 rows (an exact unit match never spans pages) is 'unverified'.
 */
function _unitCheck(r, unit) {
  if (!Number.isInteger(r.totalUnfiltered) || !(r.totalElements < r.totalUnfiltered)) return 'unverified';
  if (r.totalElements > r.rows.length) return 'unverified';
  if (r.rows.some((row) => normUnit(row.fleetVehicleId) !== unit)) return 'unverified';
  return r.rows.length ? 'found' : 'none';
}

function _unitCacheOf(now) {
  if (!_units || now - _units.builtAt >= C.INDEX_TTL_MS) _units = { builtAt: now, param: null, map: new Map() };
  return _units;
}

/**
 * _perUnit(missing, known, o, now) -> { ok:true, fallback:false, hits: Map(unit -> {id, domicile}) }
 *   | { ok:true, fallback:true } (do the full learning pull) | { ok:false, code } (sign-in / cancel codes).
 * Param choice: the cached working param, else the first o.unitParams candidate whose search for a fleet
 * unit the scoped pulls already found (`known`, a control unit) verifies with exactly that unit, so a
 * 0-match "not in Aperia" answer is trusted only from a param that is shown to find units. Then each uncovered unit
 * not cached is searched (C.CONCURRENCY at a time). Cached for C.INDEX_TTL_MS: the param, unit -> vehicle
 * id, and notInAperia units (null; not searched again). An unverified response or a non-fatal error drops
 * the cached param and falls back. One '[aperia] scope unit' summary line (param name and counts only).
 */
async function _perUnit(missing, known, o, now) {
  const t0 = Date.now();
  const cache = _unitCacheOf(now);
  const summary = { op: 'unitSearch', perUnitParam: cache.param, searched: 0, found: 0, notInAperia: 0, fallbackFull: false, probes: 0 };
  const done = (fallback, code) => {
    if (cache.param) summary.perUnitParam = cache.param;
    summary.fallbackFull = fallback;
    if (code) summary.code = code;
    const hits = new Map();
    if (!fallback) for (const u of missing) { const h = cache.map.get(u); if (h) hits.set(u, h); }
    summary.found = hits.size;
    summary.ms = Date.now() - t0;
    log.info('[aperia] scope unit', summary);
    return fallback ? { ok: true, fallback: true } : { ok: true, fallback: false, hits };
  };
  const search = async (param, unit, probe) => {
    if (probe) summary.probes++; else summary.searched++;
    const r = typeof o.pullUnit === 'function' ? await o.pullUnit(param, unit) : { ok: false, code: 'APERIA_INTERNAL' };
    if (!r || !r.ok) return { code: (r && r.code) || 'APERIA_INTERNAL' };
    return { check: _unitCheck(r, unit), row: r.rows[0] };
  };

  const todo = missing.filter((u) => !cache.map.has(u));
  if (todo.length && !cache.param) {
    const control = known.slice().sort()[0];
    const cands = Array.isArray(o.unitParams) ? o.unitParams : C.UNIT_SEARCH_PARAMS;
    if (control && typeof o.pullUnit === 'function') {
      for (const p of cands) {
        const s = await search(p, control, true);
        if (s.code && STOP.has(s.code)) return { ok: false, code: s.code };
        if (s.check === 'found') { cache.param = p; break; }
      }
    }
    if (!cache.param) return done(true, 'APERIA_UNIT_SEARCH_UNVERIFIED');
  }

  let next = 0;
  let stop = null;
  let bad = null;
  const worker = async () => {
    while (!stop && !bad && next < todo.length) {
      const u = todo[next++];
      const s = await search(cache.param, u);
      if (s.code) { if (STOP.has(s.code)) stop = s.code; else bad = s.code; continue; }
      if (s.check === 'unverified') { bad = 'APERIA_UNIT_SEARCH_UNVERIFIED'; continue; }
      if (s.check === 'found') cache.map.set(u, { id: s.row.id, domicile: s.row.domicile });
      else cache.map.set(u, null);
    }
  };
  await Promise.all(Array.from({ length: Math.min(C.CONCURRENCY, todo.length) }, worker));
  if (stop) return { ok: false, code: stop };
  if (bad) { summary.perUnitParam = cache.param; cache.param = null; return done(true, bad); }
  summary.notInAperia = missing.filter((u) => cache.map.get(u) === null).length;
  return done(false);
}

async function _build(fs, o, now) {
  const t0 = Date.now();
  const domicileCodes = Array.from(fs.domiciles.keys());
  const scope = {
    sig: fs.sig, builtAt: now, accounts: [], groups: [], unmatched: [], unresolvedGroups: [],
    notInAperia: 0, verified: true, code: null, domicileInfo: fs.domiciles,
  };
  const fail = (code) => {
    scope.verified = false;
    scope.code = code;
    _cache = scope;
    log.warn('[aperia] scope', { op: 'scope', code, fallback: 'full', domiciles: domicileCodes.length, ms: Date.now() - t0 });
    return { ok: true, scope };
  };

  const acc = await o.pullAccounts();
  if (!acc || !acc.ok) {
    const code = (acc && acc.code) || 'APERIA_INTERNAL';
    return STOP.has(code) ? { ok: false, code } : fail(code);
  }
  const byName = new Map();
  for (const a of acc.rows) {
    const k = FS.normCode(a.name);
    if (!k) continue;
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(a);
  }
  const ids = new Set();
  const add = (domicile, a, learned) => {
    if (ids.has(a.id)) return;
    ids.add(a.id);
    scope.accounts.push({ domicile, id: a.id, name: a.name, vehiclesCount: a.vehiclesCount, learned });
  };
  for (const dom of domicileCodes) {
    const list = byName.get(dom);
    if (list) for (const a of list) add(dom, a, false);
  }

  const found = new Set();
  for (const a of scope.accounts.slice()) {
    const r = await o.pullVehicles({ accountId: a.id }, a.vehiclesCount);
    if (!r || !r.ok) {
      const code = (r && r.code) || 'APERIA_INTERNAL';
      return STOP.has(code) ? { ok: false, code } : fail(code);
    }
    if (!r.verified) return fail('APERIA_SCOPE_UNVERIFIED');
    for (const row of r.rows) { const u = normUnit(row.fleetVehicleId); if (u) found.add(u); }
  }

  let missing = Array.from(fs.units).filter((u) => !found.has(u));
  const matchedDoms = () => new Set(scope.accounts.map((a) => a.domicile));
  // Step 2: per-unit searches for the uncovered units. A found unit adds its account (by name), as the
  // learning pass does; a unit still missing after that is not in Aperia.
  let fallbackFull = missing.length > 0;
  if (missing.length) {
    const pu = await _perUnit(missing, Array.from(fs.units).filter((u) => found.has(u)), o, now);
    if (!pu.ok) return { ok: false, code: pu.code };
    if (!pu.fallback) {
      fallbackFull = false;
      const left = [];
      for (const u of missing) {
        const hit = pu.hits.get(u);
        const list = hit ? byName.get(FS.normCode(hit.domicile)) : null;
        if (!list) { left.push(u); continue; }
        for (const a of list) add(fs.unitDomicile.get(u) || FS.normCode(hit.domicile), a, true);
      }
      missing = left;
    }
  }
  // Step 3: today's learning pass (one full /vehicles pull), only when the per-unit search could not be used.
  if (fallbackFull) {
    const full = await o.pullVehicles(null);
    if (!full || !full.ok) {
      const code = (full && full.code) || 'APERIA_INTERNAL';
      return STOP.has(code) ? { ok: false, code } : fail(code);
    }
    const missingSet = new Set(missing);
    for (const row of full.rows) {
      const u = normUnit(row.fleetVehicleId);
      if (!u || !missingSet.has(u)) continue;
      const list = byName.get(FS.normCode(row.domicile));
      if (!list) continue;
      for (const a of list) add(fs.unitDomicile.get(u) || FS.normCode(row.domicile), a, true);
      missingSet.delete(u);
    }
    // The learned accounts are searched by every scoped call from now on; what is left is not in Aperia.
    missing = Array.from(missingSet);
  }
  scope.notInAperia = missing.length;
  const covered = matchedDoms();
  scope.unmatched = domicileCodes.filter((d) => !covered.has(d));

  // Operator groups: the domicile's account id(s) + a group name ending in '-<OPERATOR>'.
  let groupsCode = null;
  if (fs.groups.length) {
    const gl = typeof o.pullGroups === 'function' ? await o.pullGroups() : { ok: false, code: 'APERIA_INTERNAL' };
    if (!gl || !gl.ok) {
      groupsCode = (gl && gl.code) || 'APERIA_INTERNAL';
      if (STOP.has(groupsCode)) return { ok: false, code: groupsCode };
    }
    const groupRows = gl && gl.ok ? gl.rows : [];
    const seenG = new Set();
    for (const g of fs.groups) {
      const acctIds = new Set(scope.accounts.filter((a) => a.domicile === g.domicile).map((a) => a.id));
      const hits = groupRows.filter((x) => x.accountId && acctIds.has(x.accountId) && _endsWithOp(x.name, g.operator));
      if (!hits.length) { scope.unresolvedGroups.push(g.name); continue; }
      for (const x of hits) {
        if (seenG.has(x.id)) continue;
        seenG.add(x.id);
        scope.groups.push({ name: g.name, domicile: g.domicile, operator: g.operator, id: x.id, vehiclesCount: x.vehiclesCount });
      }
    }
  }

  _cache = scope;
  log.info('[aperia] scope', {
    op: 'scope', domiciles: domicileCodes.length, accounts: scope.accounts.map((a) => a.id),
    learned: scope.accounts.filter((a) => a.learned).length, groups: scope.groups.map((g) => g.id), groupsCode,
    unresolvedGroups: scope.unresolvedGroups, unmatched: scope.unmatched, notInAperia: scope.notInAperia,
    ms: Date.now() - t0,
  });
  return { ok: true, scope };
}

function resolve(opts) {
  const o = opts || {};
  const fs = FS.scopeFromRows(FS.fleetRows(o.ctx, o.deps));
  if (!fs.domiciles.size) return Promise.resolve({ ok: true, scope: null, units: fs.units });
  const now = _nowOf(o.deps);
  if (_cache && _cache.sig === fs.sig && now - _cache.builtAt < C.INDEX_TTL_MS) {
    return Promise.resolve({ ok: true, scope: _cache, units: fs.units });
  }
  if (!_buildP) {
    _buildP = _build(fs, o, now)
      .catch(() => ({ ok: true, scope: null }))
      .finally(() => { _buildP = null; });
  }
  return _buildP.then((r) => (r.ok ? Object.assign({}, r, { units: fs.units }) : r));
}

function markUnverified(code) {
  if (!_cache) return;
  _cache.verified = false;
  _cache.code = String(code || 'APERIA_SCOPE_UNVERIFIED').slice(0, 40);
}

function invalidate() { _cache = null; }

/** status(enabled) -> { enabled, state:'scoped'|'full'|'unverified'|'pending'|'off', domiciles, unmatched, unresolvedGroups, notInAperia, builtAt }. */
function status(enabled) {
  const on = enabled !== false;
  const out = { enabled: on, state: 'off', domiciles: [], unmatched: [], unresolvedGroups: [], notInAperia: 0, builtAt: null };
  if (!on) return out;
  const s = _cache;
  if (!s) { out.state = 'pending'; return out; }
  out.state = !s.verified ? 'unverified' : (s.accounts.length ? 'scoped' : 'full');
  const rows = [];
  for (const [dom, info] of s.domicileInfo) {
    const accts = s.accounts.filter((a) => a.domicile === dom);
    rows.push({
      domicile: dom,
      accountIds: accts.map((a) => a.id),
      vehiclesCount: accts.reduce((n, a) => n + (Number.isInteger(a.vehiclesCount) ? a.vehiclesCount : 0), 0),
      groups: s.groups.filter((g) => info.groups.includes(g.name)).map((g) => ({ name: g.name, id: g.id })),
    });
  }
  out.domiciles = rows;
  out.unmatched = s.unmatched.slice();
  out.unresolvedGroups = s.unresolvedGroups.slice();
  out.notInAperia = s.notInAperia;
  out.builtAt = new Date(s.builtAt).toISOString();
  return out;
}

function _resetForTests() { _cache = null; _buildP = null; _units = null; }

module.exports = { resolve, markUnverified, invalidate, status, _resetForTests };
