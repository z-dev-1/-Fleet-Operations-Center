'use strict';
/**
 * autopilot/fu-timing.js — business-day math and the ETR-aware follow-up timing rule
 * (off-site follow-up design §B7.1, §B7.2). Pure: no I/O, no clock reads (every function
 * takes `now`). Day math uses local dates; holidays are not modelled.
 */

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

function _pad(n) { return String(n).padStart(2, '0'); }
function _num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }

/** YYYY-MM-DD (local) of a ms time, or null. */
function localYmd(ms) {
  const t = _num(ms);
  if (t == null) return null;
  const d = new Date(t);
  return d.getFullYear() + '-' + _pad(d.getMonth() + 1) + '-' + _pad(d.getDate());
}
/** Local midnight ms of a YYYY-MM-DD string, or null. */
function ymdMs(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return null;
  const t = new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  return Number.isFinite(t) ? t : null;
}
function _midnight(ms) { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); }
function _nextDay(ms) { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime(); }
function _isWeekday(ms) { const w = new Date(ms).getDay(); return w >= 1 && w <= 5; }
function _business(opts) { return !(opts && opts.businessDays === false); }

/** Count of Mon–Fri local dates d with date(fromMs) <= d < date(nowMs) (calendar days with businessDays false). */
function businessDaysSince(fromMs, nowMs, opts) {
  const a = _num(fromMs);
  const b = _num(nowMs);
  if (a == null || b == null) return null;
  const end = _midnight(b);
  let d = _midnight(a);
  let n = 0;
  let guard = 0;
  while (d < end && guard++ < 4000) {
    if (!_business(opts) || _isWeekday(d)) n++;
    d = _nextDay(d);
  }
  return n;
}

/** The local-midnight date reached after n business days (calendar days with businessDays false). */
function addBusinessDays(ms, n, opts) {
  const t = _num(ms);
  if (t == null) return null;
  let d = _midnight(t);
  let left = Math.max(0, Math.floor(Number(n) || 0));
  let guard = 0;
  while (left > 0 && guard++ < 4000) {
    d = _nextDay(d);
    if (!_business(opts) || _isWeekday(d)) left--;
  }
  return d;
}

/** First local midnight after fromMs at which businessDaysSince(fromMs, .) reaches n. */
function _dateCountReaches(fromMs, n, opts) {
  let d = _nextDay(_midnight(fromMs));
  for (let i = 0; i < 60; i++) {
    if (businessDaysSince(fromMs, d, opts) >= n) return d;
    d = _nextDay(d);
  }
  return d;
}

const TIMING_DEFAULTS = Object.freeze({
  staleHours: 24, farEtrCheckInDays: 2, preEtrBusinessDays: 1, stageStallBusinessDays: 5,
  commitmentGraceHours: 3, businessDays: true,
});
function _cfg(cfg) {
  const c = Object.assign({}, TIMING_DEFAULTS);
  if (cfg && typeof cfg === 'object') {
    for (const k of Object.keys(TIMING_DEFAULTS)) if (cfg[k] !== undefined && cfg[k] !== null) c[k] = cfg[k];
  }
  return c;
}

const HELD_TEMPLATES = new Set(['STATUS_CHECK', 'PARTS_UPDATE_REQUEST', 'UPDATE_REQUEST']);

/**
 * etrTiming(ctx) -> { kind: 'template', template, rule } | { kind: 'watch', reason, revisitAt, rule }
 * ctx: { etrYmd, lastDealerAt, lastAskAt, commitment, now, cfg, conflict, partsRisk, etcSlipCount,
 *        stageAsOf, contentTemplate }   (contentTemplate: rule 7 pick, UPDATE_REQUEST by default)
 */
function etrTiming(ctx) {
  const x = ctx || {};
  const cfg = _cfg(x.cfg);
  const now = _num(x.now);
  const today = localYmd(now);
  const E = /^\d{4}-\d{2}-\d{2}$/.test(String(x.etrYmd || '')) ? String(x.etrYmd) : null;
  const C = x.commitment && _num(x.commitment.dueAt) != null ? x.commitment : null;
  const grace = (Number(cfg.commitmentGraceHours) || 0) * HOUR;
  const lastDealerAt = _num(x.lastDealerAt);
  const lastAskAt = _num(x.lastAskAt);

  // Rule 2: the promised update is overdue.
  if (C && now >= C.dueAt + grace) return { kind: 'template', template: 'FOLLOW_UP', rule: 2 };
  // Resolver conflict: skip 3-8; the commitment hold does not apply.
  if (x.conflict) return { kind: 'template', template: 'CONFIRMATION_NEEDED', rule: 'conflict' };

  let cand;
  if (E && E < today) cand = { kind: 'template', template: 'UPDATE_REQUEST_REVISED', rule: 3 };
  else if (E && E <= localYmd(addBusinessDays(now, cfg.preEtrBusinessDays, cfg))) cand = { kind: 'template', template: 'ETR_CONFIRMATION', rule: 4 };
  else if (E) {
    const base = Math.max(lastDealerAt == null ? -Infinity : lastDealerAt, lastAskAt == null ? -Infinity : lastAskAt);
    const since = Number.isFinite(base) ? businessDaysSince(base, now, cfg) : Infinity;
    const stall = _num(x.stageAsOf) != null && businessDaysSince(x.stageAsOf, now, cfg) >= cfg.stageStallBusinessDays;
    const risk = !!x.partsRisk || (Number(x.etcSlipCount) || 0) > 0 || stall;
    if (since >= cfg.farEtrCheckInDays) cand = { kind: 'template', template: 'STATUS_CHECK', rule: 5 };
    else if (risk) cand = { kind: 'template', template: x.partsRisk ? 'PARTS_UPDATE_REQUEST' : 'STATUS_CHECK', rule: '5b' };
    else cand = { kind: 'watch', reason: 'FAR_ETR_QUIET', revisitAt: _dateCountReaches(base, cfg.farEtrCheckInDays, cfg), rule: 6 };
  } else if (lastDealerAt == null || now - lastDealerAt >= cfg.staleHours * HOUR) {
    cand = { kind: 'template', template: x.contentTemplate === 'PARTS_UPDATE_REQUEST' ? 'PARTS_UPDATE_REQUEST' : 'UPDATE_REQUEST', rule: 7 };
  } else {
    cand = { kind: 'watch', reason: 'DEALER_FRESH', revisitAt: lastDealerAt + cfg.staleHours * HOUR, rule: 8 };
  }

  // Rule 1: commitment hold (applied after 2-8).
  if (C && now < C.dueAt + grace) {
    const passedBefore = cand.template === 'UPDATE_REQUEST_REVISED' && _num(C.at) != null && E < localYmd(C.at);
    if (cand.kind === 'watch' || HELD_TEMPLATES.has(cand.template) || passedBefore) {
      return { kind: 'watch', reason: 'COMMITMENT_PENDING', revisitAt: C.dueAt + grace, rule: 1, held: cand.template || cand.reason };
    }
  }
  return cand;
}

module.exports = {
  HOUR, DAY, TIMING_DEFAULTS, localYmd, ymdMs, businessDaysSince, addBusinessDays, etrTiming,
};
