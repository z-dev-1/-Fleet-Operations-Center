'use strict';
/**
 * repair-timeline/journey.js — the unit repair journey (autopilot defects FIX-PLAN item 4).
 * One journey = one rt_episode (one out-of-service period). Stored in rt_unit_state.journey_json.
 *
 * refresh({ rows, now, stores, deps }) runs in the repair-timeline cycle right after the location
 * refresh. For each down unit with an open episode it merges the row's primary WR and its unplanned
 * _secondaryWRs into the journey members, classifies them (wr-kind), links each to the WR it followed,
 * picks the tracked WR and records a handoff when that changes. A member that leaves the row (or shows
 * up completed / cancelled) is retired with ONE bounded service-detail read, which records its final
 * status, completion time, isRepairComplete and a short digest (last external vendor comment plus
 * internal flags). A copiedFromWorkRequestId that names a WR outside the journey is backfilled with the
 * same single read when it falls inside the episode window. At most MAX_READS reads per cycle, only
 * while the AAP session is warm (aap_api isWarm / getServiceIfWarm, the read-only warm-page picks);
 * otherwise no read happens and the cycle just skips them.
 *
 * stampRows(rows) (synchronous, mirrors location.stampRows) copies a compact journey onto each down
 * row as row.journey before the fleetData save.
 */

const WK = require('../autopilot/wr-kind');
const DT = require('../autopilot/dealer-trigger');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const MAX_READS = 6;
const READ_TIMEOUT_MS = 8000;          // the fleet build's per-call detail timeout
const MAX_READ_TRIES = 3;
const BACKFILL_WINDOW_MS = 3 * DAY;    // a backfilled WR must be created >= episode.openedAt - 3 days
const MEMBERS_MAX = 40;
const HANDOFFS_MAX = 20;
const DIGEST_TEXT_MAX = 400;
const TITLE_MAX = 160;

const FLAG_RES = Object.freeze([
  ['AFP_DEALER_REFERRAL', /AFP\s+Dealer\s+Referral/i],
  ['REPAIR_COMPLETE_NO', /Repair\s+Complete:\s*No\b/i],
  ['REACTIVATION_NOT_ELIGIBLE', /Reactivation[^\n]{0,40}Not\s+Eligible/i],
]);

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _iso(v) { const t = _ms(v); return t == null ? null : new Date(t).toISOString(); }
function _isDown(row) { return /unavail/i.test(_s(row && (row.lifecycleState || row.atsState))); }
function _logger(d) {
  if (d && d.log) return d.log;
  try { return require('../utils/logger')('repair-timeline'); } catch (_) { return { info() {}, warn() {}, debug() {} }; }
}
function _openEpisode(S, unitId) {
  try { return S.episodesOf(unitId).find((e) => e.closedAt == null) || null; } catch (_) { return null; }
}
function _withTimeout(p, ms) {
  let t = null;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('detail-timeout')), ms); if (t.unref) t.unref(); })])
    .finally(() => { if (t) clearTimeout(t); });
}

// Gate codes and key locations never leave in a digest; names, contacts and money go through the sharing redaction.
function _redact(text) {
  let s = _s(text);
  try { s = require('../orcha/redact_sharing').redactForSharing(s); } catch (_) { /* keep the raw text */ }
  return s.replace(/\b(gate\s*code|key\s*(?:location|box|is))\b[^\n.]{0,60}/gi, '$1 [redacted]').replace(/\s+/g, ' ').trim();
}

/** The member shape of a fleet row or a secondary WR card. */
function memberInputOf(wr) {
  const w = _isObj(wr) ? wr : {};
  return {
    wrId: _s(w.workRequestId).trim(),
    vendor: WK.vendorKeyOf(w),
    vendorName: _s(w.vendor),
    integrationType: _s(w.vendorIntegrationType),
    level1: _s(w.level1),
    level2: _s(w.level2),
    title: _s(w.wrTitle).slice(0, TITLE_MAX),
    issueDetails: _s(w.issueDetails).slice(0, 200),
    category: _s(w.serviceCategory),
    wrCreatedAt: _iso(w.wrCreatedAt) || _iso(w.created),
    status: _s(w.serviceState),
    completedAt: _iso(w.completed),
    copiedFrom: _s(w.copiedFromWorkRequestId).trim(),
    isRepairComplete: w.isRepairComplete === true || w.isRepairComplete === false ? w.isRepairComplete : null,
    ro: _s(Array.isArray(w.vendorWorkOrderId) ? w.vendorWorkOrderId[0] : w.vendorWorkOrderId).trim().slice(0, 40),
  };
}
function _kindInput(m) {
  return {
    wrId: m.wrId, vendorCode: m.vendor, vendorIntegrationType: m.integrationType, level1: m.level1, level2: m.level2,
    title: m.title, issueDetails: m.issueDetails, serviceCategory: m.category, wrCreatedAt: m.wrCreatedAt,
    status: m.status, completedAt: m.completedAt, copiedFrom: m.copiedFrom, retiredAt: m.retiredAt,
  };
}
function _closedNow(m) { return !!m.completedAt || /complet|closed|cancel/i.test(_s(m.status)); }

