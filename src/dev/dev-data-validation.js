'use strict';
/**
 * dev/dev-data-validation.js — TEMPORARY, DEV-ONLY, READ-ONLY data-validation probe for the repair
 * timeline and the autopilot (plan: .agents/tasks/data-validation/plan.md).
 * REMOVE after the data is captured (this file, tests/dev-data-validation.test.js, the
 * FLEET_DEV_AP_LIVECHECK hook in src/app.js and the allow-list line in tests/dtna-redaction.test.js).
 *
 * Inert unless process.env.FLEET_DEV_AP_LIVECHECK === '1'. start() waits for the app's own AAP page
 * (and, bounded, a Decisiv window) to be warm, then run() executes once in the main process:
 *   1. reads the built fleet dataset (store.load('fleetData'), file fallback) and picks the DOWN
 *      units (canonical_state.isDown), longest down first, cap 60;
 *   2. per unit lists the live open WRs (searchServices, unplanned + PLANNED, never a null field),
 *      reads each open WR with getServiceIfWarm (cap 8), and, only when the WR has an offsite ref,
 *      the Decisiv case status + activity-log page 1 through the warm-only reads, or the DTNA case
 *      (getCaseRecord + getComments) behind the fresh-capture gate;
 *   3. builds a "live row" on a structuredClone of the cached row and compares FRESHNESS, ACCURACY and
 *      the AUTOPILOT DECISION INPUTS (offsite-followup.evaluate on cached vs live, pure);
 *   4. writes OUT_PATH (override FLEET_DEV_DV_OUT) — the only file it writes.
 *
 * Never calls (plan §5): apiPost/apiPut, getService, refreshUnit, findOpenWO, buildFleetDataset, any
 * Decisiv read that opens a window (getCaseStatusSummary, getActivityLogs, getCasePage, ...), any
 * write-gate / sender / Slack / notification, any case-store or repair-timeline writer, store.save /
 * update / delete, rtStore.ready(), note-watch.checkNewNotes, dtna pullCase / store.put, autopilot
 * runOnce / followUpPassOnce. wo-facts refreshRowFacts runs on the clone only.
 * run() never throws; per-unit errors land inline.
 */
const fs = require('fs');
const path = require('path');

const OUT_PATH = process.env.FLEET_DEV_DV_OUT
  || 'c:\\Users\\zilasant\\Desktop\\Z Santiago\\fleet-version-c\\.agents\\tasks\\data-validation\\validation-raw.json';
const START_DELAY_MS = 20000;
const WARM_POLL_MS = 5000;
const WARM_WAIT_MS = 20 * 60 * 1000;
const DECISIV_WAIT_MS = 5 * 60 * 1000;
const MAX_UNITS = 60;
const MAX_WRS_PER_UNIT = 8;
const MAX_PAGES = 2;
const READ_TIMEOUT_MS = 15000;
const DEADLINE_MS = 15 * 60 * 1000;
const UNIT_GAP_MS = 250;
const STALE_MS = 15 * 60 * 1000;
const FLEET_STALE_MS = 30 * 60 * 1000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const MAX_STR = 2000;
const MAX_TEXT = 300;
const DECISIV_HOSTS = Object.freeze({
  volvo: 'https://volvopg.asist.decisiv.net',
  pssmfleet: 'https://pssmfleet.decisiv.net',
  paccarpg: 'https://paccarpg.decisiv.net',
});

// ── small helpers ──────────────────────────────────────────────────────────
const _s = (v) => (v == null ? '' : String(v));
const _isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function _err(e, step, extra) {
  return Object.assign({ step: step || null, code: (e && e.code) || null, message: _s((e && e.message) || e).slice(0, 300) }, extra || {});
}
function _trim(v, seen) {
  seen = seen || new WeakSet();
  if (typeof v === 'string') return v.length > MAX_STR ? v.slice(0, MAX_STR) + '…[truncated ' + v.length + ' chars]' : v;
  if (!v || typeof v !== 'object') return v;
  if (seen.has(v)) return '[circular]';
  seen.add(v);
  if (Array.isArray(v)) return v.map((x) => _trim(x, seen));
  const o = {};
  for (const k of Object.keys(v)) o[k] = _trim(v[k], seen);
  return o;
}
function _ms(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const t = String(v).trim();
  if (/^\d{10,14}$/.test(t)) return Number(t);
  const n = Date.parse(t);
  return Number.isFinite(n) ? n : null;
}
function _iso(v) { const m = _ms(v); return m == null ? null : new Date(m).toISOString(); }
const _maxMs = (list) => { const a = list.map(_ms).filter((x) => x != null); return a.length ? Math.max(...a) : null; };
// Plan §3.3: "Estimate Pending Approval" == ESTIMATE_PENDING_APPROVAL.
function norm(s) { return _s(s).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, ''); }
function money(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}
function moneyEq(a, b) { return Math.abs((money(a) || 0) - (money(b) || 0)) < 0.01; }
function timeEq(a, b, tolMs) { const x = _ms(a); const y = _ms(b); if (x == null && y == null) return true; if (x == null || y == null) return false; return Math.abs(x - y) <= (tolMs == null ? MIN : tolMs); }
function statusMatch(cached, liveStatus) {
  const c = norm(cached);
  const l = _isObj(liveStatus) ? liveStatus : { value: liveStatus };
  return c === norm(l.displayText) || c === norm(l.value);
}
function escSet(v) {
  const list = Array.isArray(v) ? v : _s(v).split(';');
  return [...new Set(list.map(norm).filter(Boolean))].sort();
}
const _setEq = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
// No emails or phone numbers in the dump (plan §6).
function _redact(t) {
  return _s(t).replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]').replace(/\+?\d[\d\s().-]{8,}\d/g, '[phone]');
}
function _text(t, n) { return _redact(_s(t).replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim()).slice(0, n || MAX_TEXT); }
function withTimeout(p, ms, label) {
  let t = null;
  return Promise.race([
    Promise.resolve(p),
    new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error((label || 'read') + ' timed out'), { code: 'PROBE_READ_TIMEOUT' })), ms); }),
  ]).finally(() => { if (t) clearTimeout(t); });
}
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function _safe(fn, dflt) { try { const v = fn(); return v === undefined ? dflt : v; } catch (_) { return dflt; } }

// Twin of renderer/src/js/views/pending-estimates-logic.js pendingSignal (keep identical by hand).
const PENDING_STATE = 'ESTIMATE_PENDING_APPROVAL';
function _num(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? Number(v.replace(/[$,\s]/g, '') || NaN) : Number(v);
  return Number.isFinite(n) ? n : null;
}
function pendingSignal(entry, { primary } = {}) {
  const e = entry || {};
  const relay = !!primary && String(e.estimateStatus || '') === 'submitted';
  const cost = _num(primary ? e.estimatePendingCost : e.totalCost);
  const aap = norm(e.serviceState) === PENDING_STATE || (cost != null && cost > 0);
  let source = null;
  if (relay && aap) source = 'both';
  else if (relay) source = 'relay';
  else if (aap) source = 'aap';
  return { pending: relay || aap, source };
}

// Freshness / accuracy row builders (plan §3.5 / §3.6).
function freshRow(field, cachedAt, liveAt, extra) {
  const c = _ms(cachedAt);
  const l = _ms(liveAt);
  const r = { field, cachedAt: _iso(c), liveAt: _iso(l), lagHours: null, stale: null };
  if (c != null && l != null) {
    r.lagHours = Math.round(((l - c) / HOUR) * 10) / 10;
    r.stale = l > c + STALE_MS;
  } else {
    r.note = c == null && l == null ? 'both missing' : (c == null ? 'cached missing' : 'live missing');
  }
  for (const k of Object.keys(extra || {})) if (extra[k] !== undefined) r[k] = extra[k];
  return r;
}
function accRow(field, cached, live, match, extra) {
  return Object.assign({ field, cached: cached === undefined ? null : cached, live: live === undefined ? null : live, match }, extra || {});
}

// ── dependencies (all lazy: the module loads under plain Node / vitest) ─────
function _defaultDeps() {
  const d = {};
  const lazy = (k, fn) => Object.defineProperty(d, k, {
    configurable: true, enumerable: true,
    get() { let v = null; try { v = fn(); } catch (_) { v = null; } Object.defineProperty(d, k, { value: v, enumerable: true }); return v; },
  });
  lazy('aap', () => require('../scrapers/aap_api'));
  lazy('decisiv', () => require('../scrapers/decisiv_api'));
  lazy('casePage', () => require('../scrapers/decisiv_case_page'));
  lazy('mapper', () => require('../scrapers/aap_api_mapper'));
  lazy('store', () => require('../store'));
  lazy('paths', () => require('../config/paths'));
  lazy('perfFlags', () => require('../config/perf-flags'));
  lazy('rtStore', () => require('../repair-timeline/store'));
  lazy('noteWatch', () => require('../repair-timeline/note-watch'));
  lazy('location', () => require('../repair-timeline/location'));
  lazy('canonical', () => require('../orcha/canonical_state'));
  lazy('apConstants', () => require('../autopilot/constants'));
  lazy('apConfig', () => require('../autopilot/config'));
  lazy('apIndex', () => require('../autopilot'));
  lazy('cs', () => require('../autopilot/case-store'));
  lazy('followUp', () => require('../autopilot/offsite-followup'));
  lazy('OT', () => require('../autopilot/offsite-truth'));
  lazy('fuLedger', () => require('../autopilot/fu-ledger'));
  lazy('fuCommitments', () => require('../autopilot/fu-commitments'));
  lazy('CE', () => require('../autopilot/completion-evidence'));
  lazy('woFacts', () => require('../repair-intel/wo-facts'));
  lazy('woExtract', () => require('../repair-intel/wo-extract'));
  lazy('dtnaClient', () => require('../dtna/client'));
  lazy('dtnaSession', () => require('../dtna/session'));
  lazy('dtnaCapture', () => require('../dtna/capture'));
  lazy('dtnaConstants', () => require('../dtna/constants'));
  lazy('electronApp', () => require('electron').app);
  return d;
}
function _withDeps(over) {
  const d = _defaultDeps();
  for (const k of Object.keys(over || {})) Object.defineProperty(d, k, { value: over[k], enumerable: true, configurable: true });
  return d;
}

