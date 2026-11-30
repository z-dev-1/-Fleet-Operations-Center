'use strict';
/**
 * scrapers/relay_reconcile_runner.js — reconcile DECISIONS in API mode (offsite follow-up F4).
 *
 * WHY: the reconcile AI pass and its hand-off to the canonical pass lived only in the legacy
 * scrape sync (src/sync/index.js), which stopped running when the AAP API became the default
 * fleet source on 10-16. Every API-mode canonical pass then ran with { decisions: {} }.
 * This runner produces decisions only: it calls relay_reconcile.reconcileUnit for a bounded
 * set of down units, keeps the results in memory, and asks for a canonical pass, which reads
 * them through freshDecisions(). It never calls applyReconcile (no Relay post, no staging).
 *
 *   schedule({ ctx, pushData }, deps?) -> Promise<result> | result
 *   freshDecisions(now, rows)          -> { [equipmentId]: decision } (< 6 h, same WR)
 *   inputFp(row)                       -> sha1 of the reconcile brief without sync-time keys
 *
 * deps (tests): { reconcile, apply, canonical, canonicalRunner, store, now, log }
 */

const crypto = require('crypto');

const MIN_MS = 60000;
const HOUR_MS = 60 * MIN_MS;
const DECISION_TTL_MS = 6 * HOUR_MS;
const SPACING_MS = 15 * MIN_MS;
const EXPIRY_EVERY_MS = 24 * HOUR_MS;
// Keys that move on every scan / every load without new facts (MF-6).
const FP_IGNORED = Object.freeze(['offsiteScrapedAt', 'workDuration', '_serviceUrl']);

const _state = { cache: new Map(), lastStartAt: 0, lastExpiryAt: 0, expiryRan: false, inFlight: null };

function _log() {
  try { const l = require('../utils/logger')('relay-reconcile'); return { info: (m) => l.info(m), warn: (m) => l.warn(m) }; }
  catch (_) { return { info() {}, warn() {} }; }
}

const _id = (row) => String((row && row.equipmentId) || '').trim();
const _wr = (row) => String((row && row.workRequestId) || '').trim();
const _isDown = (row) => String((row && row.lifecycleState) || '').toLowerCase().includes('unavail');

function inputFp(row, reconcile) {
  const rc = reconcile || require('./relay_reconcile');
  const brief = rc._unitBrief(row, { fullContext: false });
  const kept = Object.fromEntries(Object.entries(brief).filter(([k]) => !FP_IGNORED.includes(k)));
  return crypto.createHash('sha1').update(JSON.stringify(kept)).digest('hex');
}

function freshDecisions(now, rows) {
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const out = {};
  if (!_state.cache.size || !Array.isArray(rows)) return out;
  const byId = new Map();
  for (const r of rows) { const id = _id(r); if (id) byId.set(id, r); }
  for (const [id, e] of _state.cache) {
    const row = byId.get(id);
    if (!row || !e || !e.decision) continue;
    if (!(nowMs - e.at < DECISION_TTL_MS)) continue;
    if (_wr(row) !== e.workRequestId) continue;
    out[id] = e.decision;
  }
  return out;
}

function _offsiteOf(row) {
  try { return !!require('../utils/offsite-owner').offsiteUrlOf(row); } catch (_) { return false; }
}

// Down rows with something to reconcile: off-site first, then changed, then the rest.
function _targets(rows, prior, d) {
  const down = rows.filter((r) => _id(r) && _isDown(r) && d.reconcile.hasReconcilableData(r));
  let changed = new Set();
  try { changed = d.canonical.detectChangedUnits(rows, prior || {}) || new Set(); } catch (_) { changed = new Set(); }
  const offsite = []; const moved = []; const rest = [];
  for (const r of down) {
    if (_offsiteOf(r)) offsite.push(r);
    else if (changed.has(_id(r))) moved.push(r);
    else rest.push(r);
  }
  return offsite.concat(moved, rest);
}