/** The current WRs of a row: the primary, plus unplanned secondaries that are open or created in the window. */
function _currentWrs(row, sinceMs) {
  const out = [];
  const seen = new Set();
  const push = (w) => {
    const m = memberInputOf(w);
    if (!m.wrId || seen.has(m.wrId)) return;
    seen.add(m.wrId);
    out.push(m);
  };
  if (_s(row.workRequestId).trim()) push(row);
  for (const w of Array.isArray(row._secondaryWRs) ? row._secondaryWRs : []) {
    if (!_isObj(w) || WK.isPlanned(w)) continue;
    const m = memberInputOf(w);
    const created = _ms(m.wrCreatedAt);
    if (_closedNow(m) && !(created != null && created >= sinceMs)) continue;
    push(w);
  }
  return out;
}

/** digestOf(serviceDetail, vendor) -> { vendorComment: { at, author, text } | null, flags: [] }. */
function digestOf(detail, vendor) {
  const d = _isObj(detail) ? detail : {};
  const v = _s(vendor).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const ext = [];
  const internal = [];
  const wr = _isObj(d.workRequest) ? d.workRequest : {};
  const take = (c, fromWorkOrder) => {
    if (!_isObj(c) || !_s(c.text).trim()) return;
    const at = _ms(c.timestamp || c.createdDateTime);
    const by = _s(c.createdBy || c.author).trim();
    if (c.internalOnly === true) { internal.push(c); return; }
    if (/^relay\s*garage$/i.test(by)) return;
    // A vendor comment: posted on the vendor's work order, or authored by the vendor itself.
    if (fromWorkOrder || (v && by.toUpperCase().replace(/[^A-Z0-9]/g, '') === v)) ext.push({ at, author: by, text: _s(c.text) });
  };
  for (const c of Array.isArray(wr.comments) ? wr.comments : []) take(c, false);
  for (const o of Array.isArray(d.workOrders) ? d.workOrders : []) for (const c of (_isObj(o) && Array.isArray(o.comments) ? o.comments : [])) take(c, true);
  ext.sort((a, b) => (a.at || 0) - (b.at || 0));
  const last = ext.length ? ext[ext.length - 1] : null;
  const flags = [];
  for (const [k, re] of FLAG_RES) if (internal.some((c) => re.test(_s(c.text)))) flags.push(k);
  return {
    vendorComment: last ? { at: last.at, author: last.author.slice(0, 40), text: _redact(last.text).slice(0, DIGEST_TEXT_MAX) } : null,
    flags,
  };
}

function _finalOf(detail) {
  const wr = _isObj(detail) && _isObj(detail.workRequest) ? detail.workRequest : {};
  const rc = wr.isRepairComplete;
  return {
    status: _s(wr.stateDisplay || wr.state),
    completedAt: _iso(wr.completedDateTime),
    isRepairComplete: rc === true || rc === false ? rc : null,
    wrCreatedAt: _iso(wr.createdDateTime),
    copiedFrom: _s(wr.copiedFromWorkRequestId).trim(),
  };
}