// ── 1. cached side ─────────────────────────────────────────────────────────
function _fleetCandidates(d) {
  const c = [];
  const add = (source, fn) => { try { const p = fn(); if (typeof p === 'string' && p) c.push({ source, path: p }); } catch (_) { /* skip */ } };
  add('config/paths P.fleetData', () => d.paths && d.paths.P && d.paths.P.fleetData);
  add('electron userData', () => path.join(d.electronApp.getPath('userData'), 'fleet_data.json'));
  add('APPDATA', () => (process.env.APPDATA ? path.join(process.env.APPDATA, 'fleet-ops-app', 'fleet_data.json') : null));
  return c;
}
function readCached(d) {
  const out = { fleet: null, fleetSource: null, decisivCaseCache: {}, dtnaCaseCache: {}, canonicalState: {}, errors: [] };
  const load = (k) => { try { return d.store ? d.store.load(k, null) : null; } catch (e) { out.errors.push(_err(e, 'store.load ' + k)); return null; } };
  const fd = load('fleetData');
  if (fd && Array.isArray(fd.rows)) { out.fleet = fd; out.fleetSource = 'store'; }
  else {
    for (const c of _fleetCandidates(d)) {
      try {
        if (!fs.existsSync(c.path)) continue;
        const raw = JSON.parse(fs.readFileSync(c.path, 'utf8'));   // read-only, in memory
        if (raw && Array.isArray(raw.rows)) { out.fleet = raw; out.fleetSource = 'file:' + c.path; break; }
      } catch (e) { out.errors.push(_err(e, 'read ' + c.source)); }
    }
  }
  out.decisivCaseCache = load('decisivCaseCache') || {};
  out.dtnaCaseCache = load('dtnaCaseCache') || {};
  out.canonicalState = load('canonicalState') || {};
  return out;
}
function _normUnit(d, u) { return _safe(() => d.apConstants.normUnit(u), _s(u).trim().toUpperCase()) || _s(u).trim().toUpperCase(); }
function selectDownUnits(rows, d) {
  const isDown = (r) => _safe(() => d.canonical.isDown(r), /unavail/i.test(_s(r && r.lifecycleState)));
  const down = (Array.isArray(rows) ? rows : []).filter((r) => r && _s(r.equipmentId).trim() && isDown(r));
  down.sort((a, b) => (_ms(a.created) == null ? Infinity : _ms(a.created)) - (_ms(b.created) == null ? Infinity : _ms(b.created)));
  return { downCount: down.length, capped: down.length > MAX_UNITS ? down.length : null, rows: down.slice(0, MAX_UNITS) };
}
function isOpenEntry(w) { return !!w && !w.completed && !/complet|closed|cancel/i.test(_s(w.serviceState)); }
// Plan §2.3: primary + open secondaries + planned, each { wrId, kind, entry, open }.
function cachedOpenWrs(row) {
  const out = [];
  const seen = new Set();
  const add = (entry, kind) => {
    const id = _s(entry && entry.workRequestId).trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({ wrId: id, kind, entry, open: isOpenEntry(entry) });
  };
  add(row, 'primary');
  for (const s of Array.isArray(row && row._secondaryWRs) ? row._secondaryWRs : []) add(s, s && s._wrType === 'planned' ? 'planned' : 'secondary');
  if (row && row._plannedWRData) add(row._plannedWRData, 'planned');
  return out;
}

function rtState(unit, d) {
  const rt = d.rtStore;
  if (!rt) return null;
  const out = { unitState: null, openEpisode: null, eventCount: 0, newestBySource: {} };
  try {
    if (rt.tableExists('rt_unit_state')) out.unitState = rt.getUnitState(unit);
    if (rt.tableExists('rt_episode')) {
      const eps = rt.episodesOf(unit) || [];
      out.openEpisode = eps.find((e) => e && e.closedAt == null) || null;
      if (out.openEpisode && rt.tableExists('rt_event')) {
        const evs = rt.eventsOfEpisode(unit, out.openEpisode.episodeId) || [];
        out.eventCount = evs.length;
        for (const e of evs) {
          const k = e.source || 'unknown';
          const at = _ms(e.at);
          if (at != null && (out.newestBySource[k] == null || at > out.newestBySource[k])) out.newestBySource[k] = at;
        }
        for (const k of Object.keys(out.newestBySource)) out.newestBySource[k] = _iso(out.newestBySource[k]);
      }
    }
  } catch (e) { out.error = _err(e, 'rtState'); }
  return out;
}
// Autopilot cached state (plan §4.1). followUpBoard only when ap_followup already exists (no schema run).
function readApBoard(d) {
  const out = { enabled: null, gates: new Map(), reason: null };
  try {
    if (!d.rtStore || !d.rtStore.tableExists('ap_followup')) { out.reason = 'ap_followup table missing'; return out; }
    const b = d.apIndex.followUpBoard();
    out.enabled = !!(b && b.enabled);
    if (!b || !b.enabled) { out.reason = b && b.ok === false ? (b.code || 'board error') : 'autopilot or follow-up disabled'; return out; }
    for (const g of Array.isArray(b.gates) ? b.gates : []) if (g && g.unit) out.gates.set(_s(g.unit).toUpperCase(), g);
  } catch (e) { out.reason = 'followUpBoard failed: ' + _s(e && e.message).slice(0, 120); }
  return out;
}
function _tbl(d, name) { return _safe(() => d.rtStore.tableExists(name), false); }

// ── 2. live side ───────────────────────────────────────────────────────────
function _wid(w) { return _s(w && (w.workRequestId || w.id)); }
function liveStatusOf(w) {
  const s = (w && w.status) || {};
  const x = s.description || s;
  return { value: _s(x.value).trim(), displayText: _s(x.displayText).trim() };
}
function liveIsOpen(w) {
  const st = liveStatusOf(w);
  const completed = w && (w.completedDateTime || w.completedDate);
  return !completed && !/complet|closed|cancel/i.test(st.value || st.displayText);
}
const _liveTs = (w) => Number(w.modifiedTimestamp || w.actualStartDateTime || w.scheduledDateTime || 0);
// refreshUnit's rule (src/scrapers/aap_api.js:1563-1585): newest open unplanned-pass WR, else newest open.
function livePrimary(unplanned, all) {
  const r1 = (unplanned || []).filter(liveIsOpen).sort((a, b) => _liveTs(b) - _liveTs(a));
  const open = (all || []).filter(liveIsOpen).sort((a, b) => _liveTs(b) - _liveTs(a));
  return r1[0] || open[0] || null;
}
function _aapCold(e) { return e && (e.code === 'AAP_NOT_WARM' || /AAP_NOT_WARM/.test(_s(e.message))); }

async function liveAap(unit, d) {
  const aap = d.aap;
  const out = { warm: true, passes: {}, items: [], open: [], plannedIds: [], primary: null, details: {}, history: null, errors: [] };
  const warm = () => _safe(() => !!aap.isWarm(), false);
  if (!warm()) { out.warm = false; return out; }
  const byId = new Map();
  const passIds = { unplanned: [], planned: [] };
  for (const p of [{ name: 'unplanned', extra: {} }, { name: 'planned', extra: { category: 'PLANNED' } }]) {
    const t = { pages: 0, count: 0 };
    for (let page = 1; page <= MAX_PAGES; page++) {
      if (!warm()) { out.warm = false; return out; }
      let r;
      try { r = await withTimeout(aap.searchServices(Object.assign({ equipmentIds: [unit], statuses: [] }, p.extra, { page })), READ_TIMEOUT_MS, 'searchServices'); }
      catch (e) { t.error = _err(e, 'searchServices ' + p.name); out.errors.push(t.error); if (_aapCold(e)) { out.warm = false; return out; } break; }
      const list = (r && r.serviceAggregates) || [];
      t.pages = page;
      let fresh = 0;
      for (const w of list) {
        const id = _wid(w);
        if (!id) continue;
        t.count++;
        passIds[p.name].push(id);
        if (!byId.has(id)) { byId.set(id, w); fresh++; }
      }
      if (!list.length || !fresh) break;
    }
    out.passes[p.name] = t;
  }
  const all = [...byId.values()];
  out.items = all;
  out.plannedIds = [...new Set(passIds.planned)];
  const unplannedItems = [...new Set(passIds.unplanned)].map((id) => byId.get(id)).filter(Boolean);
  out.open = all.filter(liveIsOpen).sort((a, b) => _liveTs(b) - _liveTs(a));
  out.primary = livePrimary(unplannedItems, all);
  const pid = out.primary ? _wid(out.primary) : null;
  const order = (pid ? [out.primary] : []).concat(out.open.filter((w) => _wid(w) !== pid)).slice(0, MAX_WRS_PER_UNIT);
  if (out.open.length + (pid && !out.open.some((w) => _wid(w) === pid) ? 1 : 0) > MAX_WRS_PER_UNIT) out.detailCapped = MAX_WRS_PER_UNIT;
  for (const w of order) {
    const id = _wid(w);
    if (!warm()) { out.warm = false; out.errors.push({ step: 'getServiceIfWarm', wrId: id, code: 'AAP_NOT_WARM', message: 'AAP went cold' }); break; }
    try { out.details[id] = (await withTimeout(aap.getServiceIfWarm(id), READ_TIMEOUT_MS, 'getServiceIfWarm')) || null; }
    catch (e) { out.errors.push(_err(e, 'getServiceIfWarm', { wrId: id })); if (_aapCold(e)) { out.warm = false; break; } }
  }
  // History for the primary, the same input refreshUnit's relayFacts used (8 s app cap, memory cache).
  if (pid && out.warm && warm() && typeof aap.getServiceHistoryCached === 'function') {
    try { out.history = await withTimeout(aap.getServiceHistoryCached(pid, out.primary.modifiedTimestamp), READ_TIMEOUT_MS, 'getServiceHistoryCached'); }
    catch (e) { out.errors.push(_err(e, 'getServiceHistoryCached', { wrId: pid })); }
  }
  return out;
}

