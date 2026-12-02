'use strict';
/**
 * autopilot/tow.js — tow work orders and the tow clock (autopilot defects FIX-PLAN item 6). Pure: no I/O,
 * no clock reads; requires only the wr-kind leaf.
 *
 * towWoOf(wr)            -> { isTow, direction, from, to, createdAt }
 * towWrOf(row)           -> the open tow WR of a row (the primary, else the newest open tow secondary), or null
 * towProgress(x)         -> { elapsedMs, done, doneBasis }
 * towClock(x)            -> { stage: null | 'nudge' | 'breach', hours, tow, progress }
 * isTowLogistics(msg, o) -> true for a comment about tow logistics (fu-ledger tags it phase 'tow')
 */

const WK = require('./wr-kind');

const HOUR = 60 * 60 * 1000;
const SITE_RE = /^[A-Z]{3,4}\d{1,2}$/;
const TOW_DONE_RE = /\b(tow(?:ing)?\s+(?:is\s+|has\s+been\s+)?(?:complete|completed|done|finished)|unit\s+(?:has\s+been\s+|was\s+)?(?:dropped(?:\s+off)?|delivered)|dropped\s+off\s+at|delivered\s+to)\b/i;
const RG_CONFIRM_RE = /please\s+confirm\s+that\s+all\s+repairs\b[^\n]{0,120}\bare\s+complete/i;
const TOW_LOGISTICS_RE = /\b(tow(?:ing)?\s+(?:eta|truck|driver|company|provider|dispatched|scheduled|en\s*route|request(?:ed)?|pick\s*-?\s*up|picked)|wrecker|driver\s+(?:is\s+)?en\s*route|eta\s+(?:for|of)\s+(?:the\s+)?tow|(?:pick\s*-?\s*up|picked\s+up)\s+(?:the\s+)?(?:unit|truck|tractor))\b/i;
const DEFAULT_NUDGE_HOURS = 20;
const DEFAULT_BREACH_HOURS = 24;

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }

function _amazonPlace(type, code) {
  return /^amazon[_\s]?facility$/i.test(_s(type).trim()) || SITE_RE.test(_s(code).trim().toUpperCase());
}
/**
 * towWoOf(wr) -> { isTow, direction, from, to, createdAt }. Direction: an Amazon destination (AMAZON_FACILITY or
 * a site code) from a reported location that is not an Amazon facility -> 'return-to-yard'; both Amazon ->
 * 'yard-to-yard'; a destination with no type / code but a street, city or lat/lng -> 'to-dealer'; else 'unknown'.
 */
function towWoOf(wr) {
  const w = _isObj(wr) ? wr : {};
  const dType = _s(w.destinationType).trim();
  const dCode = _s(w.destinationName).trim();
  const dCity = _s(w.destinationCity).trim();
  const dStreet = _s(w.destinationStreet).trim();
  const dGeo = _isObj(w.destinationLatLng);
  const rType = _s(w.reportedLocationType).trim();
  const rName = _s(w.reportedLocationName).trim();
  let direction = 'unknown';
  if (_amazonPlace(dType, dCode)) direction = _amazonPlace(rType, rName) ? 'yard-to-yard' : 'return-to-yard';
  else if (!dType && !dCode && (dStreet || dCity || dGeo)) direction = 'to-dealer';
  return {
    isTow: WK.kindOf(w) === 'tow',
    direction,
    from: rName,
    to: dCode || dCity || dStreet,
    createdAt: _ms(w.wrCreatedAt) != null ? _ms(w.wrCreatedAt) : _ms(w.created),
  };
}

/** towWrOf(row) -> { wr, primary } for the row's open tow WR (the primary first, else the newest open tow secondary), or null. */
function towWrOf(row) {
  const r = _isObj(row) ? row : {};
  if (_s(r.workRequestId).trim() && WK.kindOf(r) === 'tow' && WK.isOpen(r)) return { wr: r, primary: true };
  let best = null;
  for (const w of Array.isArray(r._secondaryWRs) ? r._secondaryWRs : []) {
    if (!_isObj(w) || !_s(w.workRequestId).trim() || WK.isPlanned(w) || WK.kindOf(w) !== 'tow' || !WK.isOpen(w)) continue;
    const at = towWoOf(w).createdAt;
    if (!best || (at != null && (best.at == null || at > best.at))) best = { wr: w, at };
  }
  return best ? { wr: best.wr, primary: false } : null;
}

