'use strict';
/**
 * dev/dev-ap-livecheck.js — TEMPORARY, DEV-ONLY, READ-ONLY live probe for the autopilot deep-dive.
 * REMOVE after the data is captured (this file + the FLEET_DEV_AP_LIVECHECK hook in src/app.js).
 *
 * Inert unless process.env.FLEET_DEV_AP_LIVECHECK === '1' (src/app.js requires this module only then).
 * start() waits for the app's own AAP page to be warm (aap_api.isWarm()), then run() executes the 5
 * checks once and writes pretty JSON to OUT_PATH (override: FLEET_DEV_AP_LIVECHECK_OUT).
 *
 * Reads only: AAP GETs plus the serviceaggregates/search POST (a read the app already uses).
 * Decisiv: GETs only (activity_logs feed + roster). Never calls a create/update/post/reply path,
 * never touches Slack, never sends anything. run() never throws; every error lands in the JSON.
 *
 * Decisiv warm-up (check 3b): before the roster reads the probe triggers the app's normal read
 * path for Volvo estimate 21404878 (decisiv_api.getCaseStatusSummary, a GET of
 * case_repair_status_changes.json). That path opens the app's own hidden, painted Decisiv window
 * and auto-signs-in. The probe then polls isWarm() up to DECISIV_WARM_WAIT_MS (180 s).
 * FLEET_DEV_AP_LIVECHECK_DECISIV_OPEN=0 disables the trigger (only an already-warm window is used).
 */

const fs = require('fs');
const path = require('path');

const OUT_PATH = process.env.FLEET_DEV_AP_LIVECHECK_OUT
  || 'c:\\Users\\zilasant\\Desktop\\Z Santiago\\fleet-version-c\\.agents\\tasks\\autopilot-deepdive\\livecheck.json';
const START_DELAY_MS = 20000;
const WARM_POLL_MS = 5000;
const WARM_WAIT_MS = 20 * 60 * 1000;
const MAX_STR = 6000;
const DECISIV_OPEN = process.env.FLEET_DEV_AP_LIVECHECK_DECISIV_OPEN !== '0';
const DECISIV_WARM_WAIT_MS = 180000;
const VOLVO_HOST = 'https://volvopg.asist.decisiv.net';
const PARENT_ESTIMATE = '21404878';
const ROSTER_ESTIMATES = ['21404878', '21409444'];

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

// Every path in obj whose key matches re: [{ path, value }].
function _findKeys(obj, re, prefix, out, depth) {
  out = out || []; prefix = prefix || ''; depth = depth || 0;
  if (!obj || typeof obj !== 'object' || depth > 8) return out;
  for (const k of Object.keys(obj)) {
    const p = prefix ? prefix + '.' + k : k;
    if (re.test(k)) out.push({ path: p, value: obj[k] });
    if (obj[k] && typeof obj[k] === 'object') _findKeys(obj[k], re, p, out, depth + 1);
  }
  return out;
}

function _iso(t) {
  if (t == null || t === '') return null;
  const n = Number(t);
  const d = Number.isFinite(n) && String(t).trim() !== '' ? new Date(n) : new Date(String(t));
  return isNaN(d) ? String(t) : d.toISOString();
}

function _aap() { return require('../scrapers/aap_api'); }

function _woStatus(w) {
  const s = (w && w.status) || {};
  const d = s.description || s;
  return String(d.value || d.displayText || '');
}
function _isOpen(w) {
  const done = w && (w.completedDateTime || w.completedDate);
  return !done && !/complet|closed|cancel/i.test(_woStatus(w));
}
function _woSummary(w) {
  return {
    id: w.id || null,
    workRequestId: w.workRequestId || null,
    status: _woStatus(w),
    subStatus: (w.subStatus && (w.subStatus.value || w.subStatus.displayText || w.subStatus)) || null,
    category: w.category || null,
    isOpen: _isOpen(w),
    vendor: w.vendorName || w.vendorId || w.vendor || null,
    scheduledDateTime: _iso(w.scheduledDateTime),
    actualStartDateTime: _iso(w.actualStartDateTime),
    completedDateTime: _iso(w.completedDateTime || w.completedDate),
    modifiedTimestamp: _iso(w.modifiedTimestamp),
    integrationFields: _findKeys(w, /integration/i),
  };
}