function _decisivHostKey(d, srUrl) {
  const o = _safe(() => d.decisiv.originFor(srUrl), '');
  for (const k of Object.keys(DECISIV_HOSTS)) if (o === DECISIV_HOSTS[k]) return k;
  return o || 'unknown';
}
async function liveDecisiv(ref, d, stoppedHosts) {
  const out = { warm: false, host: _decisivHostKey(d, ref.srUrl), summary: null, page1: null, errors: [] };
  if (stoppedHosts.has(out.host)) { out.state = 'SESSION_INVALID'; return out; }
  out.warm = _safe(() => !!d.decisiv.isWarm(ref.srUrl), false);
  if (!out.warm) { out.state = 'NOT_WARM'; return out; }
  out.state = 'WARM';
  try {
    const s = await withTimeout(d.decisiv.getCaseStatusSummaryIfWarm(ref.estimateId, { srUrl: ref.srUrl }), READ_TIMEOUT_MS, 'getCaseStatusSummaryIfWarm');
    if (s && s.ok !== false) out.summary = s;
    else {
      out.errors.push({ step: 'getCaseStatusSummaryIfWarm', code: (s && s.code) || 'DECISIV_API_ERROR', message: 'not ok' });
      if (s && s.code === 'DECISIV_SESSION_INVALID') { stoppedHosts.add(out.host); out.state = 'SESSION_INVALID'; return out; }
      if (s && s.code === 'DECISIV_NOT_WARM') { out.warm = false; out.state = 'NOT_WARM'; return out; }
    }
  } catch (e) { out.errors.push(_err(e, 'getCaseStatusSummaryIfWarm')); }
  try {
    out.page1 = await withTimeout(d.decisiv.getActivityLogsIfWarm(ref.estimateId, { srUrl: ref.srUrl, page: 1, perPage: 50 }), READ_TIMEOUT_MS, 'getActivityLogsIfWarm');
  } catch (e) {
    out.errors.push(_err(e, 'getActivityLogsIfWarm'));
    if (e && e.code === 'DECISIV_SESSION_INVALID') { stoppedHosts.add(out.host); out.state = 'SESSION_INVALID'; }
    if (e && e.code === 'DECISIV_NOT_WARM') { out.warm = false; out.state = 'NOT_WARM'; }
  }
  return out;
}
function dtnaState(d) {
  if (process.env.FLEET_DEV_DV_DTNA === '0') return 'DISABLED';
  const ok = _safe(() => d.dtnaSession.canAutoSync() && !!d.dtnaCapture.current() && d.dtnaCapture.ageMs() < d.dtnaConstants.CONTEXT_MAX_AGE_MS, false);
  return ok ? 'WARM' : 'NOT_WARM';
}
async function liveDtna(ref, cachedEntry, d, now) {
  const out = { state: dtnaState(d), entry: null, errors: [] };
  if (out.state !== 'WARM') return out;
  try {
    // silent:true: a rejected context may only trigger the silent forced refresh (no credential
    // auto-fill, respects the app's sign-in guard and cooldown). Plan §7.
    const rec = await withTimeout(d.dtnaClient.getCaseRecord(ref.caseId, { silent: true }), READ_TIMEOUT_MS, 'dtna getCaseRecord');
    if (!rec || !rec.ok) { out.errors.push({ step: 'dtna getCaseRecord', code: (rec && rec.code) || 'DTNA_ERROR', message: 'not ok' }); return out; }
    const com = await withTimeout(d.dtnaClient.getComments(ref.caseId, { silent: true }), READ_TIMEOUT_MS, 'dtna getComments');
    if (!com || !com.ok) { out.errors.push({ step: 'dtna getComments', code: (com && com.code) || 'DTNA_ERROR', message: 'not ok' }); return out; }
    const c = _isObj(cachedEntry) ? cachedEntry : {};
    const ro = c.repairOrderId ? { Id: c.repairOrderId, Name: c.repairOrderNo || '' } : null;
    const e = d.dtnaClient.normalizeCase(rec.value, ro, com.value, { caseId: ref.caseId, now });
    if (!e.caseNumber && c.caseNumber) e.caseNumber = c.caseNumber;
    out.entry = e;
  } catch (e) { out.errors.push(_err(e, 'dtna read')); }
  return out;
}

// ── 3. live row (plan §3.4, on a clone only) ────────────────────────────────
const OVERLAY_KEYS = ['vendor', 'serviceState', 'subState', 'workRequestId', 'serviceUrl', 'serviceCategory', 'created', 'completed',
  'issueDetails', 'issueSummary', 'level1', 'level2', 'vendorWorkOrderId', 'estimatePendingCost', 'escalations', 'aapExpectedCompletedAt',
  'reportedLocationType', 'reportedLocationName', 'destinationType', 'destinationName', 'destinationCity', 'destinationState'];
const DETAIL_KEYS = ['fullConversation'];
const OFFSITE_KEYS = ['offsiteShopEventUrl', 'offsiteShopEvent', 'savedOffsiteUrl', 'asistSrUrl', 'asistSource', 'asistLabel'];
const EXTRACT_KEYS = ['relayFacts', 'relayFactsWr', 'createdBy', 'needBy', 'cause', 'correction', 'totalCost'];
function _clone(v) { return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v)); }
// Steps 1-3: AAP overlay + live secondaries.
function buildLiveRowAap(cachedRow, live, d, xf, now) {
  const liveRow = _clone(cachedRow);
  if (!live || !live.primary) return liveRow;
  const pid = _wid(live.primary);
  const detail = live.details[pid] || null;
  const fr = d.mapper.toFleetRow(live.primary, null, detail, xf && xf.enabled ? { extract: xf, history: live.history, now } : undefined) || {};
  const sameWr = _s(cachedRow.workRequestId) === pid;
  for (const k of OVERLAY_KEYS) { if (fr[k] !== undefined) liveRow[k] = fr[k]; else delete liveRow[k]; }
  if (detail) {
    for (const k of DETAIL_KEYS) liveRow[k] = fr[k];
    // Offsite URL: the app carries the previous value for the same WR when the fresh one is blank.
    const liveUrl = _s(fr.offsiteShopEventUrl).trim();
    if (liveUrl || !sameWr) {
      for (const k of OFFSITE_KEYS) liveRow[k] = fr[k] == null ? '' : fr[k];
      liveRow._offsiteWrId = liveUrl ? pid : '';
    }
    if (xf && xf.enabled) for (const k of EXTRACT_KEYS) { if (fr[k] !== undefined) liveRow[k] = fr[k]; else delete liveRow[k]; }
  } else if (!sameWr) {
    for (const k of DETAIL_KEYS.concat(OFFSITE_KEYS, EXTRACT_KEYS)) delete liveRow[k];
    liveRow._offsiteWrId = '';
  }
  if (!sameWr) { delete liveRow.asistNotes; delete liveRow.offsiteFacts; }
  const planned = new Set(live.plannedIds || []);
  liveRow._secondaryWRs = live.open.filter((w) => _wid(w) !== pid)
    .sort((a, b) => (planned.has(_wid(a)) ? 1 : 0) - (planned.has(_wid(b)) ? 1 : 0))
    .map((w) => _safe(() => d.mapper.toSecondaryWR(w, live.details[_wid(w)] || null, { wrType: planned.has(_wid(w)) ? 'planned' : undefined }), null))
    .filter(Boolean);
  liveRow._plannedWRData = liveRow._secondaryWRs.find((s) => s._wrType === 'planned') || null;
  return liveRow;
}
// Steps 4-5: Decisiv notes splice (note-watch recipe) + wo-facts mirrors on the clone.
function finishLiveRow(liveRow, dec, ref, d, xf, now) {
  if (dec && dec.page1 && ref) {
    const notes = _safe(() => d.noteWatch.notesOf(dec.page1), null);
    if (notes) {
      let text = '';
      try { text = d.decisiv.formatActivityLogs(dec.page1).text; } catch (_) { text = ''; }
      liveRow.asistNotes = d.noteWatch.spliceAsistNotes(liveRow.asistNotes, text);
      if (xf && xf.enabled) {
        try {
          const prev = liveRow.offsiteFacts;
          const block = d.woExtract.extractDecisivNotes(notes, {
            estimateId: ref.estimateId, estimateDetail: prev && prev.dealer ? { estimate: { dealer: prev.dealer } } : null, now,
          });
          if (block && Array.isArray(block.facts)) liveRow.offsiteFacts = block;
        } catch (_) { /* keep cached facts */ }
      }
    }
  }
  if (xf && xf.enabled) { try { d.woFacts.refreshRowFacts(liveRow, xf, new Date(now).toISOString().slice(0, 10)); } catch (_) { /* clone only */ } }
  return liveRow;
}