/** relink(journey): kinds, links, the tracked WR, roles and a handoff when the tracked WR changed. Pure. */
function relink(j, now) {
  const sinceMs = Number.isFinite(j.openedAt) ? j.openedAt - BACKFILL_WINDOW_MS : null;
  const inputs = j.members.map(_kindInput);
  j.members.forEach((m, i) => {
    m.kind = WK.kindOf(inputs[i]);
    const at = _ms(m.wrCreatedAt);
    const priors = inputs.filter((p, k) => k !== i && (at == null || _ms(p.wrCreatedAt) == null || _ms(p.wrCreatedAt) <= at));
    m.link = WK.linkOf(inputs[i], priors, { sinceMs });
  });
  // A released hold's WR is linked to the WR that replaced it (Addition 10, basis 'replaced').
  for (const m of j.members) if (m.replacedBy) m.link = { to: m.replacedBy, basis: 'replaced' };
  let tracked = WK.trackedOf(j.members.map((m, i) => Object.assign({}, inputs[i], { kind: m.kind })));
  // A held WR stays tracked (and the row's primary WR) until a new unplanned WR is created.
  if (_isObj(j.hold) && j.hold.wrId) tracked = j.hold.wrId;
  for (const m of j.members) m.role = m.kind === 'tow' ? 'tow' : (m.wrId === tracked ? 'tracked' : 'context');
  if (tracked && j.trackedWrId && tracked !== j.trackedWrId) {
    const to = j.members.find((m) => m.wrId === tracked);
    const basis = to && to.link && to.link.to === j.trackedWrId ? to.link.basis : 'none';
    j.handoffs = (Array.isArray(j.handoffs) ? j.handoffs : []).concat([{ from: j.trackedWrId, to: tracked, at: now, basis }]).slice(-HANDOFFS_MAX);
  }
  if (tracked) j.trackedWrId = tracked;
  return j;
}

function _isUnplannedRepair(m) { return !WK.isPlanned(m) && m.kind !== 'tow' && !WK.isTow(m); }

/**
 * updateHold(j, now) — TASK REQUIRED ADDITION 10 as corrected by 10a. An unplanned repair WR that ended Cancelled, Vendor
 * rejected or Cannot Complete is HELD as the unit's WR: it stays tracked and is not retired. The hold ends ONLY when a NEW
 * UNPLANNED WR is created (wrCreatedAt later than hold.at, not PLANNED/PM, not a tow). Available / ready / complete, a
 * PM WR and time passing never release it. The released WR is retired and linked to its replacement. Pure; persists in
 * journey_json, so it survives restarts and every sync.
 */
function updateHold(j, now) {
  const members = Array.isArray(j.members) ? j.members : [];
  const replacementFor = (wrId, at) => members
    .filter((m) => m.wrId !== wrId && _isUnplannedRepair(m) && _ms(m.wrCreatedAt) != null && _ms(m.wrCreatedAt) > at)
    .sort((a, b) => _ms(a.wrCreatedAt) - _ms(b.wrCreatedAt))[0] || null;
  if (_isObj(j.hold) && j.hold.wrId) {
    const h = j.hold;
    const repl = replacementFor(h.wrId, Number(h.at));
    if (repl) {
      const old = members.find((m) => m.wrId === h.wrId);
      if (old) { old.held = null; old.retiredAt = old.retiredAt || now; old.replacedBy = repl.wrId; }
      j.hold = null;
    }
  }
  if (_isObj(j.hold) && j.hold.wrId) return j;
  if ('hold' in j) j.hold = null;
  let best = null;
  for (const m of members) {
    if (m.held || m.replacedBy || !_isUnplannedRepair(m)) continue;
    const reason = DT.terminalReasonOf(m);
    if (!reason) continue;
    const vc = _isObj(m.digest) && _isObj(m.digest.vendorComment) ? m.digest.vendorComment : null;
    const at = (vc && _ms(vc.at)) || _ms(m.completedAt) || _ms(m.retiredAt) || now;
    if (replacementFor(m.wrId, at)) continue;
    if (!best || at > best.at) best = { m, reason, at };
  }
  if (best) {
    const by = _s(best.m.vendorName || best.m.vendor).slice(0, 40);
    best.m.held = { reason: best.reason, at: best.at, by };
    best.m.retiredAt = null;
    j.hold = { wrId: best.m.wrId, reason: best.reason, at: best.at, by };
  }
  return j;
}

/**
 * applyHold(row, journey) — a held WR stays the row's primary WR: the link, WO/RO #, vendor, title and issue come from it,
 * never from whatever WR AAP lists first (Addition 10 rule 4). Works on the compact journey (row.journey). Returns true
 * when the row changed.
 */