// Search tiers, all with statuses cleared (closed/cancelled WOs included). Tier 1 is the exact
// body findOpenWO attempt 1 sends (worked live, returns closed WOs). The widened tiers null
// category/lifecycleStates/assetPrograms but NEVER send fleetIds:null (AAP 400s: fleetIds is a
// non-nullable Kotlin field). Tier 2 keeps the default fleetIds, tier 3 omits the key, tier 4
// sends []. Every tier is tried; results merge by id and each tier's outcome is recorded.
const WIDEN = { category: null, lifecycleStates: null, assetPrograms: null };
const LIST_TIERS = [
  { name: 'tier1_default_statusesCleared', patch: {} },
  { name: 'tier2_widened_defaultFleetIds', patch: WIDEN },
  { name: 'tier3_widened_fleetIdsOmitted', patch: WIDEN, omit: ['fleetIds'] },
  { name: 'tier4_widened_fleetIdsEmpty', patch: Object.assign({}, WIDEN, { fleetIds: [] }) },
];
const LIST_MAX_PAGES = 3;

function _defaultSearchBody() {
  try { return Object.assign({}, require('../scrapers/aap_longdwell').DEFAULT_SEARCH_REQUEST); } catch (_) { return {}; }
}

async function _searchTier(u, tier, page) {
  const aap = _aap();
  if (!tier.omit && tier.name.startsWith('tier1')) {
    return aap.searchServices({ equipmentIds: [u], statuses: [], page });
  }
  const body = Object.assign(_defaultSearchBody(), { equipmentIds: [u], statuses: [], page }, tier.patch);
  for (const k of tier.omit || []) delete body[k];
  return aap.apiPost('/api/v1/serviceaggregates/search', body);
}

// All the unit's WOs (open + closed + cancelled) across LIST_TIERS, merged by id.
async function _listWOs(unit) {
  const u = String(unit).toUpperCase();
  const out = { unit: u, tiers: {}, merged: [] };
  const byId = new Map();
  for (const tier of LIST_TIERS) {
    const t = { count: 0, newIds: 0, pages: 0 };
    try {
      for (let page = 1; page <= LIST_MAX_PAGES; page++) {
        const r = await _searchTier(u, tier, page);
        const l = (r && r.serviceAggregates) || [];
        t.pages = page;
        if (page === 1) t.totalField = r && (r.total != null ? r.total : (r.totalCount != null ? r.totalCount : null));
        let fresh = 0;
        for (const w of l) {
          const id = w.id || w.workRequestId;
          t.count++;
          if (!byId.has(id)) { byId.set(id, w); fresh++; t.newIds++; }
        }
        if (!l.length || !fresh) break;
      }
    } catch (e) { Object.assign(t, _err(e)); }
    out.tiers[tier.name] = t;
  }
  const ts = (w) => Number(w.modifiedTimestamp || w.actualStartDateTime || w.scheduledDateTime || 0);
  out._raw = [...byId.values()].sort((a, b) => ts(b) - ts(a));
  out.merged = out._raw.map(_woSummary);
  out.openCount = out.merged.filter((w) => w.isOpen).length;
  return out;
}

// The primary WR the app picks: refreshUnit (the 'aap-api:refresh-unit' IPC path) + findOpenWO.
async function _primary(unit) {
  const aap = _aap();
  const r = { unit: String(unit) };
  try {
    const row = await aap.refreshUnit(unit);
    r.refreshUnit = {
      ids: _findKeys(row || {}, /^(serviceId|serviceAggregateId|workRequestId|id|serviceUrl|workRequestUrl)$/i).slice(0, 10),
      dealerRefs: _findKeys(row || {}, /offsite|decisiv|asist|estimate|srUrl/i)
        .filter((x) => typeof x.value === 'string' || typeof x.value === 'number').slice(0, 20),
      secondaryCount: Array.isArray(row && row._secondaryWRs) ? row._secondaryWRs.length : 0,
      plannedPassOk: row ? row._plannedPassOk : null,
    };
  } catch (e) { r.refreshUnit = _err(e); }
  try {
    const wo = await aap.findOpenWO(unit);
    r.findOpenWO = wo ? _woSummary(wo) : null;
  } catch (e) { r.findOpenWO = _err(e); }
  return r;
}