// ── 4. comparisons ─────────────────────────────────────────────────────────
function _events(row, via) {
  const rf = row && row.relayFacts;
  return (rf && Array.isArray(rf.events) ? rf.events : []).filter((e) => e && (!via || e.via === via));
}
function _relayCommentAt(row, wrId) { return row && _s(row.relayFactsWr) === wrId ? _maxMs(_events(row, 'comment').map((e) => e.at)) : null; }
function _estimateFactAt(row) {
  const rf = row && row.relayFacts;
  return _maxMs((rf && Array.isArray(rf.facts) ? rf.facts : []).filter((f) => f && f.kind === 'estimate').map((f) => f.at || (f.prov && f.prov.at)));
}
// Newest "MM/DD - who: text" line of a commentsToTimeline thread (date only), year from now.
function _convLast(conv, now) {
  const lines = _s(conv).split('\n').filter((l) => /^\d{2}\/\d{2} -/.test(l));
  if (!lines.length) return null;
  const l = lines[lines.length - 1];
  const m = /^(\d{2})\/(\d{2}) -( [^:]*)?: ?(.*)$/.exec(l);
  if (!m) return null;
  const y = new Date(now).getFullYear();
  let at = Date.UTC(y, Number(m[1]) - 1, Number(m[2]));
  if (at > now + 2 * 24 * HOUR) at = Date.UTC(y - 1, Number(m[1]) - 1, Number(m[2]));
  return { at, author: _s(m[3]).replace(/\[internal\]/, '').trim(), text: m[4] || '' };
}
function _liveComments(d, detail) { return detail ? _safe(() => d.mapper.collectAllComments(detail), []) : []; }
function _liveEstimateAt(item, detail) {
  const wos = detail && Array.isArray(detail.workOrders) ? detail.workOrders : [];
  return _maxMs([item && item.estimateUpdatedAt].concat(wos.map((w) => w && w.estimate && w.estimate.estimateUpdatedAt)));
}
function _liveFix(item) {
  const ll = (item && item.latestLocation) || {};
  return { at: _ms(ll.latestLocationTimestamp ?? ll.timestamp ?? ll.locationTimestamp), geofence: (() => {
    const g0 = Array.isArray(ll.geoFences) && ll.geoFences.length ? ll.geoFences[0] : null;
    return _s((g0 && (typeof g0 === 'string' ? g0 : (g0.name || g0.geofenceName))) || ll.yardBuildingID || '');
  })() };
}
function _noteTimes(page1, d) {
  const notes = _safe(() => d.noteWatch.notesOf(page1), null) || [];
  return { notes, newest: _maxMs(notes.map((n) => n && (n.created_at || n.createdAt))), ids: _safe(() => d.noteWatch.noteIds(notes), []) };
}
function _newestDealerNote(d, row) {
  const ns = _safe(() => d.fuLedger.parseNotes(row), []).filter((n) => n.side === 'dealer' || n.side === 'oem');
  const n = ns[ns.length - 1];
  return n ? { at: _iso(n.at), author: _redact(n.author).slice(0, 80), side: n.side, text: _text(n.text) } : null;
}
function _refOf(d, row) {
  const r = _safe(() => d.followUp.replyRefOf(row), null);
  if (r) return { kind: 'decisiv', estimateId: r.estimateId, srUrl: r.srUrl, caseId: null };
  const t = _safe(() => d.followUp.dtnaRefOf(row), null);
  if (t) return { kind: 'dtna', estimateId: null, srUrl: null, caseId: t.caseId, caseNumber: t.caseNumber || null };
  if (_s(row && row.asistSource) === 'service_request' || /decisiv\.net/i.test(_s(row && row.asistSrUrl))) return { kind: 'service_request', estimateId: null, srUrl: _s(row.asistSrUrl) || null, caseId: null };
  return { kind: 'none', estimateId: null, srUrl: null, caseId: null };
}
// Live AAP counts as read when the unplanned search pass succeeded.
function _aapRead(live) { return !!(live && live.warm && live.passes && live.passes.unplanned && !live.passes.unplanned.error); }
function _locClass(kind) { return kind === 'yard' ? 'AT_YARD' : (kind === 'dealer' ? 'AT_DEALER' : 'UNRESOLVED'); }
const _cmpPrefix = (a, b) => _text(a, 120).toLowerCase() === _text(b, 120).toLowerCase();

function freshnessRows(x, d) {
  const { cachedRow, live, dec, dtna, rt, gate, fleetSyncedAt, canonicalUnit, now } = x;
  const rows = [];
  const aapOk = _aapRead(live);
  const byId = new Map((live && live.items ? live.items : []).map((w) => [_wid(w), w]));
  const cachedWrs = cachedOpenWrs(cachedRow);
  const ids = [...new Set(cachedWrs.filter((w) => w.open).map((w) => w.wrId).concat(live && live.open ? live.open.map(_wid) : []))];
  const liveNewest = [];
  for (const id of ids) {
    const item = byId.get(id);
    const cw = cachedWrs.find((w) => w.wrId === id);
    const detail = live && live.details ? live.details[id] : null;
    rows.push(freshRow('wr.modified', fleetSyncedAt, item ? item.modifiedTimestamp : null, { wrId: id, note: !aapOk ? 'AAP_NOT_READ' : (cw ? undefined : 'not in cache') }));
    if (item) liveNewest.push(item.modifiedTimestamp);
    let cAt = null;
    let basis = null;
    if (cw && cw.kind === 'primary') { cAt = _relayCommentAt(cachedRow, id); basis = 'relayFacts.events'; }
    if (cAt == null && cw) { const c = _convLast(cw.entry.fullConversation, now); if (c) { cAt = c.at; basis = 'fullConversation date only'; } }
    const lAt = _maxMs(_liveComments(d, detail).map((c) => c.timestamp));
    if (lAt != null) liveNewest.push(lAt);
    const fr = freshRow('wr.lastComment', cAt, lAt, { wrId: id, basis });
    if (basis === 'fullConversation date only' && fr.stale != null) fr.stale = lAt > cAt + 24 * HOUR;   // day resolution
    if (!detail) fr.note = 'live detail not read';
    rows.push(fr);
  }
  const pid = _s(cachedRow.workRequestId);
  const pDetail = live && live.details ? live.details[pid] : null;
  rows.push(freshRow('wr.detailExtractedAt', cachedRow.relayFacts && cachedRow.relayFacts.at, pDetail && pDetail.workRequest ? pDetail.workRequest.modifiedDateTime : null, { wrId: pid }));
  const pItem = byId.get(pid);
  rows.push(freshRow('estimate.updatedAt', _estimateFactAt(cachedRow), pItem ? _liveEstimateAt(pItem, pDetail) : null, { wrId: pid }));
  // Decisiv
  if (dec) {
    const nw = rt && rt.unitState ? rt.unitState.notewatch : null;
    const lt = dec.page1 ? _noteTimes(dec.page1, d) : null;
    const extra = { asistScrapedAt: _iso(cachedRow.asistScrapedAt), notewatchCheckedAt: _iso(nw && nw.checkedAt) };
    if (!dec.warm) extra.note = dec.state || 'NOT_WARM';
    rows.push(freshRow('offsite.lastNote', _maxMs(_safe(() => d.fuLedger.parseNotes(cachedRow), []).map((n) => n.at)), lt ? lt.newest : null, extra));
    if (lt && lt.newest != null) liveNewest.push(lt.newest);
    const seen = new Set(nw && Array.isArray(nw.seenIds) ? nw.seenIds.map(String) : []);
    const fresh = lt ? lt.ids.filter((id) => !seen.has(id)) : [];
    const nr = freshRow('offsite.newNoteIds', nw && nw.checkedAt, lt ? lt.newest : null, { count: lt ? fresh.length : null });
    nr.stale = lt ? fresh.length > 0 : null;
    if (!dec.warm) nr.note = dec.state || 'NOT_WARM';
    rows.push(nr);
    const dc = x.cachedDc || {};
    rows.push(freshRow('offsite.stage', cachedRow.offsiteStageSince || cachedRow._stageReadAt || dc.stageSince, dec.summary ? dec.summary.since : null,
      dec.warm ? {} : { note: dec.state || 'NOT_WARM' }));
  }
  if (dtna) {
    const c = x.cachedDtna || {};
    const r = freshRow('dtna.lastComment', c.lastCommentAt || c.pulledAt, dtna.entry ? dtna.entry.lastCommentAt : null, { pulledAt: _iso(c.pulledAt) });
    if (dtna.state !== 'WARM') r.note = dtna.state;
    rows.push(r);
    if (dtna.entry) liveNewest.push(dtna.entry.lastCommentAt);
  }
  const fix = _liveFix(pItem);
  rows.push(freshRow('location.fix', cachedRow.assetGeofenceAt || (cachedRow.rtLocation && cachedRow.rtLocation.fixAt), fix.at, { rtFixAt: _iso(cachedRow.rtLocation && cachedRow.rtLocation.fixAt) }));
  const newest = _maxMs(liveNewest);
  rows.push(freshRow('timeline.builtAt', rt && rt.unitState ? rt.unitState.builtAt : null, newest));
  rows.push(freshRow('autopilot.gateAt', gate ? gate.at : null, newest));
  rows.push(freshRow('canonical.updatedAt', canonicalUnit && canonicalUnit.updatedAt, newest));
  return rows;
}

