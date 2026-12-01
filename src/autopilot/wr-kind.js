'use strict';
/**
 * autopilot/wr-kind.js — pure classification of one Relay Garage work request (autopilot defects
 * FIX-PLAN items 1 and 4). No I/O, no requires.
 *
 * integrationOf(row) reports whether the WR's vendor is synced to its own system. It never decides
 * the follow-up route: every row with a Relay Garage WR gets a Relay Garage comment; integration
 * only says whether that comment also reaches the vendor's own system.
 *
 * kindOf(wr) -> 'tow' | '1P' | 'dealer' | 'other'; linkOf(wr, priors) links a WR to the one it
 * followed; trackedOf(members) picks the WR the follow-ups track. Every function accepts a fleet
 * row, a secondary WR card, a journey member or (through wrKindInputOfWo) a raw WO search item.
 */

const INTEGRATED = Object.freeze(['DIRECT', 'REACH']);
const NOT_INTEGRATED = Object.freeze(['NONE', 'VENDORUI']);

/** integrationOf(row) -> 'integrated' (Direct, Reach) | 'not_integrated' (None, VendorUi) | 'unknown'. */
function integrationOf(row) {
  const raw = row && typeof row === 'object' ? (row.vendorIntegrationType != null ? row.vendorIntegrationType : row.integrationType) : null;
  const k = typeof raw === 'string' ? raw.trim().replace(/[\s_-]/g, '').toUpperCase() : '';
  if (INTEGRATED.includes(k)) return 'integrated';
  if (NOT_INTEGRATED.includes(k)) return 'not_integrated';
  return 'unknown';
}

// Vendor lists (user decision D2). Compared after upper-casing and stripping non-alphanumerics.
const _norm = (s) => String(s == null ? '' : s).toUpperCase().replace(/[^A-Z0-9]/g, '');
const ONE_P_VENDORS = Object.freeze(['TA', 'AMERIT', 'KOONER', 'COX', 'GOODYEAR', 'VELOCITI']);
// PACCAR and DAIMLER are the mapper's own aliases for the PACCAR / Daimler dealer groups.
const DEALER_VENDORS = Object.freeze(['VOLVO', 'OEM', 'FREIGHTLINER', 'KENWORTH', 'PETERBILT', 'MACK', 'INTERNATIONAL', 'PACCAR', 'DAIMLER']);
// Not dealers and not 1P (CEI = accidents, RYDER = rentals); the dealer-title fallback never applies to them.
const OTHER_VENDORS = Object.freeze(['CEI', 'RYDER', 'RENTAL', 'DSP_ENTERED', 'UNASSIGNED', 'FIRST_ADVANTAGE', 'PARKMYFLEET', 'SFS', 'FLEETWASH']);
const _ONE_P = new Set(ONE_P_VENDORS.map(_norm));
const _DEALER = new Set(DEALER_VENDORS.map(_norm));
const _OTHER = new Set(OTHER_VENDORS.map(_norm));

const TOW_TITLE_RE = /^\s*tow\b|\btow\s+(to|unit|event|request|back)\b/i;
const PLEASE_TOW_RE = /please\s+tow/i;
const DEALER_TITLE_RE = /dealer\s*(event|request|track|tracker|tracking|referr?al|repair)|DEALER EVENT/i;

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }

/** The WR's vendor code: vendorCode, else the display name reverse-mapped ('Volvo (ASIST)' -> VOLVO). */
function vendorKeyOf(wr) {
  const w = _isObj(wr) ? wr : {};
  const code = _s(w.vendorCode).trim();
  return _norm(code || _s(w.vendor).replace(/\s*\([^)]*\)\s*$/, ''));
}
function _parts(v) {
  if (Array.isArray(v)) return v.map((x) => _s(x).trim()).filter(Boolean);
  return _s(v).split(/;\s*/).map((x) => x.trim()).filter(Boolean);
}
function _title(w) { return _s(w.wrTitle || w.title); }
function idOf(wr) { return _isObj(wr) ? _s(wr.workRequestId || wr.wrId).trim() : ''; }
function copiedFromOf(wr) { return _isObj(wr) ? _s(wr.copiedFromWorkRequestId || wr.copiedFrom).trim() : ''; }
function createdAtOf(wr) {
  const w = _isObj(wr) ? wr : {};
  for (const v of [w.wrCreatedAt, w.created, w.createdDateTime, w.scheduledDateTime]) { const t = _ms(v); if (t != null) return t; }
  return null;
}
function _status(w) { return _s(w.status || w.serviceState); }
function isCancelled(wr) { return _isObj(wr) && /cancel/i.test(_status(wr)); }
/** isOpen(wr): not retired from the journey, no completion time, status not completed / closed / cancelled. */
function isOpen(wr) {
  if (!_isObj(wr) || wr.retiredAt) return false;
  if (_s(wr.completed || wr.completedAt).trim()) return false;
  return !/complet|closed|cancel/i.test(_status(wr));
}
function isPlanned(wr) {
  const w = _isObj(wr) ? wr : {};
  return /^planned$/i.test(_s(w.serviceCategory || w.category).trim()) || w._wrType === 'planned';
}
/** isTow(wr): level1 Tow, a tow title, or "please tow" in the issue details. Vendor FLEETNET alone is not a tow. */
function isTow(wr) {
  const w = _isObj(wr) ? wr : {};
  if (_parts(w.level1).some((p) => /^tow$/i.test(p))) return true;
  if (TOW_TITLE_RE.test(_title(w))) return true;
  return PLEASE_TOW_RE.test(_s(w.issueDetails || w.damageDescription));
}