function _pickId(list, primary) {
  const fo = primary && primary.findOpenWO;
  if (fo && (fo.id || fo.workRequestId)) return fo.id || fo.workRequestId;
  const w = (list && list._raw && list._raw[0]) || null;
  return w ? (w.id || w.workRequestId) : null;
}

async function _getService(id) {
  try { return { ok: true, detail: await _aap().getService(id) }; }
  catch (e) { return Object.assign({ ok: false }, _err(e)); }
}

const VENDOR_RE = /amerit|fleetnet|fleet\s*net|\bcox\b/i;
function _vendorMatches(v) {
  return VENDOR_RE.test(String((v && (v.vendorId || '')) + ' ' + ((v && v.vendorName) || '')));
}

// ── check 1: vendor integration shape ──────────────────────────────────────
async function check1() {
  const aap = _aap();
  const out = {};
  try {
    const list = await aap.getVendorConfigs({ force: true });
    out.mapped = {
      total: Array.isArray(list) ? list.length : null,
      sampleKeys: list && list[0] ? Object.keys(list[0]) : [],
      matches: (list || []).filter(_vendorMatches),
    };
  } catch (e) { out.mapped = _err(e); }
  try {
    const raw = await aap.apiGet('/api/v1/vendorConfigsByFilter?tenant=middleMile');
    const arr = Array.isArray(raw) ? raw : (raw && raw.vendorConfigs) || [];
    const m = arr.filter(_vendorMatches);
    out.raw = {
      responseShape: Array.isArray(raw) ? 'array' : (raw && typeof raw === 'object' ? 'object:' + Object.keys(raw).join(',') : typeof raw),
      total: arr.length,
      sampleKeys: arr[0] ? Object.keys(arr[0]) : [],
      integrationSummary: m.map((v) => ({
        vendorId: v.vendorId, vendorName: v.vendorName,
        currentUnplannedIntegration: v.currentUnplannedIntegration,
        currentPlannedIntegration: v.currentPlannedIntegration,
        proxyVendorKey: v.proxyVendorKey,
        integrationFields: _findKeys(v, /integration|proxy/i),
      })),
      matches: m,
      allIntegrationValues: [...new Set(arr.map((v) => String(v && v.currentUnplannedIntegration)))],
    };
  } catch (e) { out.raw = _err(e); }
  return out;
}

// ── check 2: does the WO search item / aggregate carry an integration type ──
async function check2() {
  const out = {};
  for (const unit of ['521008', '321838']) {
    const u = {};
    try {
      const list = await _listWOs(unit);
      u.primary = await _primary(unit);
      const id = _pickId(list, u.primary);
      u.serviceIdUsed = id;
      const item = list._raw.find((w) => (w.id || w.workRequestId) === id) || null;
      u.searchItemKeys = item ? Object.keys(item) : [];
      u.searchItemIntegrationFields = item ? _findKeys(item, /integration/i) : [];
      u.wos = list.merged;
      if (id) {
        const s = await _getService(id);
        if (s.ok) {
          const d = s.detail || {};
          u.aggregateTopKeys = Object.keys(d);
          u.workRequestKeys = d.workRequest ? Object.keys(d.workRequest) : [];
          u.aggregateIntegrationFields = _findKeys(d, /integration/i);
          u.vendorFields = _findKeys(d, /^vendor(Id|Name|Key)?$|proxyVendor/i).slice(0, 20);
        } else u.getService = s;
      }
    } catch (e) { u.error = _err(e); }
    out[unit] = u;
  }
  return out;
}