function accuracyRows(x, d) {
  const { cachedRow, liveRow, live, dec, dtna, rt, canonicalUnit, now } = x;
  const rows = [];
  const liveContext = [];
  const aapOk = _aapRead(live);
  const byId = new Map((live && live.items ? live.items : []).map((w) => [_wid(w), w]));
  const cachedWrs = cachedOpenWrs(cachedRow);
  const cOpen = cachedWrs.filter((w) => w.open).map((w) => w.wrId).sort();
  const lOpen = aapOk ? live.open.map(_wid).sort() : null;
  if (lOpen) {
    const missingInApp = lOpen.filter((id) => !cOpen.includes(id));
    const goneLive = cOpen.filter((id) => !lOpen.includes(id));
    rows.push(accRow('wr.openSet', cOpen, lOpen, !missingInApp.length && !goneLive.length, { missingInApp, goneLive,
      plannedPassLive: live.passes.planned || null, cachedPlannedPassOk: cachedRow._plannedPassOk === undefined ? null : cachedRow._plannedPassOk }));
    const lp = live.primary ? _wid(live.primary) : null;
    rows.push(accRow('wr.primary', _s(cachedRow.workRequestId) || null, lp, (_s(cachedRow.workRequestId) || null) === lp));
  } else {
    rows.push(accRow('wr.openSet', cOpen, null, null, { note: 'AAP_NOT_READ' }));
    rows.push(accRow('wr.primary', _s(cachedRow.workRequestId) || null, null, null, { note: 'AAP_NOT_READ' }));
  }
  // Per WR (cached entries that are also live).
  for (const cw of cachedWrs) {
    const item = byId.get(cw.wrId);
    const e = cw.entry;
    const primary = cw.kind === 'primary';
    if (!item) {
      if (aapOk && cw.open) rows.push(accRow('wr.status', e.serviceState || null, null, null, { wrId: cw.wrId, note: 'not in live search' }));
      continue;
    }
    const st = liveStatusOf(item);
    rows.push(accRow('wr.status', e.serviceState || null, st.displayText || st.value || null, statusMatch(e.serviceState, st), { wrId: cw.wrId }));
    const lSub = _isObj(item.subStatus) ? (item.subStatus.value || item.subStatus.displayText) : item.subStatus;
    rows.push(accRow('wr.subStatus', e.subState || null, lSub || null, norm(e.subState) === norm(lSub), { wrId: cw.wrId }));
    const cCost = primary ? e.estimatePendingCost : e.totalCost;
    rows.push(accRow('estimate.pendingCost', cCost === '' ? null : cCost, item.totalEstimatePendingApprovalCost == null ? null : item.totalEstimatePendingApprovalCost,
      moneyEq(cCost, item.totalEstimatePendingApprovalCost), { wrId: cw.wrId, cachedField: primary ? 'estimatePendingCost' : 'totalCost' }));
    const lv = _safe(() => d.mapper.mapVendor(item.vendor), _s(item.vendor));
    rows.push(accRow('vendor', e.vendor || null, lv || null, norm(_safe(() => d.mapper.mapVendor(e.vendor), e.vendor)) === norm(lv), { wrId: cw.wrId }));
    if (primary) rows.push(accRow('escalations', escSet(e.escalations), escSet(item.escalations), _setEq(escSet(e.escalations), escSet(item.escalations)), { wrId: cw.wrId }));
  }
  // Live-only context (not compared) + wr.state informational.
  for (const w of aapOk ? live.open : []) {
    const id = _wid(w);
    const det = live.details[id];
    const wr = (det && det.workRequest) || {};
    liveContext.push({ wrId: id, vendorIntegrationType: w.vendorIntegrationType || wr.vendorIntegrationType || null, callType: wr.callType || null,
      isRepairComplete: wr.isRepairComplete == null ? (w.isRepairComplete == null ? null : w.isRepairComplete) : wr.isRepairComplete,
      estimateUpdatedBy: w.estimateUpdatedBy ? _redact(w.estimateUpdatedBy).slice(0, 80) : null, costAuthorizedBy: w.costAuthorizedBy ? _redact(w.costAuthorizedBy).slice(0, 80) : null });
    if (det) rows.push(accRow('wr.state', null, wr.stateDisplay || wr.state || null, null, { wrId: id, note: 'informational (not cached)' }));
  }
  const pid = _s(cachedRow.workRequestId);
  const pItem = byId.get(pid);
  const pDetail = live && live.details ? live.details[pid] : null;
  const lastWo = rt && rt.unitState && rt.unitState.status ? rt.unitState.status.lastWo : undefined;
  if (lastWo !== undefined && live && live.primary) {
    const l = _s(liveRow.serviceState) + '|' + _s(liveRow.subState);
    rows.push(accRow('timeline.lastWo', lastWo, l, norm(lastWo) === norm(l)));
  }
  const xf = x.xf || {};
  const haveLive = !!(live && live.primary);
  const pc = pendingSignal(cachedRow, { primary: true });
  const pl = pendingSignal(liveRow, { primary: true });
  rows.push(accRow('estimate.pending', pc, haveLive ? pl : null, haveLive ? pc.pending === pl.pending : null));
  if (xf.enabled && pDetail) {
    rows.push(accRow('estimate.status', cachedRow.estimateStatus || null, liveRow.estimateStatus || null, _s(cachedRow.estimateStatus) === _s(liveRow.estimateStatus)));
    rows.push(accRow('estimate.submittedAt', _iso(cachedRow.estimateSubmittedAt), _iso(liveRow.estimateSubmittedAt), timeEq(cachedRow.estimateSubmittedAt, liveRow.estimateSubmittedAt)));
    rows.push(accRow('estimate.submittedAmount', cachedRow.estimateSubmittedAmount === '' ? null : cachedRow.estimateSubmittedAmount,
      liveRow.estimateSubmittedAmount === '' ? null : liveRow.estimateSubmittedAmount, moneyEq(cachedRow.estimateSubmittedAmount, liveRow.estimateSubmittedAmount)));
  } else {
    rows.push(accRow('estimate.status', cachedRow.estimateStatus || null, null, null, { note: xf.enabled ? 'live detail not read' : 'extraction flag off' }));
  }
  const ep = rt && rt.openEpisode ? rt.openEpisode : null;
  rows.push(accRow('daysDown.anchor', _iso(cachedRow.created), haveLive ? _iso(liveRow.created) : null, haveLive ? timeEq(cachedRow.created, liveRow.created) : null, {
    rtEpisodeOpenedAt: ep ? _iso(ep.openedAt) : null, rtEpisodeOpenedBasis: ep ? ep.openedBasis : null,
    downtimeDaysCached: _safe(() => d.followUp.downtimeDaysOf(cachedRow, now), null), downtimeDaysLive: haveLive ? _safe(() => d.followUp.downtimeDaysOf(liveRow, now), null) : null,
  }));
  if (pItem) {
    const rl = _isObj(pItem.reportedLocation) ? pItem.reportedLocation : {};
    const c = [cachedRow.reportedLocationType || '', cachedRow.reportedLocationName || ''];
    const l = [_s(rl.type), _s(rl.geofenceName || rl.code)];
    rows.push(accRow('reportedLocation', c.join(' / '), l.join(' / '), norm(c[0]) === norm(l[0]) && norm(c[1]) === norm(l[1])));
  }
  if (pDetail) {
    const dst = _isObj(pDetail.workRequest && pDetail.workRequest.destination) ? pDetail.workRequest.destination : {};
    const c = [cachedRow.destinationName, cachedRow.destinationCity, cachedRow.destinationState].map(_s);
    const l = [dst.code, dst.city, dst.subRegion].map(_s);
    rows.push(accRow('destination', c.join(' / '), l.join(' / '), c.every((v, i) => norm(v) === norm(l[i])),
      { note: 'cached comes from the search item (destinationLocation, not destination): blank expected' }));
  }
  const cRef = _refOf(d, cachedRow);
  const lRef = _refOf(d, liveRow);
  rows.push(accRow('offsite.ref', cRef, pDetail ? lRef : null, pDetail ? (cRef.kind === lRef.kind && cRef.estimateId === lRef.estimateId && cRef.caseId === lRef.caseId) : null));
  // last comment (primary)
  if (pDetail) {
    const lc = _liveComments(d, pDetail);
    const L = lc[lc.length - 1] || null;
    const ce = _s(cachedRow.relayFactsWr) === pid ? _events(cachedRow, 'comment') : [];
    const C = ce.length ? ce.slice().sort((a, b) => (_ms(a.at) || 0) - (_ms(b.at) || 0))[ce.length - 1] : null;
    const cConv = _convLast(cachedRow.fullConversation, now);
    const cached = C || cConv ? { at: _iso(C ? C.at : null), author: _redact((C && C.author) || (cConv && cConv.author) || '').slice(0, 80) || null,
      side: C ? C.side : null, internal: C ? !!C.internal : null, text: cConv ? _text(cConv.text) : null } : null;
    const liveV = L ? { at: _iso(L.timestamp), author: _redact(L.createdBy || '').slice(0, 80) || null,
      side: _safe(() => d.woExtract.classifyRelayAuthor(L.createdBy).side, null), internal: !!L.internalOnly, text: _text(L.text),
      externalConsumers: Array.isArray(L.externalConsumers) ? L.externalConsumers.slice(0, 5) : null } : null;
    let match = null;
    if (!cached && !liveV) match = true;
    else if (!cached || !liveV) match = false;
    else {
      match = (cached.at == null || timeEq(cached.at, liveV.at)) && _s(cached.author) === _s(liveV.author)
        && (cached.text == null || _cmpPrefix(cached.text, liveV.text)) && (cached.internal == null || cached.internal === liveV.internal);
    }
    rows.push(accRow('lastComment', cached, liveV, match, { wrId: pid }));
  }
  // Offsite (Decisiv)
  const dcC = x.cachedDc || null;
  if (dec) {
    const nr = dec.warm ? {} : { note: dec.state || 'NOT_WARM' };
    const cStage = _safe(() => d.OT.stageOf(cachedRow.offsiteStage), null);
    const lStage = dec.summary ? _safe(() => d.OT.stageOf(dec.summary.stage), null) : null;
    rows.push(accRow('offsite.stage', { row: cachedRow.offsiteStage || null, rowDetail: cachedRow.offsiteStageDetail || null, cache: dcC ? dcC.stage || null : null,
      cacheStatus: dcC ? dcC.stageStatus || null : null, timeline: rt && rt.unitState && rt.unitState.status ? rt.unitState.status.stage || null : null, norm: cStage },
    dec.summary ? { stage: dec.summary.stage || null, status: dec.summary.status || null, norm: lStage } : null, dec.summary ? cStage === lStage : null, nr));
    const nC = _newestDealerNote(d, cachedRow);
    const nL = dec.page1 ? _newestDealerNote(d, liveRow) : null;
    rows.push(accRow('offsite.lastDealerNote', nC, nL, dec.page1 ? (!nC && !nL) || (!!nC && !!nL && timeEq(nC.at, nL.at) && nC.author === nL.author && nC.side === nL.side && _cmpPrefix(nC.text, nL.text)) : null, nr));
  }
  {
    const epC = _safe(() => d.followUp.episodeOf(cachedRow), {}) || {};
    const epL = _safe(() => d.followUp.episodeOf(liveRow), {}) || {};
    const aC = _safe(() => d.OT.resolveApproval({ row: cachedRow, decisivCase: dcC, now, episode: { startMs: epC.startMs } }), null);
    const aL = haveLive ? _safe(() => d.OT.resolveApproval({ row: liveRow, decisivCase: x.liveDc, now, episode: { startMs: epL.startMs } }), null) : null;
    rows.push(accRow('offsite.approval', aC ? { state: aC.state, source: aC.source } : null, aL ? { state: aL.state, source: aL.source } : null,
      aL ? !!aC && aC.state === aL.state && aC.source === aL.source : null, { fleetStatusLive: false }));
  }
  // location.class
  if (pItem) {
    const fix = _liveFix(pItem);
    const dl = _safe(() => d.location.dealerOf(cachedRow, dcC, x.cachedDtna), { names: [], city: '' });
    const kind = fix.geofence ? _safe(() => d.location.geofenceKind(fix.geofence, { domicile: cachedRow.domicileSite, tokens: d.location.dealerTokens(dl.names), city: dl.city }), '') : '';
    const lCls = _locClass(kind);
    const rtl = _isObj(cachedRow.rtLocation) ? cachedRow.rtLocation : {};
    const rtStatusLoc = rt && rt.unitState && rt.unitState.status && rt.unitState.status.location ? rt.unitState.status.location.cls || null : null;
    rows.push(accRow('location.class', { cls: rtl.cls || null, everAtDealer: !!rtl.everAtDealer, arrivedAt: _iso(rtl.arrivedAt), timeline: rtStatusLoc },
      { cls: lCls, geofence: fix.geofence || null }, lCls === 'UNRESOLVED' ? null : rtl.cls === lCls));
  }
  // tow
  {
    const tp = (row, dc) => _safe(() => d.CE.towPending({ row, dcEntry: dc, notes: d.fuLedger.parseNotes(row), now }).pending, null);
    const cT = { towRefs: cachedRow.towRefs || '', pending: tp(cachedRow, dcC), timeline: rt && rt.unitState && rt.unitState.status ? rt.unitState.status.towPending == null ? null : !!rt.unitState.status.towPending : null };
    const lT = haveLive ? { towRefs: liveRow.towRefs || '', pending: tp(liveRow, x.liveDc) } : null;
    rows.push(accRow('tow', cT, lT, lT ? cT.towRefs === lT.towRefs && cT.pending === lT.pending : null));
  }
  if (dtna && dtna.entry) {
    const c = x.cachedDtna || {};
    const l = dtna.entry;
    rows.push(accRow('dtna.caseStatus', c.caseStatus || null, l.caseStatus || null, norm(c.caseStatus) === norm(l.caseStatus)));
    rows.push(accRow('dtna.offsiteStage', c.offsiteStage || null, l.offsiteStage || null, norm(c.offsiteStage) === norm(l.offsiteStage)));
    rows.push(accRow('dtna.commentCount', c.commentCount == null ? null : c.commentCount, l.commentCount, Number(c.commentCount) === Number(l.commentCount)));
    rows.push(accRow('dtna.approvedTotal', c.approvedTotal == null ? null : c.approvedTotal, l.approvedTotal, moneyEq(c.approvedTotal, l.approvedTotal)));
  } else if (dtna) {
    rows.push(accRow('dtna.caseStatus', (x.cachedDtna && x.cachedDtna.caseStatus) || null, null, null, { note: dtna.state }));
  }
  const cu = _isObj(canonicalUnit) ? canonicalUnit : null;
  rows.push(accRow('canonical', cu ? { location: cu.location || null, status: cu.status || null, phase: cu.phase || null, decisionRequired: cu.decisionRequired == null ? null : cu.decisionRequired,
    awaitingReply: cu.awaitingReply == null ? null : cu.awaitingReply, nextActionType: cu.nextActionType || null, updatedAt: _iso(cu.updatedAt) } : null, null, null, { note: 'cached only (AI-derived)' }));
  return { rows, liveContext };
}

