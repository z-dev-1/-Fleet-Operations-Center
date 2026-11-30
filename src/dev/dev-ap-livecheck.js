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
 * Decisiv windows: by default only an ALREADY-warm Decisiv window is used (no new window, no sign-in).
 * FLEET_DEV_AP_LIVECHECK_DECISIV_OPEN=1 lets check 3 use the app's normal Decisiv read path
 * (decisiv-reply.loadCaseRoster etc.), which may open the app's own hidden Decisiv window.
 */

const fs = require('fs');
const path = require('path');

const OUT_PATH = process.env.FLEET_DEV_AP_LIVECHECK_OUT
  || 'c:\\Users\\zilasant\\Desktop\\Z Santiago\\fleet-version-c\\.agents\\tasks\\autopilot-deepdive\\livecheck.json';
const START_DELAY_MS = 20000;
const WARM_POLL_MS = 5000;
const WARM_WAIT_MS = 20 * 60 * 1000;
const MAX_STR = 6000;
const DECISIV_OPEN = process.env.FLEET_DEV_AP_LIVECHECK_DECISIV_OPEN === '1';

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

// All the unit's WOs: the default-body search (statuses cleared) + the widened search
// (category/lifecycle/program/fleet nulled), merged by id. Same bodies findOpenWO uses.
async function _listWOs(unit) {
  const aap = _aap();
  const u = String(unit).toUpperCase();
  const out = { unit: u, attempt1: null, attempt2: null, merged: [] };
  const byId = new Map();
  try {
    const r1 = await aap.searchServices({ equipmentIds: [u], statuses: [], page: 1 });
    const l1 = (r1 && r1.serviceAggregates) || [];
    out.attempt1 = { count: l1.length, ids: l1.map((w) => w.id || w.workRequestId) };
    for (const w of l1) byId.set(w.id || w.workRequestId, w);
  } catch (e) { out.attempt1 = _err(e); }
  try {
    const r2 = await aap.searchServices({ equipmentIds: [u], statuses: [], category: null, lifecycleStates: null, assetPrograms: null, fleetIds: null, page: 1 });
    const l2 = (r2 && r2.serviceAggregates) || [];
    out.attempt2 = { count: l2.length, ids: l2.map((w) => w.id || w.workRequestId) };
    for (const w of l2) if (!byId.has(w.id || w.workRequestId)) byId.set(w.id || w.workRequestId, w);
  } catch (e) { out.attempt2 = _err(e); }
  const ts = (w) => Number(w.modifiedTimestamp || w.actualStartDateTime || w.scheduledDateTime || 0);
  out._raw = [...byId.values()].sort((a, b) => ts(b) - ts(a));
  out.merged = out._raw.map(_woSummary);
  out.openCount = out.merged.filter((w) => w.isOpen).length;
  out.firstReturnedByAttempt1 = out.attempt1 && out.attempt1.ids ? (out.attempt1.ids[0] || null) : null;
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
function _decisivCandidates(estimateId, given, rowRefs) {
  const urls = [given];
  for (const r of rowRefs || []) {
    const m = /^https:\/\/([a-z0-9.-]+\.decisiv\.net)\/fleet\/estimates\/(\d+)/i.exec(String(r.value || ''));
    if (m) urls.push('https://' + m[1].toLowerCase() + '/fleet/estimates/' + estimateId);
  }
  urls.push('https://pssmfleet.decisiv.net/fleet/estimates/' + estimateId);
  urls.push('https://volvopg.asist.decisiv.net/fleet/estimates/' + estimateId);
  return [...new Set(urls)];
}

function _noteSummary(n) {
  const o = { id: n.id, estimate_id: n.estimate_id, created_at: n.created_at, draft: n.draft, public: n.public };
  for (const x of _findKeys(n, /author|user|sender|from|creator|name|location|side|dealer|group|role|subject|type/i)) {
    if (x.value == null || typeof x.value === 'object') continue;
    if (/email|phone/i.test(x.path)) continue;
    o[x.path] = x.value;
  }
  return o;
}

async function check3(rowRefs) {
  const dr = require('../writes/decisiv-reply');
  const dapi = require('../scrapers/decisiv_api');
  const out = { decisivOpenAllowed: DECISIV_OPEN, rosterFilters: dr.ROSTER_FILTERS, directorySize: dr.DIRECTORY_SIZE, attempts: [] };
  const urls = _decisivCandidates('21404878', 'https://fleet.decisiv.net/fleet/estimates/21404878', rowRefs);
  for (const srUrl of urls) {
    const a = { srUrl, origin: dapi.originFor(srUrl), warm: false };
    try { a.warm = dapi.isWarm(srUrl); } catch (_) {}
    if (!a.warm && !DECISIV_OPEN) { a.skipped = 'DECISIV_NOT_WARM'; out.attempts.push(a); continue; }
    try { a.latestNoteId = await dr.latestNoteId({ estimateId: '21404878', srUrl }); }
    catch (e) { a.latestNoteId = _err(e); }
    try {
      const feed = a.warm
        ? await dapi.getActivityLogsIfWarm('21404878', { srUrl })
        : await dapi.getActivityLogs('21404878', { srUrl, page: 1, perPage: 50 });
      const notes = feed && Array.isArray(feed.notes) ? feed.notes : (Array.isArray(feed) ? feed : []);
      a.feed = {
        topKeys: feed && typeof feed === 'object' ? Object.keys(feed) : [],
        total_count: feed && feed.total_count,
        noteCount: notes.length,
        noteKeys: notes[0] ? Object.keys(notes[0]) : [],
        distinctEstimateIds: [...new Set(notes.map((n) => n && n.estimate_id).filter((x) => x != null).map(String))],
        notes: notes.map(_noteSummary),
      };
    } catch (e) { a.feed = _err(e); }
    a.rosters = {};
    for (const est of ['21404878', '21409444']) {
      const url = srUrl.replace(/\/fleet\/estimates\/\d+/, '/fleet/estimates/' + est);
      const r = {};
      try {
        const lr = await dr.loadCaseRoster({ estimateId: est, srUrl: url });
        r.loadCaseRoster = { ok: !!(lr && lr.ok), caseId: lr && lr.caseId, filter: lr && lr.filter,
          contacts: lr && Array.isArray(lr.contacts) ? lr.contacts.length : null, code: (lr && lr.code) || null };
      } catch (e) { r.loadCaseRoster = _err(e); }
      // Direct per-filter roster size with THIS id as estimate_id (no note->case hop).
      r.direct = {};
      for (const f of dr.ROSTER_FILTERS) {
        try {
          const raw = await dapi.apiGetForCase(url, dr.rosterPath(est, f));
          const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.contacts) ? raw.contacts : []);
          r.direct[f] = { ok: true, total: list.length };
        } catch (e) { r.direct[f] = { ok: false, code: (e && e.code) || null }; }
      }
      a.rosters[est] = r;
    }
    out.attempts.push(a);
    if (a.feed && a.feed.noteCount) break; // first host that serves the feed is the right one
  }
  return out;
}