// ── check 3: Decisiv roster ids ─────────────────────────────────────────────
function _noteSummary(n) {
  const o = { id: n.id, estimate_id: n.estimate_id, created_at: n.created_at, draft: n.draft, public: n.public };
  for (const x of _findKeys(n, /author|user|sender|from|creator|name|location|side|dealer|group|role|subject|type/i)) {
    if (x.value == null || typeof x.value === 'object') continue;
    if (/email|phone/i.test(x.path)) continue;
    o[x.path] = x.value;
  }
  return o;
}

const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Warm the Decisiv origin for srUrl: trigger the app's normal read path once (a GET that makes
// decisiv_api open its own hidden painted window + auto-login), then poll isWarm() until warm
// or DECISIV_WARM_WAIT_MS. A trigger that ends (ok or not) before the deadline is retried once.
async function _warmDecisiv(srUrl) {
  const dapi = require('../scrapers/decisiv_api');
  const out = { srUrl, origin: dapi.originFor(srUrl), warmAtStart: false, triggerAllowed: DECISIV_OPEN, triggers: [], waitedMs: 0, warm: false };
  try { out.warmAtStart = dapi.isWarm(srUrl); } catch (_) {}
  if (out.warmAtStart) { out.warm = true; return out; }
  const t0 = Date.now();
  let pending = null;
  const fire = () => {
    const rec = { at: new Date().toISOString(), path: 'getCaseStatusSummary(' + PARENT_ESTIMATE + ')' };
    out.triggers.push(rec);
    pending = Promise.resolve()
      .then(() => dapi.getCaseStatusSummary(PARENT_ESTIMATE, { srUrl }))
      .then((r) => { rec.result = { ok: !!(r && r.ok), stage: r && r.stage, status: r && r.status, code: (r && r.code) || null, error: (r && r.error) || null }; })
      .catch((e) => { rec.result = _err(e); })
      .then(() => { rec.endedMs = Date.now() - t0; pending = null; });
  };
  if (DECISIV_OPEN) fire();
  while (Date.now() - t0 < DECISIV_WARM_WAIT_MS) {
    let w = false;
    try { w = dapi.isWarm(srUrl); } catch (_) {}
    if (w) { out.warm = true; break; }
    if (DECISIV_OPEN && !pending && out.triggers.length < 2) fire();
    await _sleep(WARM_POLL_MS);
  }
  out.waitedMs = Date.now() - t0;
  return out;
}

// ── check 3b: Decisiv roster ids, after waiting for / triggering a warm Volvo window ──
async function check3b() {
  const dr = require('../writes/decisiv-reply');
  const dapi = require('../scrapers/decisiv_api');
  const srUrl = VOLVO_HOST + '/fleet/estimates/' + PARENT_ESTIMATE;
  const out = { rosterFilters: dr.ROSTER_FILTERS, directorySize: dr.DIRECTORY_SIZE };
  out.warmup = await _warmDecisiv(srUrl);
  if (!out.warmup.warm) { out.skipped = 'DECISIV_NOT_WARM after ' + Math.round(out.warmup.waitedMs / 1000) + 's'; return out; }
  out.byEstimate = {};
  for (const est of ROSTER_ESTIMATES) {
    const url = VOLVO_HOST + '/fleet/estimates/' + est;
    const r = { srUrl: url };
    try {
      const ln = await dr.latestNoteId({ estimateId: est, srUrl: url });
      r.latestNoteId = ln ? { ok: !!ln.ok, noteId: ln.noteId || null, noteEstimateId: ln.noteEstimateId || null,
        caseId: ln.caseId || null, caseIdFrom: ln.caseIdFrom || null, by: ln.by || null, code: ln.code || null } : null;
    } catch (e) { r.latestNoteId = _err(e); }
    try {
      const lr = await dr.loadCaseRoster({ estimateId: est, srUrl: url });
      r.loadCaseRoster = { ok: !!(lr && lr.ok), caseId: (lr && lr.caseId) || null, filter: (lr && lr.filter) || null,
        total: lr && Array.isArray(lr.contacts) ? lr.contacts.length : null, code: (lr && lr.code) || null };
    } catch (e) { r.loadCaseRoster = _err(e); }
    // Roster size with THIS id passed straight as estimate_id (no note -> case hop), per filter.
    r.direct = {};
    for (const f of dr.ROSTER_FILTERS) {
      try {
        const raw = await dapi.apiGetForCase(url, dr.rosterPath(est, f));
        const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.contacts) ? raw.contacts : []);
        r.direct[f] = { ok: true, total: list.length, looksLikeDirectory: list.length > dr.DIRECTORY_SIZE };
      } catch (e) { r.direct[f] = { ok: false, code: (e && e.code) || null, error: String((e && e.message) || e).slice(0, 300) }; }
    }
    // When latestNoteId hopped to a different case id, size that id's roster directly too.
    const cid = r.latestNoteId && r.latestNoteId.caseId;
    if (cid && String(cid) !== est) {
      r.directViaCaseId = { caseId: String(cid) };
      for (const f of dr.ROSTER_FILTERS) {
        try {
          const raw = await dapi.apiGetForCase(url, dr.rosterPath(String(cid), f));
          const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.contacts) ? raw.contacts : []);
          r.directViaCaseId[f] = { ok: true, total: list.length, looksLikeDirectory: list.length > dr.DIRECTORY_SIZE };
        } catch (e) { r.directViaCaseId[f] = { ok: false, code: (e && e.code) || null }; }
      }
    }
    try {
      const feed = await dapi.getActivityLogsIfWarm(est, { srUrl: url });
      const notes = feed && Array.isArray(feed.notes) ? feed.notes : (Array.isArray(feed) ? feed : []);
      r.feed = {
        total_count: feed && feed.total_count,
        noteCount: notes.length,
        distinctEstimateIds: [...new Set(notes.map((n) => n && n.estimate_id).filter((x) => x != null).map(String))],
        notes: notes.slice(0, 15).map(_noteSummary),
      };
    } catch (e) { r.feed = _err(e); }
    out.byEstimate[est] = r;
  }
  return out;
}

