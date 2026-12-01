'use strict';
/**
 * dev/dev-ap-livecheck.js — TEMPORARY, DEV-ONLY, READ-ONLY live probe (autopilot deep-dive, run 3).
 * REMOVE after the data is captured (this file + the FLEET_DEV_AP_LIVECHECK hook in src/app.js).
 *
 * Inert unless process.env.FLEET_DEV_AP_LIVECHECK === '1' (src/app.js requires this module only then).
 * start() waits for the app's own AAP page to be warm (aap_api.isWarm()), then run() executes once:
 *
 *   1. Reads the app's already-built fleet dataset (fleet_data.json in userData; read into memory,
 *      never written) and picks the units that are DOWN (lifecycle Unavailable / daysDown > 0) AND
 *      at a dealer / off-site (rtLocation AT_DEALER / everAtDealer, callType OFFSITE, an offsite /
 *      Decisiv ref, reportedLocation OTHER, an OEM-dealer vendor, or an off-yard geofence). Cap 60.
 *   2. For each unit lists every WO (open, completed, cancelled) with the minimal working search
 *      body searchServices({ equipmentIds:[UNIT], statuses:[] }) plus the same body with
 *      category:'PLANNED' (never null: nulls 400 as non-nullable), paginated, merged by id.
 *      Then GETs each WO's aggregate for metadata (createdBy, title, callType ...). No comment
 *      threads are kept.
 *   3. Writes an ordered (createdDateTime) compact timeline per unit plus a summary to OUT_PATH
 *      (override: FLEET_DEV_AP_LIVECHECK_OUT).
 *
 * Reads only: AAP GETs plus the serviceaggregates/search POST (a read the app already uses).
 * Never calls a create/update/post/reply path, never touches Decisiv or Slack, never sends
 * anything. run() never throws; per-unit errors land inline in the JSON.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT_PATH = process.env.FLEET_DEV_AP_LIVECHECK_OUT
  || 'c:\\Users\\zilasant\\Desktop\\Z Santiago\\fleet-version-c\\.agents\\tasks\\autopilot-deepdive\\fleet-wo-history.json';
const START_DELAY_MS = 20000;
const WARM_POLL_MS = 5000;
const WARM_WAIT_MS = 20 * 60 * 1000;
const MAX_STR = 2000;
const MAX_UNITS = 60;
const MAX_PAGES = 5;            // per search pass per unit
const DETAIL_MAX = 40;          // getService calls per unit (newest first); rest are search-only
const DETAIL_CONCURRENCY = 4;
const ANALYSIS_INTENT = 'Probe collects only. Intent: confirm the repair-journey LINKING RULE '
  + '(1P vendor WR, vendorIntegrationType Direct, e.g. COX/Amerit, completes or cancels -> a DEALER WR '
  + 'for the SAME unit, vendorIntegrationType None, title "DEALER EVENT:", created by a dealer-coordinator '
  + 'login, on the same/overlapping level1/level2 fault areas, shortly after) across the current '
  + 'down-at-dealer fleet, and see tow WRs in the same timelines (tow-then-repair / repair-then-tow).';

function _err(e) {
  return { error: String((e && e.message) || e).slice(0, 500), code: (e && e.code) || null, status: (e && e.status) || null };
}
// Deep copy with long strings truncated (cycle-safe).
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
function _iso(t) {
  if (t == null || t === '') return null;
  const n = Number(t);
  const d = Number.isFinite(n) && String(t).trim() !== '' ? new Date(n) : new Date(String(t));
  return isNaN(d) ? String(t) : d.toISOString();
}
const _ms = (iso) => { const n = Date.parse(iso || ''); return Number.isFinite(n) ? n : null; };
const _s = (v) => (v == null ? '' : String(v));
function _aap() { return require('../scrapers/aap_api'); }

// ── 1. down & at-dealer/offsite units from the built fleet dataset ─────────
// Candidate fleet_data.json paths, in order. Each step is guarded; falsy results are skipped.
// (paths.js exports { P, getDataDir }, so the path is P.fleetData, not a top-level fleetData.)
function _fleetCandidates() {
  const c = [];
  const add = (source, fn) => {
    try { const p = fn(); if (typeof p === 'string' && p) c.push({ source, path: p }); }
    catch (e) { c.push({ source, path: null, error: String((e && e.message) || e).slice(0, 200) }); }
  };
  add('env FLEET_DEV_AP_LIVECHECK_FLEET', () => process.env.FLEET_DEV_AP_LIVECHECK_FLEET);
  add('config/paths P.fleetData', () => { const m = require('../config/paths'); return m && m.P && m.P.fleetData; });
  add('electron app.getPath(userData)', () => { const d = require('electron').app.getPath('userData'); return d ? path.join(d, 'fleet_data.json') : null; });
  add('env APPDATA', () => (process.env.APPDATA ? path.join(process.env.APPDATA, 'fleet-ops-app', 'fleet_data.json') : null));
  return c;
}
function _readFleet() {
  const tried = _fleetCandidates();
  const hit = tried.find((t) => { if (!t.path) return false; try { t.exists = fs.existsSync(t.path); } catch (_) { t.exists = false; } return t.exists; });
  if (!hit) {
    const e = new Error('fleet_data.json not found; tried: ' + tried.map((t) => t.source + '=' + (t.path || 'unresolved')).join(' | '));
    e.code = 'FLEET_DATA_NOT_FOUND';
    e.tried = tried;
    throw e;
  }
  const raw = JSON.parse(fs.readFileSync(hit.path, 'utf8'));   // read-only: parsed in-memory copy
  const rows = Array.isArray(raw) ? raw
    : (raw && (Array.isArray(raw.rows) ? raw.rows : Array.isArray(raw.fleet) ? raw.fleet : Array.isArray(raw.units) ? raw.units : [])) || [];
  return { path: hit.path, source: hit.source, tried, rows, scrapedAt: (raw && (raw.syncedAt || raw.scrapedAt)) || null };
}
const _unitId = (r) => r && (r.equipmentId || r.unit || r.assetDisplayName);
const OEM_DEALER_VENDOR_RE = /\((ASIST|PACCAR|DAIMLER|DTNA|NAVISTAR|MACK|CEI)\)|\bryder\b|\bpenske\b/i;
const DEALER_NAME_RE = /truck cent|truck sales|freightliner|kenworth|peterbilt|volvo|mack\b|international|navistar|uptime center/i;
function _daysDown(r) {
  const n = Number(r.daysDown);
  if (r.daysDown != null && Number.isFinite(n)) return { daysDown: n, daysDownBasis: 'row.daysDown' };
  const m = Number(r.downtimeDays);
  if (r.downtimeDays != null && Number.isFinite(m)) return { daysDown: m, daysDownBasis: 'row.downtimeDays' };
  const c = _ms(r.created);
  if (c == null) return { daysDown: null, daysDownBasis: null };
  return { daysDown: Math.round(((Date.now() - c) / 86400000) * 10) / 10, daysDownBasis: 'since current WO created' };
}
function _isDown(r) {
  return /unavail/i.test(_s(r.lifecycleState)) || Number(r.daysDown) > 0 || Number(r.downtimeDays) > 0;
}
function _atDealerBasis(r) {
  const b = [];
  const rt = r.rtLocation && typeof r.rtLocation === 'object' ? r.rtLocation : null;
  if (rt && rt.cls === 'AT_DEALER') b.push('rtLocation.cls AT_DEALER');
  if (rt && rt.everAtDealer) b.push('rtLocation.everAtDealer');
  const ct = [r.callType, r.calltype].concat((Array.isArray(r._secondaryWRs) ? r._secondaryWRs : []).map((w) => w && (w.callType || w.calltype)));
  if (ct.some((x) => /^offsite$/i.test(_s(x)))) b.push('callType OFFSITE');
  if (r.offsiteShopEventUrl || r.savedOffsiteUrl) b.push('offsiteShopEventUrl');
  if (r.asistSrUrl) b.push('asistSrUrl');
  if (r.decisivCaseId) b.push('decisivCaseId');
  if (r.offsiteStage) b.push('offsiteStage ' + r.offsiteStage);
  if (/^other$/i.test(_s(r.reportedLocationType))) b.push('reportedLocationType OTHER');
  if (OEM_DEALER_VENDOR_RE.test(_s(r.vendor)) || DEALER_NAME_RE.test(_s(r.dealerName))) b.push('dealer vendor');
  const g = _s(r.geofence).trim();
  if (g && /\s|[a-z]/.test(g) && g.toUpperCase() !== _s(r.domicileSite || r.domicile).toUpperCase()) b.push('off-yard geofence');
  return b;
}
function _selectUnits(rows) {
  const picked = [];
  let downCount = 0;
  for (const r of rows) {
    if (!r || !_unitId(r) || !_isDown(r)) continue;
    downCount++;
    const basis = _atDealerBasis(r);
    if (!basis.length) continue;
    picked.push(Object.assign({
      unit: String(_unitId(r)),
      aaid: r.assetId || r.aaid || null,
      atDealerBasis: basis,
      dealerName: r.dealerName || null,
      currentVendor: r.vendor || null,
      currentWorkRequestId: r.workRequestId || null,
      lifecycleState: r.lifecycleState || null,
      geofence: r.geofence || null,
      rtLocation: r.rtLocation || null,
      offsiteStage: r.offsiteStage || null,
    }, _daysDown(r)));
  }
  // Most at-dealer evidence first, then longest down, so the cap keeps the clearest cases.
  picked.sort((a, b) => (b.atDealerBasis.length - a.atDealerBasis.length) || ((b.daysDown || 0) - (a.daysDown || 0)));
  return { downCount, matched: picked.length, units: picked.slice(0, MAX_UNITS) };
}

// ── 2. every WO for a unit ─────────────────────────────────────────────────
function _woStatus(w) {
  const s = (w && w.status) || {};
  const d = s.description || s;
  return _s(d.value || d.displayText || (typeof s === 'string' ? s : ''));
}
// Minimal working body (statuses cleared => closed/cancelled included). Planned pass sets a
// non-null category; nothing is ever sent as null.
const PASSES = [
  { name: 'unplanned', extra: {} },
  { name: 'planned', extra: { category: 'PLANNED' } },
];
async function _listWOs(unit) {
  const aap = _aap();
  const byId = new Map();
  const passes = {};
  for (const p of PASSES) {
    const t = { count: 0, newIds: 0, pages: 0 };
    try {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const r = await aap.searchServices(Object.assign({ equipmentIds: [unit], statuses: [] }, p.extra, { page }));
        const l = (r && r.serviceAggregates) || [];
        t.pages = page;
        let fresh = 0;
        for (const w of l) {
          const id = w && (w.id || w.workRequestId);
          if (!id) continue;
          t.count++;
          if (!byId.has(id)) { byId.set(id, w); fresh++; t.newIds++; }
        }
        if (!l.length || !fresh) break;
      }
    } catch (e) { Object.assign(t, _err(e)); }
    passes[p.name] = t;
  }
  return { passes, raw: [...byId.values()] };
}
async function _pool(items, n, fn) {
  let i = 0;
  const run = async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, run));
}
function _items(s, wr) {
  const a = Array.isArray(wr && wr.suggestedItem) ? wr.suggestedItem : (Array.isArray(s && s.suggestedItems) ? s.suggestedItems : []);
  return a.filter((x) => x && typeof x === 'object');
}
const _uniq = (a) => [...new Set(a.filter(Boolean).map(String))];
// Compact WO record from the search item s and (when fetched) the getService detail d.
function _woRecord(s, d, detailError) {
  const wr = (d && d.workRequest) || {};
  const items = _items(s, wr);
  const rl = wr.reportedLocation || s.reportedLocation || null;
  const dmg = _s(wr.damageDescription || s.damageDescription);
  return {
    workRequestId: s.workRequestId || s.id || wr.id || null,
    vendor: wr.vendor || s.vendor || s.vendorName || null,
    vendorIntegrationType: s.vendorIntegrationType || null,
    workRequestVendorIntegrationType: wr.vendorIntegrationType || null,
    status: _woStatus(s) || null,
    state: wr.state || null,
    category: wr.category || s.category || null,
    callType: wr.callType || wr.calltype || s.callType || null,
    source: wr.source || s.workRequestSource || null,
    createdBy: wr.createdBy || s.createdBy || null,
    createdDateTime: _iso(wr.createdDateTime || s.createdDateTime),
    scheduledDateTime: _iso(s.scheduledDateTime),
    completedDateTime: _iso(wr.completedDateTime || s.completedDateTime),
    modifiedTimestamp: _iso(s.modifiedTimestamp || wr.modifiedDateTime),
    level1: _uniq(items.map((x) => x.level1)),
    level2: _uniq(items.map((x) => x.level2)),
    title: wr.title || s.title || null,
    damageDescriptionFirst200: dmg ? dmg.slice(0, 200) : null,
    destination: wr.destination !== undefined ? wr.destination : (s.destinationLocation || null),
    reportedLocation: rl ? { code: rl.code || null, type: rl.type || null, geofenceName: rl.geofenceName || null } : null,
    isRepairComplete: wr.isRepairComplete == null ? (s.isRepairComplete == null ? null : s.isRepairComplete) : wr.isRepairComplete,
    // Extra link candidates seen on the aggregate (metadata only).
    copiedFromWorkRequestId: wr.copiedFromWorkRequestId || null,
    cancellationReason: wr.cancellationReason || null,
    caseNumber: wr.caseNumber || null,
    detailFetched: !!d,
    detailError: detailError || undefined,
  };
}
// ── tags used by the summary ───────────────────────────────────────────────
const ONE_P_VENDOR_RE = /\bcox\b|amerit/i;
const DEALER_EVENT_RE = /^\s*dealer\s+event\s*:/i;
const _intType = (w) => _s(w.vendorIntegrationType || w.workRequestVendorIntegrationType).toLowerCase();
function _isTow(w) {
  return w.level1.some((x) => /^tow/i.test(x))
    || /\btow(ed|ing)?\b/i.test(_s(w.title))
    || /fleet\s*net/i.test(_s(w.vendor));
}
function _isDealerEventTitle(w) { return DEALER_EVENT_RE.test(_s(w.title)); }
function _isOneP(w) { return _intType(w) === 'direct' || (ONE_P_VENDOR_RE.test(_s(w.vendor)) && _intType(w) !== 'none'); }
function _isDealerWr(w) {
  if (_isDealerEventTitle(w)) return true;
  return _intType(w) === 'none' && !_isTow(w) && !ONE_P_VENDOR_RE.test(_s(w.vendor));
}
function _kind(w) {
  if (_isDealerEventTitle(w)) return 'dealer';
  if (_isTow(w)) return 'tow';
  if (_isDealerWr(w)) return 'dealer';
  if (_isOneP(w)) return '1P';
  return 'other';
}
const _faultAreas = (w) => w.level1.filter((x) => !/^tow/i.test(x));
const _inter = (a, b) => { const B = new Set(b.map((x) => x.toLowerCase())); return _uniq(a.filter((x) => B.has(String(x).toLowerCase()))); };

async function _unitHistory(u) {
  const out = Object.assign({}, u, { woCount: 0, timeline: [] });
  try {
    const list = await _listWOs(u.unit);
    out.searchPasses = list.passes;
    const ts = (w) => Number(w.modifiedTimestamp || w.scheduledDateTime || 0);
    const raw = list.raw.slice().sort((a, b) => ts(b) - ts(a));
    const details = new Map();
    const errs = new Map();
    await _pool(raw.slice(0, DETAIL_MAX), DETAIL_CONCURRENCY, async (w) => {
      const id = w.id || w.workRequestId;
      try { details.set(id, (await _aap().getService(id)) || {}); }
      catch (e) { errs.set(id, _err(e)); }
    });
    if (raw.length > DETAIL_MAX) out.detailCapped = 'getService for newest ' + DETAIL_MAX + ' of ' + raw.length;
    const recs = raw.map((w) => { const id = w.id || w.workRequestId; return _woRecord(w, details.get(id) || null, errs.get(id)); });
    const t = (r) => _ms(r.createdDateTime) || _ms(r.scheduledDateTime) || 0;
    recs.sort((a, b) => t(a) - t(b));
    recs.forEach((r) => { r.kind = _kind(r); r.dealerEventTitle = _isDealerEventTitle(r); });
    out.woCount = recs.length;
    out.timeline = recs;
  } catch (e) { out.error = _err(e); }
  return out;
}

// ── 3. summary scanned from the timelines ──────────────────────────────────
function _summarize(units, selfLogin) {
  const s = {
    selfLogin,
    unitsScanned: units.length,
    unitsWithDealerEventTitle: 0,
    dealerEventTitleWrCount: 0,
    dealerWrCount: 0,
    dealerWrIntegrationTypes: {},
    dealerWrCreatedByLogins: {},
    dealerWrCreatedBySelf: 0,
    dealerWrCreatedByOther: 0,
    dealerEventTitleNotIntegrationNone: [],
    unitsWith1pThenDealerSequence: 0,
    unitsWithDealerWrButNo1pBefore: 0,
    unitsWithTowWr: 0,
    towBeforeDealer: 0,
    towAfterDealer: 0,
    copiedFromLinks: [],
    sequences: [],
    notes: [],
  };
  const inc = (o, k) => { o[k] = (o[k] || 0) + 1; };
  for (const u of units) {
    const tl = Array.isArray(u.timeline) ? u.timeline : [];
    const ids = new Set(tl.map((w) => w.workRequestId));
    const dealer = tl.filter((w) => w.kind === 'dealer');
    const oneP = tl.filter((w) => w.kind === '1P');
    const tows = tl.filter((w) => w.kind === 'tow');
    if (tl.some((w) => w.dealerEventTitle)) s.unitsWithDealerEventTitle++;
    for (const w of tl) {
      if (w.copiedFromWorkRequestId) s.copiedFromLinks.push({ unit: u.unit, workRequestId: w.workRequestId, copiedFromWorkRequestId: w.copiedFromWorkRequestId, sameUnit: ids.has(w.copiedFromWorkRequestId), kind: w.kind });
    }
    for (const d of dealer) {
      s.dealerWrCount++;
      if (d.dealerEventTitle) {
        s.dealerEventTitleWrCount++;
        if (_intType(d) !== 'none') s.dealerEventTitleNotIntegrationNone.push({ unit: u.unit, workRequestId: d.workRequestId, vendorIntegrationType: d.vendorIntegrationType || d.workRequestVendorIntegrationType });
      }
      inc(s.dealerWrIntegrationTypes, _s(d.vendorIntegrationType || d.workRequestVendorIntegrationType) || 'unknown');
      const by = _s(d.createdBy).toLowerCase() || 'unknown';
      inc(s.dealerWrCreatedByLogins, by);
      if (by === selfLogin) s.dealerWrCreatedBySelf++; else s.dealerWrCreatedByOther++;
    }
    if (tows.length) s.unitsWithTowWr++;
    let seq = false;
    for (const d of dealer) {
      const dt = _ms(d.createdDateTime);
      const before = oneP.filter((p) => dt != null && _ms(p.createdDateTime) != null && _ms(p.createdDateTime) <= dt);
      for (const p of before) {
        const l1 = _inter(_faultAreas(p), _faultAreas(d));
        const l2 = _inter(p.level2, d.level2);
        if (!l1.length && !l2.length) continue;
        seq = true;
        const pEnd = _ms(p.completedDateTime) || _ms(p.createdDateTime);
        s.sequences.push({
          unit: u.unit,
          oneP: { workRequestId: p.workRequestId, vendor: p.vendor, vendorIntegrationType: p.vendorIntegrationType, status: p.status, createdBy: p.createdBy, createdDateTime: p.createdDateTime, completedDateTime: p.completedDateTime },
          dealer: { workRequestId: d.workRequestId, vendor: d.vendor, vendorIntegrationType: d.vendorIntegrationType, status: d.status, createdBy: d.createdBy, createdDateTime: d.createdDateTime, title: d.title, dealerEventTitle: d.dealerEventTitle },
          gapHoursFrom1pEnd: pEnd != null ? Math.round(((dt - pEnd) / 3600000) * 10) / 10 : null,
          overlapLevel1: l1,
          overlapLevel2: l2,
          dealerCopiedFrom1p: d.copiedFromWorkRequestId === p.workRequestId,
        });
      }
      for (const w of tows) {
        const tt = _ms(w.createdDateTime);
        if (tt == null || dt == null) continue;
        if (tt <= dt) s.towBeforeDealer++; else s.towAfterDealer++;
      }
    }
    if (seq) s.unitsWith1pThenDealerSequence++;
    else if (dealer.length) s.unitsWithDealerWrButNo1pBefore++;
  }
  s.notes.push('dealer WR = title "DEALER EVENT:" OR (vendorIntegrationType None, not tow, vendor not COX/Amerit).');
  s.notes.push('1P WR = vendorIntegrationType Direct, or vendor COX/Amerit with integration not None. tow WR = level1 Tow*, "tow" in title, or vendor FleetNet.');
  s.notes.push('1P->dealer sequence = a 1P WR created at/before a dealer WR on the same unit with overlapping level1 (Tow excluded) or level2.');
  s.notes.push('towBeforeDealer/towAfterDealer count (tow WR, dealer WR) pairs per unit by createdDateTime.');
  s.notes.push('selfLogin is the OS user name; dealerWrCreatedBySelf/Other compare createdBy against it.');
  return s;
}

async function run() {
  const res = {
    generatedAt: new Date().toISOString(),
    analysisIntent: ANALYSIS_INTENT,
    warm: { aap: false },
    criteria: 'down & at-dealer/offsite',
    unitCount: 0,
    units: [],
  };
  const selfLogin = _s((() => { try { return os.userInfo().username; } catch (_) { return ''; } })()).toLowerCase();
  try { res.warm.aap = _aap().isWarm(); } catch (_) {}
  try {
    const fleet = _readFleet();
    const sel = _selectUnits(fleet.rows);
    res.fleetSource = { path: fleet.path, resolvedVia: fleet.source, tried: fleet.tried, syncedAt: fleet.scrapedAt, rows: fleet.rows.length, downCount: sel.downCount, matched: sel.matched, capped: sel.matched > MAX_UNITS ? MAX_UNITS : null };
    res.unitCount = sel.units.length;
    if (!res.warm.aap) {
      res.skipped = 'AAP_NOT_WARM (no AAP calls made; the probe never opens an AAP window)';
      res.units = sel.units.map((u) => Object.assign({}, u, { woCount: 0, timeline: [] }));
    } else {
      for (const u of sel.units) res.units.push(await _unitHistory(u));
    }
  } catch (e) { res.error = Object.assign(_err(e), e && e.tried ? { tried: e.tried } : {}); }
  try { res.summary = _summarize(res.units, selfLogin); } catch (e) { res.summary = _err(e); }
  res.finishedAt = new Date().toISOString();
  try {
    fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
    fs.writeFileSync(OUT_PATH, JSON.stringify(_trim(res), null, 2), 'utf8');
    res.outPath = OUT_PATH;
  } catch (e) { res.writeError = _err(e); }
  return res;
}

// Waits (non-blocking) for the app's own AAP page to be warm, then runs once.
function start({ log } = {}) {
  const L = log || console;
  let waited = 0;
  const tick = async () => {
    let warm = false;
    try { warm = _aap().isWarm(); } catch (_) {}
    if (!warm && waited < WARM_WAIT_MS) { waited += WARM_POLL_MS; setTimeout(tick, WARM_POLL_MS); return; }
    try {
      L.info('[ap-livecheck] running (down-at-dealer WO history)');
      const r = await run();
      if (r.outPath) L.info('[ap-livecheck] wrote ' + r.outPath);
      else L.warn('[ap-livecheck] write failed: ' + ((r.writeError && r.writeError.error) || 'unknown'));
    } catch (e) { L.warn('[ap-livecheck] failed: ' + ((e && e.message) || e)); }
  };
  setTimeout(tick, START_DELAY_MS);
}

module.exports = { run, start, _readFleet, _selectUnits, _summarize };