// ── check 4: tow WR fields (321908) ─────────────────────────────────────────
const TOW_KEY_RE = /destination|reportedLocation|location(Type|Name)?$|city|state|areasOfConcern|concern|level1|level2|level3|issueDetail|damageDescription|description|towing|transload|scheduledDateTime|actualStartDateTime|createdDateTime|createdTimestamp|creationTime|modifiedTimestamp|modifiedDateTime|needByDateTime|repairType|serviceType|category|wrSource/i;
async function check4() {
  const out = {};
  try {
    const list = await _listWOs('321908');
    out.wos = list.merged;
    out.openCount = list.openCount;
    out.firstReturnedByAttempt1 = list.firstReturnedByAttempt1;
    out.primary = await _primary('321908');
    const id = _pickId(list, out.primary);
    out.serviceIdUsed = id;
    if (id) {
      const s = await _getService(id);
      if (s.ok) {
        const d = s.detail || {};
        const wr = d.workRequest || {};
        out.workRequestKeys = Object.keys(wr);
        out.fields = _findKeys(d, TOW_KEY_RE)
          .filter((x) => !/comments\.\d+/.test(x.path))
          .map((x) => ({ path: x.path, value: x.value, iso: /DateTime|Timestamp|Time$/i.test(x.path) && typeof x.value !== 'object' ? _iso(x.value) : undefined }));
        out.workRequestRaw = Object.assign({}, wr, { comments: Array.isArray(wr.comments) ? '[' + wr.comments.length + ' comments omitted]' : wr.comments });
      } else out.getService = s;
    }
  } catch (e) { out.error = _err(e); }
  return out;
}