function applyHold(row, jc) {
  const h = _isObj(jc) && _isObj(jc.hold) ? jc.hold : null;
  if (!h || !h.wrId || !_isObj(row)) return false;
  const m = (Array.isArray(jc.members) ? jc.members : []).find((x) => _isObj(x) && x.wrId === h.wrId);
  if (!m) return false;
  const prev = _s(row.workRequestId).trim();
  row.heldWr = { wrId: h.wrId, reason: h.reason, at: h.at, by: h.by || '', replacedPrimary: prev && prev !== h.wrId ? prev : (_isObj(row.heldWr) ? row.heldWr.replacedPrimary || null : null) };
  if (prev === h.wrId) return false;
  const u = _s(row.serviceUrl).trim();
  row.workRequestId = h.wrId;
  row.serviceUrl = /\/service\/[^/?#\s]+$/.test(u) ? u.replace(/[^/?#\s]+$/, encodeURIComponent(h.wrId)) : 'https://aap-na.corp.amazon.com/v2/service/' + encodeURIComponent(h.wrId);
  row.vendorWorkOrderId = _s(m.ro).split(/[;,]/)[0].trim();
  row.vendor = _s(m.vendorName || m.vendor);
  row.vendorCode = _s(m.vendor);
  row.wrTitle = _s(m.title);
  if (_s(m.issueDetails).trim()) { row.issueSummary = _s(m.issueDetails); row.issueDetails = _s(m.issueDetails); }
  row.level1 = _s(m.level1);
  row.level2 = _s(m.level2);
  row.serviceState = _s(m.status);
  if (m.category) row.serviceCategory = _s(m.category);
  if (m.wrCreatedAt) { row.wrCreatedAt = m.wrCreatedAt; row.created = m.wrCreatedAt; }
  row.completed = m.completedAt || '';
  return true;
}

function _aapOf(d) {
  if (d.aapApi) return d.aapApi;
  try { return require('../scrapers/aap_api'); } catch (_) { return null; }
}

/**
 * refresh({ rows, now, stores, deps }) -> { units, changed: [unitId], reads, retired, backfilled, skippedCold }.
 * deps (tests): { rtStore, aapApi: { isWarm(), getServiceIfWarm(id) }, maxReads, timeoutMs, log }. Never throws.
 */
async function refresh(x) {
  const o = x || {};
  const d = o.deps || {};
  const out = { units: 0, changed: [], reads: 0, retired: 0, backfilled: 0, skippedCold: 0 };
  const S = d.rtStore || require('./store');
  try { if (!S.ready()) return out; } catch (_) { return out; }
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const maxReads = Number.isInteger(d.maxReads) ? d.maxReads : MAX_READS;
  const timeoutMs = Number.isFinite(d.timeoutMs) ? d.timeoutMs : READ_TIMEOUT_MS;
  let api;   // resolved on the first read only
  const warm = () => {
    if (api === undefined) api = _aapOf(d);
    try { return !!(api && typeof api.isWarm === 'function' && api.isWarm() && typeof api.getServiceIfWarm === 'function'); } catch (_) { return false; }
  };
  const read = async (id) => {
    if (out.reads >= maxReads) return { skipped: 'budget' };
    if (!warm()) { out.skippedCold += 1; return { skipped: 'cold' }; }
    out.reads += 1;
    try { return { detail: await _withTimeout(Promise.resolve(api.getServiceIfWarm(id)), timeoutMs) }; } catch (e) { return { error: (e && e.code) || 'READ_FAILED' }; }
  };

  for (const row of Array.isArray(o.rows) ? o.rows : []) {
    if (!_isObj(row) || !_isDown(row)) continue;
    const unitId = _s(row.equipmentId).trim();
    if (!unitId) continue;
    const ep = _openEpisode(S, unitId);
    if (!ep) continue;
    out.units += 1;
    try {
      const st = S.getUnitState(unitId);
      const prev = st && _isObj(st.journey) ? st.journey : null;
      const before = JSON.stringify(prev);
      const j = prev && prev.episodeId === ep.episodeId ? JSON.parse(before)
        : { episodeId: ep.episodeId, openedAt: ep.openedAt, trackedWrId: null, members: [], handoffs: [], checked: [] };
      // A held WR survives the episode closing (the unit went Available): only a new unplanned WR releases it (10a).
      if (prev && prev.episodeId !== ep.episodeId && _isObj(prev.hold) && prev.hold.wrId) {
        const hm = (Array.isArray(prev.members) ? prev.members : []).find((m) => _isObj(m) && m.wrId === prev.hold.wrId);
        if (hm) { j.members.push(JSON.parse(JSON.stringify(hm))); j.hold = JSON.parse(JSON.stringify(prev.hold)); j.trackedWrId = hm.wrId; }
      }
      if (!Array.isArray(j.members)) j.members = [];
      if (!Array.isArray(j.checked)) j.checked = [];
      const sinceMs = ep.openedAt - BACKFILL_WINDOW_MS;
      const cur = _currentWrs(row, sinceMs);
      const curIds = new Set(cur.map((m) => m.wrId));
      // (1) merge what the row shows now
      for (const c of cur) {
        let m = j.members.find((x) => x.wrId === c.wrId);
        if (!m) {
          if (j.members.length >= MEMBERS_MAX) continue;
          m = Object.assign({ firstSeenAt: now, retiredAt: null, digest: null, readTries: 0 }, c);
          j.members.push(m);
        } else {
          for (const k of Object.keys(c)) if (c[k] !== '' && c[k] != null) m[k] = c[k];
        }
        m.lastSeenAt = now;
        if (m.held) continue;   // a held WR stays the unit's WR until a new unplanned WR is created (Addition 10)
        if (_closedNow(m) && !m.retiredAt) m.retiredAt = now;
        else if (!_closedNow(m)) m.retiredAt = null;
      }
      // (2) a member that left the row is retired
      for (const m of j.members) if (!curIds.has(m.wrId) && !m.retiredAt && !m.backfilled && !m.held) m.retiredAt = now;
      // (3) one bounded read per retired member (final status + digest)
      for (const m of j.members) {
        if (!m.retiredAt || m.digest || (m.readTries || 0) >= MAX_READ_TRIES) continue;
        const r = await read(m.wrId);
        if (r.skipped) continue;
        if (r.error || !_isObj(r.detail)) { m.readTries = (m.readTries || 0) + 1; continue; }
        const f = _finalOf(r.detail);
        if (f.status) m.status = f.status;
        if (f.completedAt) m.completedAt = f.completedAt;
        if (f.isRepairComplete != null) m.isRepairComplete = f.isRepairComplete;
        if (f.copiedFrom && !m.copiedFrom) m.copiedFrom = f.copiedFrom;
        m.digest = digestOf(r.detail, m.vendor);
        m.readAt = now;
        out.retired += 1;
      }
      // (4) backfill a copiedFrom WR that is not in the journey (same single read), inside the episode window
      for (const m of j.members.slice()) {
        const cf = m.copiedFrom;
        if (!cf || j.members.some((x) => x.wrId === cf) || j.checked.includes(cf) || j.members.length >= MEMBERS_MAX) continue;
        const r = await read(cf);
        if (r.skipped) continue;
        j.checked.push(cf);
        if (r.error || !_isObj(r.detail)) continue;
        const f = _finalOf(r.detail);
        const created = _ms(f.wrCreatedAt);
        if (created == null || created < sinceMs) continue;
        const w = _isObj(r.detail.workRequest) ? r.detail.workRequest : {};
        const items = Array.isArray(w.suggestedItem) ? w.suggestedItem.filter(_isObj) : [];
        j.members.push({
          wrId: cf, vendor: WK.vendorKeyOf({ vendorCode: w.vendor }), vendorName: _s(w.vendor), integrationType: _s(w.vendorIntegrationType),
          level1: items.map((s) => _s(s.level1)).filter(Boolean).join('; '), level2: items.map((s) => _s(s.level2)).filter(Boolean).join('; '),
          title: _s(w.title).slice(0, TITLE_MAX), issueDetails: _s(w.damageDescription).slice(0, 200), category: _s(w.category),
          wrCreatedAt: f.wrCreatedAt, status: f.status, completedAt: f.completedAt, copiedFrom: f.copiedFrom, isRepairComplete: f.isRepairComplete,
          firstSeenAt: now, lastSeenAt: null, retiredAt: _closedNow(f) ? now : null, backfilled: true, readAt: now, readTries: 0,
          digest: digestOf(r.detail, WK.vendorKeyOf({ vendorCode: w.vendor })),
        });
        out.backfilled += 1;
      }
      updateHold(j, now);
      relink(j, now);
      j.checked = j.checked.slice(-MEMBERS_MAX);
      if (JSON.stringify(j) !== before) {
        S.setJourneyState(unitId, j, now);
        out.changed.push(unitId);
      }
    } catch (e) {
      try { _logger(d).warn('[rt] journey ' + unitId + ': ' + (e && e.message)); } catch (_) {}
    }
  }
  return out;
}

/** compactOf(journey) -> the row.journey shape (no read bookkeeping). */
function compactOf(j) {
  return {
    id: j.episodeId, openedAt: j.openedAt, trackedWrId: j.trackedWrId || null,
    members: (Array.isArray(j.members) ? j.members : []).map((m) => ({
      wrId: m.wrId, vendor: m.vendor, kind: m.kind, role: m.role, integrationType: m.integrationType || '', title: m.title || '',
      level1: m.level1 || '', level2: m.level2 || '', wrCreatedAt: m.wrCreatedAt || null, status: m.status || '', completedAt: m.completedAt || null,
      retiredAt: m.retiredAt || null, copiedFrom: m.copiedFrom || '', isRepairComplete: m.isRepairComplete == null ? null : m.isRepairComplete,
      link: m.link || { to: null, basis: 'none' }, digest: m.digest || null, ro: m.ro || '',
      vendorName: m.vendorName || '', issueDetails: m.issueDetails || '', category: m.category || '',
      held: m.held || null, replacedBy: m.replacedBy || null,
    })),
    handoffs: (Array.isArray(j.handoffs) ? j.handoffs : []).slice(),
    hold: _isObj(j.hold) ? j.hold : null,
  };
}

/**
 * Carry row.journey forward from the previous fleetData (deps.prevRows) for a down row with no journey, when the
 * previous row of the unit was down and its journey names one of this row's WRs (primary or secondary).
 */
function _carryForward(rows, prevRows) {
  const prevByUnit = new Map();
  for (const p of Array.isArray(prevRows) ? prevRows : []) {
    if (_isObj(p) && p.equipmentId && _isDown(p) && _isObj(p.journey) && Array.isArray(p.journey.members)) prevByUnit.set(_s(p.equipmentId).trim(), p.journey);
  }
  let n = 0;
  if (!prevByUnit.size) return 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!_isObj(row) || !_isDown(row) || !row.equipmentId || _isObj(row.journey)) continue;
    const j = prevByUnit.get(_s(row.equipmentId).trim());
    if (!j) continue;
    const ids = new Set([_s(row.workRequestId).trim()]
      .concat((Array.isArray(row._secondaryWRs) ? row._secondaryWRs : []).map((w) => _s(w && w.workRequestId).trim())).filter(Boolean));
    if (!j.members.some((m) => _isObj(m) && ids.has(_s(m.wrId).trim())) && !(_isObj(j.hold) && j.hold.wrId)) continue;
    row.journey = JSON.parse(JSON.stringify(j));
    applyHold(row, row.journey);
    n += 1;
  }
  return n;
}