// ── checks 4b / 5b: specific WRs by id (closed WOs included) ───────────────
const DETAIL_MAX = 15;   // getService calls per unit (newest first)

function _wrComments(detail) {
  const out = [];
  const add = (list, source) => {
    for (const c of Array.isArray(list) ? list : []) {
      if (!c) continue;
      const ext = Array.isArray(c.externalConsumers) ? c.externalConsumers : [];
      out.push({
        source,
        author: c.createdBy || null,
        onBehalfOf: c.onBehalfOf || null,
        internalOnly: c.internalOnly == null ? null : !!c.internalOnly,
        externalConsumers: ext,
        side: c.internalOnly ? 'Internal Only' : (ext.length ? 'Shared with ' + ext.join('/') : 'not internal, no consumers'),
        createdDateTime: _iso(c.timestamp || c.createdDateTime || c.createdTimestamp),
        type: c.commentType || c.type || c.tag || c.category || null,
        text: c.text == null ? null : String(c.text),
        keys: Object.keys(c),
      });
    }
  };
  const d = detail || {};
  add(d.workRequest && d.workRequest.comments, 'workRequest');
  (Array.isArray(d.workRequests) ? d.workRequests : []).forEach((w, i) => add(w && w.comments, 'workRequests[' + i + ']'));
  (Array.isArray(d.workOrders) ? d.workOrders : []).forEach((w, i) => add(w && w.comments, 'workOrders[' + i + ']'));
  out.sort((a, b) => String(a.createdDateTime || '').localeCompare(String(b.createdDateTime || '')));
  return out;
}

function _items(s, wr) {
  const a = Array.isArray(wr && wr.suggestedItem) ? wr.suggestedItem : (Array.isArray(s && s.suggestedItems) ? s.suggestedItems : []);
  return a.map((x) => (x && typeof x === 'object')
    ? { level1: x.level1 || null, level2: x.level2 || null, level3: x.level3 || null, tirePosition: x.tirePosition || null }
    : { raw: x });
}