/** hasOpenRepair(row) -> an open non-tow, unplanned WR on the row, its secondaries or its journey. */
function hasOpenRepair(row) {
  const r = _isObj(row) ? row : {};
  const open = (w) => _isObj(w) && _s(w.workRequestId || w.wrId).trim() && WK.isOpen(w) && !WK.isPlanned(w) && (w.kind || WK.kindOf(w)) !== 'tow';
  if (_s(r.workRequestId).trim() && WK.kindOf(r) !== 'tow' && open(r)) return true;
  if ((Array.isArray(r._secondaryWRs) ? r._secondaryWRs : []).some(open)) return true;
  const members = _isObj(r.journey) && Array.isArray(r.journey.members) ? r.journey.members : [];
  return members.some((m) => _isObj(m) && m.role !== 'tow' && m.kind !== 'tow' && !m.retiredAt && !m.completedAt
    && !/complet|closed|cancel/i.test(_s(m.status)) && !/^planned$/i.test(_s(m.category)));
}

/**
 * towProgress({ row, towWr, now }) -> { elapsedMs, done, doneBasis }. Done when the tow WR is completed / closed
 * (or retired from the journey), a Relay tow-done line or the RelayGarage "Please confirm that all repairs ... are
 * complete" post appears, or the location shows the unit back at the yard (yard tows) / a genuine dealer arrival
 * (to-dealer tows) after the tow WR was created.
 */
function towProgress(x) {
  const o = _isObj(x) ? x : {};
  const row = _isObj(o.row) ? o.row : {};
  const w = _isObj(o.towWr) ? o.towWr : {};
  const t = towWoOf(w);
  const now = Number.isFinite(o.now) ? o.now : null;
  const elapsedMs = t.createdAt != null && now != null ? Math.max(0, now - t.createdAt) : null;
  const res = (basis) => ({ elapsedMs, done: !!basis, doneBasis: basis || null });
  const id = _s(w.workRequestId).trim();
  const member = id && _isObj(row.journey) && Array.isArray(row.journey.members) ? row.journey.members.find((m) => _isObj(m) && m.wrId === id) : null;
  if (!WK.isOpen(w) || (member && member.retiredAt)) return res('wr_closed');
  const conv = _s(w.fullConversation);
  if (TOW_DONE_RE.test(conv)) return res('relay_tow_done');
  if (RG_CONFIRM_RE.test(conv) || RG_CONFIRM_RE.test(_s(row.fullConversation))) return res('relay_confirm_repairs');
  const loc = _isObj(row.rtLocation) ? row.rtLocation : null;
  if (loc && t.createdAt != null) {
    const fixAt = _ms(loc.fixAt);
    if ((t.direction === 'return-to-yard' || t.direction === 'yard-to-yard') && loc.cls === 'AT_YARD' && fixAt != null && fixAt > t.createdAt) return res('back_at_yard');
    const arrivedAt = _ms(loc.arrivedAt);
    if (t.direction === 'to-dealer' && arrivedAt != null && arrivedAt > t.createdAt) return res('arrived_dealer');
  }
  return res(null);
}

function _hours(cfg, key, dflt) {
  const v = _isObj(cfg) ? Number(cfg[key]) : NaN;
  return Number.isFinite(v) && v >= 1 && v <= 72 ? v : dflt;
}
/** towClock({ row, towWr, now, cfg }) -> { stage, hours, tow, progress }; stage null before towNudgeHours or once done. */
function towClock(x) {
  const o = _isObj(x) ? x : {};
  const tow = towWoOf(o.towWr);
  const progress = towProgress(o);
  const out = { stage: null, hours: null, tow, progress };
  if (progress.elapsedMs == null || progress.done) return out;
  out.hours = Math.floor(progress.elapsedMs / HOUR);
  const nudge = _hours(o.cfg, 'towNudgeHours', DEFAULT_NUDGE_HOURS);
  const breach = Math.max(nudge, _hours(o.cfg, 'towBreachHours', DEFAULT_BREACH_HOURS));
  if (progress.elapsedMs >= breach * HOUR) out.stage = 'breach';
  else if (progress.elapsedMs >= nudge * HOUR) out.stage = 'nudge';
  return out;
}

/**
 * isTowLogistics(msg, { towWr, openTow, question }) -> a vendor comment on a tow WR, or tow-logistics wording
 * (ETA, driver, pickup) while the row has an open tow WR (openTow). On a non-tow WR a message the caller marks as a
 * question (question: true) is never tow logistics, so a dealer ask that mentions a tow or a pickup still counts.
 */
function isTowLogistics(msg, opts) {
  if (!_isObj(msg)) return false;
  const o = _isObj(opts) ? opts : {};
  if (o.towWr === true && msg.side === 'vendor') return true;
  if (o.towWr !== true && o.openTow !== true) return false;
  if (o.towWr !== true && o.question === true) return false;
  return TOW_LOGISTICS_RE.test(_s(msg.text));
}

module.exports = {
  DEFAULT_NUDGE_HOURS, DEFAULT_BREACH_HOURS, SITE_RE,
  towWoOf, towWrOf, hasOpenRepair, towProgress, towClock, isTowLogistics,
};