/**
 * stampRows(rows, deps) -> number of rows stamped. Synchronous; never throws. Copies the stored journey
 * of the unit's open episode onto each down row as row.journey. When the rt store is not available (e.g. a
 * standby host), the journey is carried forward from deps.prevRows (the previous fleetData rows) instead, so a
 * fleet saved by any writer keeps the journey follow-up key.
 */
function stampRows(rows, deps) {
  const d = deps || {};
  let n = 0;
  try {
    const S = d.rtStore || require('./store');
    let ready = false;
    try { ready = S.ready() === true; } catch (e) {
      try { _logger(d).warn('[rt] journey stampRows: store unavailable: ' + (e && e.message)); } catch (_) {}
    }
    if (!ready) return _carryForward(rows, d.prevRows);
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!_isObj(row) || !_isDown(row) || !row.equipmentId) continue;
      const unitId = _s(row.equipmentId).trim();
      const st = S.getUnitState(unitId);
      const j = st && _isObj(st.journey) ? st.journey : null;
      if (!j) continue;
      const ep = _openEpisode(S, unitId);
      if (!ep || ep.episodeId !== j.episodeId) continue;
      row.journey = compactOf(j);
      applyHold(row, row.journey);
      n += 1;
    }
  } catch (e) {
    try { _logger(d).warn('[rt] journey stampRows skipped: ' + (e && e.message)); } catch (_) {}
  }
  return n;
}

module.exports = { MAX_READS, READ_TIMEOUT_MS, refresh, stampRows, relink, digestOf, memberInputOf, compactOf, updateHold, applyHold };