// One WO row from the search item s and (when fetched) the getService detail d.
function _woRecord(s, d) {
  const wr = (d && d.workRequest) || {};
  const items = _items(s, wr);
  return {
    id: s.id || wr.id || null,
    workRequestId: s.workRequestId || wr.id || null,
    vendor: wr.vendor || s.vendor || null,
    status: _woStatus(s) || null,
    state: wr.state || null,
    stateDisplay: wr.stateDisplay || null,
    category: wr.category || s.category || null,
    source: wr.source || s.workRequestSource || null,
    createdBy: wr.createdBy || null,
    createdDateTime: _iso(wr.createdDateTime),
    scheduledDateTime: _iso(s.scheduledDateTime),
    completedDateTime: _iso(wr.completedDateTime || s.completedDateTime),
    modifiedTimestamp: _iso(s.modifiedTimestamp || wr.modifiedDateTime),
    level1: items.map((x) => x.level1).filter(Boolean),
    level2: items.map((x) => x.level2).filter(Boolean),
    suggestedItems: items,
    title: wr.title || null,
    damageDescription: wr.damageDescription || s.damageDescription || null,
    destination: wr.destination !== undefined ? wr.destination : (s.destinationLocation || null),
    isTransloadingRequired: wr.isTransloadingRequired == null ? null : wr.isTransloadingRequired,
    reportedLocation: wr.reportedLocation || s.reportedLocation || null,
    callType: wr.callType || null,
    vendorIntegrationType: s.vendorIntegrationType || null,
    workRequestVendorIntegrationType: wr.vendorIntegrationType || null,
    isRepairComplete: wr.isRepairComplete == null ? (s.isRepairComplete == null ? null : s.isRepairComplete) : wr.isRepairComplete,
    caseNumber: wr.caseNumber || null,
    detailFetched: !!d,
  };
}

// Lists every WO for the unit, then getService's the newest DETAIL_MAX plus any id matching
// mustPrefix. Returns { list, rows, details: Map(id -> detail), errors }.
async function _unitWOs(unit, mustPrefix) {
  const list = await _listWOs(unit);
  const details = new Map();
  const errors = {};
  const ids = list._raw.map((w) => w.id || w.workRequestId);
  const want = ids.slice(0, DETAIL_MAX);
  for (const id of ids) if (mustPrefix && mustPrefix.test(String(id)) && !want.includes(id)) want.push(id);
  for (const id of want) {
    const s = await _getService(id);
    if (s.ok) details.set(id, s.detail || {});
    else errors[id] = { error: s.error, code: s.code, status: s.status };
  }
  const rows = list._raw.map((w) => _woRecord(w, details.get(w.id || w.workRequestId) || null));
  return { list, rows, details, errors };
}

function _pickTarget(rows, prefixRe, matchFn) {
  const byPrefix = rows.find((r) => prefixRe.test(String(r.id || r.workRequestId || '')));
  if (byPrefix) return { row: byPrefix, reason: 'id prefix ' + prefixRe.source };
  const m = rows.filter(matchFn);
  if (m.length) return { row: m[0], reason: 'content match (newest of ' + m.length + ')' };
  return { row: null, reason: 'no WO matched' };
}

async function _targetCheck(unit, prefixRe, matchFn) {
  const out = { unit };
  try {
    const u = await _unitWOs(unit, prefixRe);
    out.listTiers = u.list.tiers;
    out.woCount = u.rows.length;
    out.openCount = u.list.openCount;
    out.wos = u.rows;
    out.getServiceErrors = u.errors;
    const pick = _pickTarget(u.rows, prefixRe, matchFn);
    out.pickReason = pick.reason;
    if (pick.row) {
      const id = pick.row.id || pick.row.workRequestId;
      out.serviceIdUsed = id;
      let d = u.details.get(id);
      if (!d) { const s = await _getService(id); if (s.ok) d = s.detail || {}; else out.getService = s; }
      if (d) {
        const wr = d.workRequest || {};
        out.target = _woRecord(u.list._raw.find((w) => (w.id || w.workRequestId) === id) || {}, d);
        out.aggregateTopKeys = Object.keys(d);
        out.workRequestKeys = Object.keys(wr);
        out.comments = _wrComments(d);
        out.workRequestRaw = Object.assign({}, wr, { comments: Array.isArray(wr.comments) ? '[' + wr.comments.length + ' comments, see .comments]' : wr.comments });
        out.workOrders = (Array.isArray(d.workOrders) ? d.workOrders : []).map((w) => Object.assign({}, w, { comments: Array.isArray(w && w.comments) ? '[' + w.comments.length + ' comments, see .comments]' : (w && w.comments) }));
      }
    }
  } catch (e) { out.error = _err(e); }
  return out;
}