// ── 5. autopilot decision inputs (plan §4.2, read-only re-evaluation) ────────
function summariseEval(ev) {
  if (!ev) return null;
  const items = Array.isArray(ev.items) ? ev.items : [];
  const q = items.find((it) => it && it.action === 'dealerQuestion');
  return {
    decision: ev.decision || null, gate: ev.gate || null, gateDetail: ev.gateDetail || null, episodeKey: ev.episodeKey || null,
    approval: ev.approval ? { state: ev.approval.state || null, source: ev.approval.source || null } : null,
    items: items.map((it) => ({ action: it.action, template: it.template || null, fingerprint: it.fingerprint || null, gate: it.gate || null, escalate: !!it.escalate })),
    newEvidenceAt: _iso(ev.newEvidenceAt),
    question: q ? { noteAt: _iso(q.noteAt), side: q.side || null, trigger: q.trigger || null } : null,
  };
}
function diffEval(a, b) {
  const reasons = [];
  if (!a || !b) return { changed: null, reasons: [!a ? 'cached evaluation failed' : 'live evaluation failed'] };
  const st = (s) => (s && s.approval ? s.approval.state + ' (' + s.approval.source + ')' : 'none');
  if ((a.approval && a.approval.state) !== (b.approval && b.approval.state)) reasons.push('approval: cached ' + st(a) + ' → live ' + st(b));
  if (!!a.question !== !!b.question) reasons.push('dealerQuestion: cached ' + (a.question ? 'yes (note ' + a.question.noteAt + ')' : 'none') + ' → live ' + (b.question ? 'yes (note ' + b.question.noteAt + ')' : 'none'));
  if (a.gate !== b.gate) reasons.push('gate ' + (a.gate || 'none') + ' → ' + (b.gate || 'none'));
  if (a.decision !== b.decision) reasons.push('decision ' + a.decision + ' → ' + b.decision);
  const ka = a.items.map((i) => i.action + ':' + i.fingerprint).sort();
  const kb = b.items.map((i) => i.action + ':' + i.fingerprint).sort();
  if (!_setEq(ka, kb)) reasons.push('actions ' + (a.items.map((i) => i.action).join(',') || 'none') + ' → ' + (b.items.map((i) => i.action).join(',') || 'none') + (a.items.map((i) => i.action).join() === b.items.map((i) => i.action).join() ? ' (fingerprints differ)' : ''));
  return { changed: reasons.length > 0, reasons };
}
function _evaluateFor(u, row, dc, dtnaCases, ctx, d) {
  const { cfg, now, canonicalUnit, openCase, aiVendor } = ctx;
  const fu = (cfg && cfg.followUp) || {};
  const ref = d.followUp.replyRefOf(row);
  const episodeKey = _s(row.workRequestId) + ':' + (ref ? ref.estimateId : 'none');
  const ep = d.followUp.episodeOf(row);
  const dtnaRef = ref ? null : d.followUp.dtnaRefOf(row);
  const dtnaEntry = dtnaRef && _isObj(dtnaCases[dtnaRef.caseId]) ? dtnaCases[dtnaRef.caseId] : null;
  const ledger = (_tbl(d, 'ap_fu_ledger') ? _safe(() => d.cs.ledgerFor(u, episodeKey), []) : []).slice();
  let commitments = _tbl(d, 'ap_fu_commitment') ? _safe(() => d.cs.commitmentsFor(u, episodeKey), []).slice() : [];
  let partsEtas = [];
  if (ep.startMs != null) {
    const episode = { startMs: ep.startMs };
    const have = new Set(ledger.map((l) => l.source + '|' + l.source_ref));
    for (const t of d.fuLedger.threadLedgerRows(row, { unit: u, episodeKey, episode, now, dtnaCase: dtnaEntry })) {
      if (!have.has(t.source + '|' + t.source_ref)) { ledger.push(t); have.add(t.source + '|' + t.source_ref); }
    }
    ledger.sort((a, b) => a.at - b.at);
    const from = ep.startMs - 3 * 24 * HOUR;
    const msgs = d.fuLedger.parseNotes(row)
      .filter((n) => (n.side === 'dealer' || n.side === 'oem') && n.episode !== 'prior' && n.at >= from && n.at <= now + 24 * HOUR)
      .map((n) => ({ at: n.at, side: n.side, source: 'decisiv', text: n.text }))
      .concat(d.fuLedger.relayMessages(row, { now, episode }).filter((m) => m.side === 'vendor').map((m) => ({ at: m.at, side: 'vendor', source: 'relay', text: m.text })))
      .concat(d.fuLedger.dtnaMessages(dtnaEntry, { now, episode }).filter((m) => m.side === 'dealer' || m.side === 'oem').map((m) => ({ at: m.at, side: m.side, source: 'dtna', text: m.text })));
    const pc = d.fuCommitments.parseCommitments(msgs, { unit: u, businessDays: fu.businessDays !== false });
    partsEtas = pc.partsEtas;
    const keys = new Set(commitments.map((c) => c.msg_key || c.msgKey));
    for (const m of pc.commitments) if (!keys.has(m.msgKey)) commitments.push(Object.assign({}, m, { unitId: u, episodeKey }));
  }
  const caseReasons = openCase ? (Array.isArray(openCase.reasons) ? openCase.reasons.slice() : []).concat(openCase.repair_phase ? [{ repair_phase: openCase.repair_phase }] : []) : [];
  return d.followUp.evaluate({
    row, canonicalUnit, decisivCase: ref ? dc || null : null, dtnaCase: dtnaEntry, ledger, commitments, partsEtas, caseReasons,
    aiVendorFollowUp: fu.scope === 'all' && aiVendor.has(u), now, cfg,
  });
}
function autopilotInputs(x, d) {
  const { unit, cachedRow, liveRow, live, gate, board, fleetSyncedAt, now } = x;
  const out = { cachedDecision: { stored: gate || null, storedItems: [], recomputed: null, storedMatchesRecomputed: null }, liveDecision: null, changed: null, reasons: [], estimatePending: null };
  if (!gate) out.cachedDecision.storedReason = board.reason || 'no gate stored for this unit';
  try {
    if (_tbl(d, 'ap_followup')) {
      out.cachedDecision.storedItems = (d.cs.listFollowUps({ unitId: unit, openOnly: true, limit: 20 }) || [])
        .map((r) => ({ action: r.action, status: r.status, template: r.template || null, gate: r.gate || null, staged_at: _iso(r.staged_at), fingerprint: r.fingerprint || null }));
    }
  } catch (e) { out.cachedDecision.storedItemsError = _err(e, 'listFollowUps'); }
  const cfg = _safe(() => d.apConfig.loadAutopilotConfig(), {}) || {};
  const ctx = { cfg, now, canonicalUnit: x.canonicalUnit || null, openCase: x.openCase || null, aiVendor: x.aiVendor || new Set() };
  const dcCache = x.decisivCaseCache || {};
  const dtnaCasesCached = x.dtnaCases || {};
  let cEv = null;
  let lEv = null;
  try {
    const ref = d.followUp.replyRefOf(cachedRow);
    cEv = summariseEval(_evaluateFor(unit, cachedRow, ref ? dcCache[ref.estimateId] : null, dtnaCasesCached, ctx, d));
  } catch (e) { out.cachedDecision.recomputedError = _err(e, 'evaluate cached'); }
  if (live && live.primary) {
    try {
      const dtnaLive = Object.assign({}, dtnaCasesCached);
      if (x.liveDtnaEntry && x.liveDtnaEntry.caseId) dtnaLive[x.liveDtnaEntry.caseId] = x.liveDtnaEntry;
      lEv = summariseEval(_evaluateFor(unit, liveRow, x.liveDc, dtnaLive, ctx, d));
    } catch (e) { out.liveDecisionError = _err(e, 'evaluate live'); }
  } else out.reasons.push('live AAP not read: no live evaluation');
  out.cachedDecision.recomputed = cEv;
  out.liveDecision = lEv;
  if (gate && cEv) {
    out.cachedDecision.storedMatchesRecomputed = gate.decision === cEv.decision && (gate.gate || null) === cEv.gate;
    if (!out.cachedDecision.storedMatchesRecomputed) out.reasons.push('stored ' + gate.decision + '/' + (gate.gate || 'none') + ' differs from a re-evaluation of the cached row (' + cEv.decision + '/' + (cEv.gate || 'none') + ')');
  }
  if (gate && _ms(gate.at) != null && _ms(fleetSyncedAt) != null && _ms(gate.at) < _ms(fleetSyncedAt)) out.reasons.push('stored gate is older than the cached row');
  if (lEv) {
    const df = diffEval(cEv, lEv);
    out.changed = df.changed;
    out.reasons = out.reasons.concat(df.reasons);
  }
  if (live && live.primary && _s(cachedRow.workRequestId) !== _wid(live.primary)) { out.changed = true; out.reasons.push('primary WR changed ' + (_s(cachedRow.workRequestId) || 'none') + ' → ' + _wid(live.primary)); }
  if (live && live.primary) {
    const lAt = _liveEstimateAt(live.primary, live.details[_wid(live.primary)]);
    const cAt = _estimateFactAt(cachedRow);
    if (lAt != null && (cAt == null || lAt > cAt + STALE_MS)) out.reasons.push('new estimate: live estimateUpdatedAt ' + _iso(lAt) + ' after cached ' + (_iso(cAt) || 'none'));
  }
  // MCS High Value Estimate inputs only (that action is not in this base; no decision asserted).
  const off = _safe(() => d.followUp.isOffsite(cachedRow, x.canonicalUnit || {}).offsite, null);
  const subAt = _ms(liveRow.estimateSubmittedAt || cachedRow.estimateSubmittedAt);
  out.estimatePending = { cached: pendingSignal(cachedRow, { primary: true }), live: live && live.primary ? pendingSignal(liveRow, { primary: true }) : null,
    offsite: off, submittedAt: _iso(subAt), ageHours: subAt == null ? null : Math.round(((now - subAt) / HOUR) * 10) / 10 };
  return out;
}