// ── check 5: 324040 out-of-scope fixture (COX WO comment thread) ────────────
async function check5() {
  const out = {};
  try {
    const list = await _listWOs('324040');
    out.wos = list.merged;
    out.closedRetrievable = list.merged.some((w) => !w.isOpen);
    out.primary = await _primary('324040');
    const cands = list._raw.filter((w) => /^3175f2e7/i.test(String(w.id || w.workRequestId || '')));
    const cox = list._raw.filter((w) => /\bcox\b/i.test(JSON.stringify(_findKeys(w, /vendor/i))));
    const pick = cands[0] || cox[0] || null;
    out.pickReason = cands[0] ? 'id-prefix 3175f2e7' : (cox[0] ? 'vendor field matches COX' : 'none (dumping every WO)');
    const targets = pick ? [pick] : list._raw.slice(0, 5);
    out.threads = [];
    for (const w of targets) {
      const id = w.id || w.workRequestId;
      const t = { serviceId: id, status: _woStatus(w), isOpen: _isOpen(w) };
      const s = await _getService(id);
      if (s.ok) {
        let comments = [];
        try { comments = require('../scrapers/aap_api_mapper').collectAllComments(s.detail); }
        catch (_) { comments = ((s.detail && s.detail.workRequest) || {}).comments || []; }
        t.commentKeys = comments[0] ? Object.keys(comments[0]) : [];
        t.comments = comments.map((c) => ({
          timestamp: _iso(c.timestamp), createdBy: c.createdBy, onBehalfOf: c.onBehalfOf,
          internalOnly: c.internalOnly, visibility: c.visibility, externalConsumers: c.externalConsumers,
          commentType: c.commentType || c.type || c.tag || c.source, text: c.text,
        }));
        t.vendorFields = _findKeys(s.detail || {}, /vendor/i).filter((x) => typeof x.value !== 'object').slice(0, 20);
      } else t.getService = s;
      out.threads.push(t);
    }
  } catch (e) { out.error = _err(e); }
  return out;
}

async function run() {
  const res = { generatedAt: new Date().toISOString(), warm: { aap: false, decisiv: null }, checks: {} };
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
    await step('4_towWrFields', check4);
    await step('5_outOfScopeFixture_324040', check5);
    const refs = (((res.checks['2_woSearchIntegrationField'] || {})['321838'] || {}).primary || {}).refreshUnit;
    await step('3_decisivRosterIds', () => check3(refs && refs.dealerRefs));
  }
  try {
    const dapi = require('../scrapers/decisiv_api');
    res.warm.decisiv = {
      volvo: dapi.isWarm('https://volvopg.asist.decisiv.net/'),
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
      const r = await run();
      if (r.outPath) L.info('[ap-livecheck] wrote ' + r.outPath);
      else L.warn('[ap-livecheck] write failed: ' + ((r.writeError && r.writeError.error) || 'unknown'));
    } catch (e) { L.warn('[ap-livecheck] failed: ' + ((e && e.message) || e)); }
  };
  setTimeout(tick, START_DELAY_MS);
}

module.exports = { run, start };