async function _run(opts, d, cfg, startedAt) {
  const fd = d.store.load('fleetData', {}) || {};
  const rows = Array.isArray(fd.rows) ? fd.rows : [];
  if (!rows.length) return { ran: true, called: 0, stored: 0 };
  const prevCanon = d.store.load('canonicalState', {}) || {};
  const cap = Number.isInteger(cfg.maxUnitsPerSync) && cfg.maxUnitsPerSync > 0 ? cfg.maxUnitsPerSync : 8;
  const picked = [];
  let skipped = 0;
  for (const row of _targets(rows, prevCanon.units, d)) {
    if (picked.length >= cap) break;
    const id = _id(row);
    const fp = inputFp(row, d.reconcile);
    const prev = _state.cache.get(id);
    if (prev && startedAt - prev.at < DECISION_TTL_MS && prev.workRequestId === _wr(row) && prev.inputFp === fp) { skipped++; continue; }
    picked.push({ row, id, fp });
  }
  let called = 0; let stored = 0;
  for (const t of picked) {
    try {
      called++;
      const decision = await d.reconcile.reconcileUnit(t.row, { cfg, priority: 'low', background: true });
      if (!decision || decision.aiUnavailable) continue;
      _state.cache.set(t.id, { decision, at: d.now(), workRequestId: _wr(t.row), inputFp: t.fp });
      stored++;
    } catch (e) {
      d.log.warn('[relay-reconcile] runner: unit ' + (t.id || '?') + ' failed (non-fatal): ' + (e && e.message));
    }
  }
  if (stored) {
    try { d.canonicalRunner.requestCanonicalPass({ pushData: opts.pushData, ctx: opts.ctx }); }
    catch (e) { d.log.warn('[relay-reconcile] runner: canonical pass error (non-fatal): ' + (e && e.message)); }
  }
  if (called) d.log.info('[relay-reconcile] runner: ' + called + ' unit(s) reasoned, ' + stored + ' decision(s) kept, ' + skipped + ' unchanged skipped');
  return { ran: true, called, stored, skipped };
}

function schedule(opts, deps) {
  const o = opts || {};
  const x = deps || {};
  const d = {
    reconcile: x.reconcile || require('./relay_reconcile'),
    apply: x.apply || null,
    canonical: x.canonical || require('../orcha/canonical_state'),
    canonicalRunner: x.canonicalRunner || require('../orcha/canonical_runner'),
    store: x.store || require('../store'),
    now: typeof x.now === 'function' ? x.now : Date.now,
    log: x.log || _log(),
  };
  const now = d.now();
  // (1) stale pending expiry: once per process, then at most every 24 h.
  if (!_state.expiryRan || now - _state.lastExpiryAt >= EXPIRY_EVERY_MS) {
    _state.expiryRan = true;
    _state.lastExpiryAt = now;
    try {
      const apply = d.apply || require('./relay_reconcile_apply');
      const r = apply.expireStalePending({ now }, x.store ? { store: x.store } : undefined);
      if (r && r.expired) d.log.info('[relay-reconcile] expired ' + r.expired + ' stale pending item(s)');
    } catch (e) { d.log.warn('[relay-reconcile] pending expiry error (non-fatal): ' + (e && e.message)); }
  }
  // (2) master switch.
  let cfg;
  try { cfg = d.reconcile.getConfig(); } catch (_) { return { skipped: 'CONFIG' }; }
  if (!cfg || !cfg.enabled) return { skipped: 'DISABLED' };
  // (3) one run in flight, >= 15 min between starts.
  if (_state.inFlight) return { skipped: 'BUSY' };
  if (_state.lastStartAt && now - _state.lastStartAt < SPACING_MS) return { skipped: 'SPACING' };
  _state.lastStartAt = now;
  const p = Promise.resolve()
    .then(() => _run(o, d, cfg, now))
    .catch((e) => { d.log.warn('[relay-reconcile] runner error (non-fatal): ' + (e && e.message)); return { ran: false, error: 'RUN_FAILED' }; })
    .finally(() => { _state.inFlight = null; });
  _state.inFlight = p;
  return p;
}

function _resetForTests() {
  _state.cache = new Map(); _state.lastStartAt = 0; _state.lastExpiryAt = 0; _state.expiryRan = false; _state.inFlight = null;
}

module.exports = { schedule, freshDecisions, inputFp, DECISION_TTL_MS, SPACING_MS, EXPIRY_EVERY_MS, _resetForTests, _state };