// ── 6. per unit ────────────────────────────────────────────────────────────
async function auditUnit(row, g, d) {
  const now = g.now;
  const unit = _normUnit(d, row.equipmentId);
  const res = { unit, state: 'OK', wrIds: null, freshness: [], accuracy: [], autopilotInputs: null, offsite: null, timeline: null, liveContext: [], errors: [] };
  const cachedWrs = cachedOpenWrs(row);
  const rt = rtState(_s(row.equipmentId), d) || rtState(unit, d);
  if (rt && rt.unitState) {
    const s = rt.unitState.status || {};
    res.timeline = { builtAt: _iso(rt.unitState.builtAt), rev: rt.unitState.rev, stage: s.stage || null, lastWo: s.lastWo || null,
      towPending: s.towPending == null ? null : !!s.towPending, eventCount: rt.eventCount, openEpisode: rt.openEpisode ? { openedAt: _iso(rt.openEpisode.openedAt), openedBasis: rt.openEpisode.openedBasis } : null,
      newestEventBySource: rt.newestBySource };
  } else if (rt && rt.error) res.errors.push(rt.error);
  // live AAP
  let live = null;
  if (g.aapWarm) {
    try { live = await liveAap(_s(row.equipmentId), d); } catch (e) { res.errors.push(_err(e, 'liveAap')); }
    if (live) res.errors.push(...live.errors);
    if (live && !live.warm) res.state = 'NOT_WARM';
  } else res.state = 'NOT_WARM';
  const xf = g.xf;
  let liveRow = _clone(row);
  try { if (live && live.primary) liveRow = buildLiveRowAap(row, live, d, xf, now); } catch (e) { res.errors.push(_err(e, 'buildLiveRow')); }
  // offsite: only when the WO has an offsite / Decisiv / DTNA ref (cached or live)
  const cRef = _refOf(d, row);
  const lRef = live && live.primary ? _refOf(d, liveRow) : cRef;
  const useRef = lRef.kind !== 'none' ? lRef : cRef;
  const cachedDc = cRef.estimateId ? g.decisivCaseCache[cRef.estimateId] || null : null;
  const dtnaCases = _isObj(g.dtnaCaseCache.cases) ? g.dtnaCaseCache.cases : {};
  const cachedDtna = cRef.caseId ? dtnaCases[cRef.caseId] || null : null;
  let dec = null;
  let dtna = null;
  let liveDc = useRef.estimateId ? g.decisivCaseCache[useRef.estimateId] || null : null;
  res.offsite = { warm: null, state: 'N/A', kind: useRef.kind, ref: useRef, cachedRef: cRef, fleetStatusLive: false, mismatches: [] };
  if (useRef.kind === 'decisiv') {
    try { dec = await liveDecisiv(useRef, d, g.stoppedHosts); } catch (e) { res.errors.push(_err(e, 'liveDecisiv')); }
    if (dec) {
      res.errors.push(...dec.errors);
      res.offsite.warm = !!dec.warm;
      res.offsite.state = dec.state || (dec.warm ? 'WARM' : 'NOT_WARM');
      res.offsite.host = dec.host;
      if (dec.summary) liveDc = d.casePage.mergeCaseStatus(liveDc, dec.summary, { now });
    }
  } else if (useRef.kind === 'dtna') {
    try { dtna = await liveDtna(useRef, dtnaCases[useRef.caseId], d, now); } catch (e) { res.errors.push(_err(e, 'liveDtna')); }
    if (dtna) { res.errors.push(...dtna.errors); res.offsite.warm = dtna.state === 'WARM'; res.offsite.state = dtna.state; }
  } else if (useRef.kind === 'service_request') {
    res.offsite.state = 'NO_ESTIMATE_REF';
  }
  try { liveRow = finishLiveRow(liveRow, dec && dec.warm ? dec : null, useRef.kind === 'decisiv' ? useRef : null, d, xf, now); } catch (e) { res.errors.push(_err(e, 'finishLiveRow')); }
  const canonicalUnit = g.canonUnits[unit] || g.canonUnits[row.equipmentId] || null;
  const gate = g.board.gates.get(unit) || null;
  const x = { unit, cachedRow: row, liveRow, live, dec, dtna, rt, gate, board: g.board, fleetSyncedAt: g.fleetSyncedAt, canonicalUnit, now, xf,
    cachedDc, liveDc, cachedDtna, liveDtnaEntry: dtna && dtna.entry, decisivCaseCache: g.decisivCaseCache, dtnaCases,
    openCase: g.openCases.get(unit) || null, aiVendor: g.aiVendor };
  res.wrIds = { cached: cachedWrs.filter((w) => w.open).map((w) => w.wrId), live: live && live.warm ? live.open.map(_wid) : null,
    primaryCached: _s(row.workRequestId) || null, primaryLive: live && live.primary ? _wid(live.primary) : null, detailCapped: live && live.detailCapped ? live.detailCapped : null };
  try { res.freshness = freshnessRows(x, d); } catch (e) { res.errors.push(_err(e, 'freshness')); }
  try { const a = accuracyRows(x, d); res.accuracy = a.rows; res.liveContext = a.liveContext; } catch (e) { res.errors.push(_err(e, 'accuracy')); }
  try { res.autopilotInputs = autopilotInputs(x, d); } catch (e) { res.errors.push(_err(e, 'autopilotInputs')); }
  res.offsite.mismatches = res.accuracy.filter((r) => r.match === false && /^(offsite|dtna)\./.test(r.field))
    .map((r) => r.field + ': cached ' + JSON.stringify(r.cached).slice(0, 160) + ' → live ' + JSON.stringify(r.live).slice(0, 160));
  if (res.state === 'OK' && res.errors.some((e) => e.step && /^(liveAap|buildLiveRow|freshness|accuracy|autopilotInputs)$/.test(e.step))) res.state = 'ERROR';
  return res;
}