const _isTow = (r) => r.level1.some((x) => /^tow/i.test(x)) || /please tow/i.test(String(r.damageDescription || '')) || /please tow/i.test(String(r.title || ''));
const _isCox = (r) => /cox/i.test(String(r.vendor || ''));

// 321908 tow WR (episode key 750793ca…): Areas of Concern level1 'Tow', destination ABE40.
function check4b() { return _targetCheck('321908', /^750793ca/i, _isTow); }
// 324040 COX WR 3175f2e7…: full comment thread for the out-of-scope detector fixture.
function check5b() { return _targetCheck('324040', /^3175f2e7/i, _isCox); }

function _readPrevious() {
  try { return JSON.parse(fs.readFileSync(OUT_PATH, 'utf8')); } catch (_) { return null; }
}

async function run() {
  const res = { generatedAt: new Date().toISOString(), warm: { aap: false, decisiv: null }, checks: {} };
  const prev = _readPrevious();
  const aap = _aap();
  try { res.warm.aap = aap.isWarm(); } catch (_) {}
  const step = async (name, fn) => {
    try { res.checks[name] = await fn(); } catch (e) { res.checks[name] = _err(e); }
  };
  if (!res.warm.aap) {
    res.checks.skipped = 'AAP_NOT_WARM (no AAP calls made; the probe never opens an AAP window)';
  } else {
    await step('1_vendorIntegrationShape', check1);
    await step('2_woSearchIntegrationField', check2);
    await step('4b_towWr_321908_byId', check4b);
    await step('5b_coxWr_324040_byId', check5b);
  }
  // Decisiv does not need AAP; it waits for / triggers its own warm window.
  await step('3b_decisivRosterIds_warm', check3b);
  // Keep the earlier run: confirmed #1/#2 carry over when this run could not redo them, and the
  // first run's failed #3/#4/#5 stay under previousRun for comparison.
  if (prev && prev.checks) {
    res.previousRun = { generatedAt: prev.generatedAt || null, checks: {} };
    for (const k of Object.keys(prev.checks)) {
      if (/^(1_|2_)/.test(k)) {
        const cur = res.checks[k];
        if (!cur || cur.error) { res.checks[k] = prev.checks[k]; res.checks[k + '_carriedFrom'] = prev.generatedAt || 'previous run'; }
      } else if (k !== 'skipped' && !/_carriedFrom$/.test(k)) {
        res.previousRun.checks[k] = prev.checks[k];
      }
    }
    if (prev.previousRun && prev.previousRun.checks) {
      for (const k of Object.keys(prev.previousRun.checks)) {
        if (!(k in res.previousRun.checks)) res.previousRun.checks[k] = prev.previousRun.checks[k];
      }
    }
  }
  try {
    const dapi = require('../scrapers/decisiv_api');
    res.warm.decisiv = {
      volvo: dapi.isWarm(VOLVO_HOST + '/'),
      pssmfleet: dapi.isWarm('https://pssmfleet.decisiv.net/'),
      paccarpg: dapi.isWarm('https://paccarpg.decisiv.net/'),
    };
  } catch (_) {}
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
      L.info('[ap-livecheck] running (Decisiv warm-up may take up to ' + (DECISIV_WARM_WAIT_MS / 1000) + 's)');
      const r = await run();
      if (r.outPath) L.info('[ap-livecheck] wrote ' + r.outPath);
      else L.warn('[ap-livecheck] write failed: ' + ((r.writeError && r.writeError.error) || 'unknown'));
    } catch (e) { L.warn('[ap-livecheck] failed: ' + ((e && e.message) || e)); }
  };
  setTimeout(tick, START_DELAY_MS);
}

module.exports = { run, start };