/** kindOf(wr) -> 'tow' | '1P' | 'dealer' | 'other' (first match wins; ALIGNMENT FEAT-3 item 4). */
function kindOf(wr) {
  const w = _isObj(wr) ? wr : {};
  if (isTow(w)) return 'tow';
  // Planned guard: OEM washes, PMs and DOT inspections are never the dealer repair.
  if (isPlanned(w)) return 'other';
  const v = vendorKeyOf(w);
  if (_ONE_P.has(v)) return '1P';
  if (_DEALER.has(v)) return 'dealer';
  if (_OTHER.has(v)) return 'other';
  const integ = _s(w.vendorIntegrationType != null ? w.vendorIntegrationType : w.integrationType).trim().toUpperCase();
  if (integ === 'NONE' && DEALER_TITLE_RE.test(_title(w))) return 'dealer';
  return 'other';
}

function _areas(w) {
  const out = new Set();
  for (const p of _parts(w.level1).concat(_parts(w.level2))) {
    const k = p.toLowerCase().replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
    if (k && k !== 'tow') out.add(k);
  }
  return out;
}
/**
 * linkOf(wr, priors, { sinceMs }) -> { to: wrId | null, basis: 'copied_from' | 'fault_overlap' | 'none' }.
 * (1) copiedFromWorkRequestId names a prior (any kind, cancelled included); else (2) a dealer WR links to the
 * nearest earlier non-cancelled 1P WR (created >= sinceMs when given) whose level1 / level2 overlaps.
 */
function linkOf(wr, priors, opts) {
  const w = _isObj(wr) ? wr : {};
  const id = idOf(w);
  const list = (Array.isArray(priors) ? priors : []).filter((p) => _isObj(p) && idOf(p) && idOf(p) !== id);
  const cf = copiedFromOf(w);
  if (cf && list.some((p) => idOf(p) === cf)) return { to: cf, basis: 'copied_from' };
  if (kindOf(w) === 'dealer') {
    const at = createdAtOf(w);
    const since = opts && Number.isFinite(opts.sinceMs) ? opts.sinceMs : null;
    const mine = _areas(w);
    let best = null;
    let bestAt = -Infinity;
    for (const p of list) {
      if (kindOf(p) !== '1P' || isCancelled(p)) continue;
      const pa = createdAtOf(p);
      if (pa == null || (at != null && pa > at) || (since != null && pa < since)) continue;
      if (![..._areas(p)].some((a) => mine.has(a))) continue;
      if (pa > bestAt) { best = p; bestAt = pa; }
    }
    if (best) return { to: idOf(best), basis: 'fault_overlap' };
  }
  return { to: null, basis: 'none' };
}

const TRACK_RANK = Object.freeze({ dealer: 0, '1P': 1, other: 2 });
/** trackedOf(members) -> wrId of the open non-tow, unplanned WR (dealer, then 1P, then other; then newest), or null. */
function trackedOf(members) {
  let best = null;
  for (const m of Array.isArray(members) ? members : []) {
    if (!_isObj(m) || !idOf(m) || !isOpen(m) || isPlanned(m)) continue;
    const k = m.kind || kindOf(m);
    if (!(k in TRACK_RANK)) continue;
    const c = { id: idOf(m), rank: TRACK_RANK[k], at: createdAtOf(m) == null ? -Infinity : createdAtOf(m) };
    if (!best || c.rank < best.rank || (c.rank === best.rank && c.at > best.at)) best = c;
  }
  return best ? best.id : null;
}

/** wrKindInputOfWo(wo) -> the kindOf input shape of a raw AAP WO search item (aap_api woBetter). */
function wrKindInputOfWo(wo) {
  const w = _isObj(wo) ? wo : {};
  const items = Array.isArray(w.suggestedItems) ? w.suggestedItems.filter(_isObj) : [];
  return {
    workRequestId: _s(w.workRequestId || w.id),
    vendorCode: _s(w.vendor).trim().toUpperCase(),
    vendorIntegrationType: _s(w.vendorIntegrationType),
    level1: items.length ? items.map((s) => _s(s.level1)) : _parts(w.level1),
    level2: items.length ? items.map((s) => _s(s.level2)) : _parts(w.level2),
    title: _s(w.title),
    issueDetails: _s(w.damageDescription),
    serviceCategory: _s(w.category),
  };
}

module.exports = {
  integrationOf, kindOf, linkOf, trackedOf, wrKindInputOfWo,
  isTow, isOpen, isPlanned, isCancelled, vendorKeyOf, idOf, copiedFromOf, createdAtOf,
  ONE_P_VENDORS, DEALER_VENDORS, OTHER_VENDORS,
};