function _summary(units) {
  const s = { units: units.length, ok: 0, notWarm: 0, errored: 0, deadline: 0, staleFields: 0, mismatches: 0, decisionChanged: 0, offsiteNotWarm: 0, byField: {} };
  for (const u of units) {
    if (u.state === 'OK') s.ok++; else if (u.state === 'NOT_WARM') s.notWarm++; else if (u.state === 'ERROR') s.errored++; else if (u.state === 'DEADLINE') s.deadline++;
    if (u.offsite && u.offsite.state === 'NOT_WARM') s.offsiteNotWarm++;
    for (const f of u.freshness || []) { if (f.stale === true) { s.staleFields++; (s.byField[f.field] = s.byField[f.field] || { stale: 0, mismatch: 0 }).stale++; } }
    for (const a of u.accuracy || []) { if (a.match === false) { s.mismatches++; (s.byField[a.field] = s.byField[a.field] || { stale: 0, mismatch: 0 }).mismatch++; } }
    if (u.autopilotInputs && u.autopilotInputs.changed === true) s.decisionChanged++;
  }
  return s;
}
function _write(outPath, doc) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(_trim(doc), null, 2), 'utf8');
}

// ── run / start ────────────────────────────────────────────────────────────
async function run(opts) {
  const o = opts || {};
  const d = _withDeps(o.deps);
  const outPath = o.outPath || OUT_PATH;
  const clock = typeof o.now === 'function' ? o.now : Date.now;
  const t0 = clock();
  const deadlineMs = Number.isFinite(o.deadlineMs) ? o.deadlineMs : DEADLINE_MS;
  const gapMs = Number.isFinite(o.unitGapMs) ? o.unitGapMs : UNIT_GAP_MS;
  const res = { outPath: null, writeError: null };
  try { _write(outPath, { probeComplete: false, startedAt: new Date(t0).toISOString() }); } catch (e) { res.writeError = _err(e, 'write stub'); }
  const doc = { probeComplete: false, generatedAt: new Date(t0).toISOString(), finishedAt: null, aapState: 'NOT_WARM', decisivState: {}, dtnaState: null,
    fleet: null, freshnessTop: [], bounds: { maxUnits: MAX_UNITS, maxWrsPerUnit: MAX_WRS_PER_UNIT, readTimeoutMs: READ_TIMEOUT_MS, deadlineMs, deadlineHit: false },
    unitCount: 0, summary: null, units: [], errors: [] };
  try {
    const aapWarm = _safe(() => !!d.aap.isWarm(), false);
    doc.aapState = aapWarm ? 'WARM' : 'NOT_WARM';
    for (const k of Object.keys(DECISIV_HOSTS)) doc.decisivState[k] = _safe(() => !!d.decisiv.isWarm(DECISIV_HOSTS[k]), false) ? 'WARM' : 'NOT_WARM';
    doc.dtnaState = dtnaState(d);
    const cached = readCached(d);
    doc.errors.push(...cached.errors);
    const rows = cached.fleet && Array.isArray(cached.fleet.rows) ? cached.fleet.rows : [];
    const sel = selectDownUnits(rows, d);
    const fleetSyncedAt = cached.fleet ? (cached.fleet.syncedAt || cached.fleet.scrapedAt || null) : null;
    doc.fleet = { source: cached.fleetSource, syncedAt: _iso(fleetSyncedAt), scrapedAt: _iso(cached.fleet && cached.fleet.scrapedAt), stale: cached.fleet ? cached.fleet.stale || null : null,
      rows: rows.length, downCount: sel.downCount, capped: sel.capped };
    const top = freshRow('fleet.syncedAt', fleetSyncedAt, t0);
    if (top.cachedAt) top.stale = t0 - _ms(fleetSyncedAt) > FLEET_STALE_MS;
    doc.freshnessTop.push(top);
    let xf = { enabled: false };
    try { xf = d.perfFlags.loadExtract() || { enabled: false }; } catch (_) { xf = { enabled: false }; }
    doc.extractFlag = !!xf.enabled;
    const board = readApBoard(d);
    doc.autopilotBoard = { enabled: board.enabled, reason: board.reason, gates: board.gates.size };
    const openCases = new Map();
    if (_tbl(d, 'ap_case')) { for (const c of _safe(() => d.cs.listOpen(), []) || []) if (c && c.unit_id) openCases.set(_s(c.unit_id).toUpperCase(), c); }
    const aiVendor = _tbl(d, 'ap_case') ? _safe(() => d.cs.openCasesWithVendorFollowUp(), new Set()) || new Set() : new Set();
    const canon = cached.canonicalState && _isObj(cached.canonicalState.units) ? cached.canonicalState.units : {};
    const g = { now: t0, aapWarm, xf, board, openCases, aiVendor, canonUnits: canon, fleetSyncedAt, stoppedHosts: new Set(),
      decisivCaseCache: _isObj(cached.decisivCaseCache) ? cached.decisivCaseCache : {}, dtnaCaseCache: _isObj(cached.dtnaCaseCache) ? cached.dtnaCaseCache : {} };
    doc.unitCount = sel.rows.length;
    for (const row of sel.rows) {
      const left = t0 + deadlineMs - clock();
      if (left <= 0) {
        doc.bounds.deadlineHit = true;
        doc.units.push({ unit: _normUnit(d, row.equipmentId), state: 'DEADLINE', wrIds: { cached: cachedOpenWrs(row).filter((w) => w.open).map((w) => w.wrId) }, freshness: [], accuracy: [], autopilotInputs: null, offsite: null, errors: [] });
        continue;
      }
      g.now = clock();
      try { doc.units.push(await withTimeout(auditUnit(row, g, d), left, 'unit')); }
      catch (e) {
        if (e && e.code === 'PROBE_READ_TIMEOUT') doc.bounds.deadlineHit = true;
        doc.units.push({ unit: _normUnit(d, row.equipmentId), state: e && e.code === 'PROBE_READ_TIMEOUT' ? 'DEADLINE' : 'ERROR', freshness: [], accuracy: [], autopilotInputs: null, offsite: null, errors: [_err(e, 'auditUnit')] });
      }
      if (gapMs > 0) await _sleep(gapMs);
    }
    doc.summary = _summary(doc.units);
    doc.probeComplete = true;
  } catch (e) {
    doc.fatal = _err(e, 'run');
    doc.probeComplete = false;
  }
  doc.finishedAt = new Date(clock()).toISOString();
  try { _write(outPath, doc); res.outPath = outPath; } catch (e) { res.writeError = _err(e, 'write'); }
  res.doc = doc;
  return res;
}

// Waits (non-blocking) for the app's own AAP page to be warm, then (bounded) for a Decisiv window, then runs once.
function start({ log } = {}, opts) {
  if (process.env.FLEET_DEV_AP_LIVECHECK !== '1') return false;
  const L = log || console;
  const d = _withDeps(opts && opts.deps);
  let waited = 0;
  let decWaited = 0;
  const go = async () => {
    try {
      L.info('[data-validation] running (down units: open WOs, AAP + offsite vs cached timeline/autopilot inputs)');
      const r = await run(opts);
      if (r.outPath) L.info('[data-validation] wrote ' + r.outPath);
      else L.warn('[data-validation] write failed: ' + ((r.writeError && r.writeError.message) || 'unknown'));
    } catch (e) { L.warn('[data-validation] failed: ' + ((e && e.message) || e)); }
  };
  const decTick = () => {
    const any = Object.values(DECISIV_HOSTS).some((h) => _safe(() => !!d.decisiv.isWarm(h), false));
    if (!any && decWaited < DECISIV_WAIT_MS) { decWaited += WARM_POLL_MS; setTimeout(decTick, WARM_POLL_MS); return; }
    go();
  };
  const tick = () => {
    const warm = _safe(() => !!d.aap.isWarm(), false);
    if (!warm && waited < WARM_WAIT_MS) { waited += WARM_POLL_MS; setTimeout(tick, WARM_POLL_MS); return; }
    if (warm) decTick(); else go();
  };
  setTimeout(tick, START_DELAY_MS);
  return true;
}

module.exports = {
  run, start, OUT_PATH,
  norm, money, moneyEq, timeEq, statusMatch, escSet, pendingSignal, freshRow, accRow, withTimeout,
  readCached, selectDownUnits, cachedOpenWrs, isOpenEntry, liveIsOpen, livePrimary, liveAap, liveDecisiv, liveDtna,
  buildLiveRowAap, finishLiveRow, freshnessRows, accuracyRows, autopilotInputs, summariseEval, diffEval, auditUnit, _trim, _redact,
};
