'use strict';
/**
 * autopilot/hve-escalation.js — PURE evaluator for the MCS High Value Estimate (HVE) escalation
 * action `mcsHveEscalation`. No store, network, relay, clock or logger: the caller injects `now` and
 * the first-seen map, and sends / writes nothing. It only decides whether one follow-up item is due.
 *
 * An estimate "waiting for approval" is the Pending Estimates overlay rule (pendingSignal, a local
 * twin of renderer/src/js/views/pending-estimates-logic.js, pinned by a parity test). There is no
 * amount threshold: every pending estimate counts, whatever the amount (0, unknown or $45,000).
 *
 *   - off-site (dealer / OEM) estimate: due on the first pass that sees it;
 *   - internal AAP estimate: due once it has waited HVE_INTERNAL_DELAY_MS (4 h, wall clock) since
 *     row.estimateSubmittedAt, or since the first time Autopilot saw it (`firstSeen`) when the WR
 *     has no submitted time (secondary / planned WRs never carry one).
 *
 * A WR that already carries the HVE AAP escalation is never escalated again, and a unit with an
 * open dealer WR that is pending or already escalated is not escalated a second time through a
 * non-dealer WR (gate DEALER_WR_COVERS).
 */
const crypto = require('crypto');
const WK = require('./wr-kind');
const followUp = require('./offsite-followup');
const OT = require('./offsite-truth');

const HOUR_MS = 3600 * 1000;
const HVE_INTERNAL_DELAY_MS = 4 * HOUR_MS;
const ACTION = 'mcsHveEscalation';
const TEMPLATE = 'MCS_HIGH_VALUE_ESTIMATE';
const PENDING_STATE = 'ESTIMATE_PENDING_APPROVAL';
// The AAP escalation value is looked up live in the renderer; these are the normalised aliases that
// mean "already escalated" (parity-tested against RG_TARGETS and the write policy key).
const HVE_ALIASES = Object.freeze(['MCS_HIGH_VALUE_ESTIMATE', 'HIGH_VALUE_ESTIMATE', 'MCS_HVE']);
const GATES = Object.freeze({
  NO_PENDING_ESTIMATE: 'NO_PENDING_ESTIMATE',
  ALREADY_ESCALATED: 'ALREADY_ESCALATED',
  DEALER_WR_COVERS: 'DEALER_WR_COVERS',
  HVE_WAITING_4H: 'HVE_WAITING_4H',
  HVE_DUE_OFFSITE: 'HVE_DUE_OFFSITE',
  HVE_DUE_INTERNAL_4H: 'HVE_DUE_INTERNAL_4H',
});
const META_PREFIX = 'fu_hve:';

const _isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const _s = (v) => (v == null ? '' : String(v));
const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');

// ── local twins of pending-estimates-logic.js (_norm, _num, _isOpen, pendingSignal) ──────────
function _norm(s) {
  return _s(s).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}
function _num(v) {
  if (v == null || v === '') return null;
  const n = typeof v === 'string' ? Number(v.replace(/[$,\s]/g, '') || NaN) : Number(v);
  return Number.isFinite(n) ? n : null;
}
function _ms(v) {
  if (v == null || v === '') return null;
  const m = typeof v === 'number' ? v : Date.parse(String(v));
  return Number.isFinite(m) ? m : null;
}
function _isOpen(w) {
  return !w.completed && !/complet|closed|cancel/i.test(_s(w.serviceState));
}

/** { pending, source: 'relay'|'aap'|'both'|null } for one WR entry (same rule as the Pending Estimates overlay). */
function pendingSignal(entry, opts) {
  const e = _isObj(entry) ? entry : {};
  const primary = !!(opts && opts.primary);
  const relay = primary && _s(e.estimateStatus) === 'submitted';
  const cost = _num(primary ? e.estimatePendingCost : e.totalCost);
  const aap = _norm(e.serviceState) === PENDING_STATE || (cost != null && cost > 0);
  let source = null;
  if (relay && aap) source = 'both';
  else if (relay) source = 'relay';
  else if (aap) source = 'aap';
  return { pending: relay || aap, source };
}

/** isHveEscalated(escalations) -> true when the AAP escalation list (text or array) holds an HVE alias. */
function isHveEscalated(escalations) {
  const parts = Array.isArray(escalations) ? escalations : _s(escalations).split(/[;,]/);
  return parts.some((p) => HVE_ALIASES.includes(_norm(p)));
}

// ── walk ───────────────────────────────────────────────────────────────────────
// Primary WR, then the planned WR, then the secondary WRs; deduped by WR id, open WRs only
// (the same walk as collectPendingEstimates).
function _openEntries(row) {
  const out = [];
  if (!_isObj(row)) return out;
  const seen = new Set();
  const entries = [{ e: row, primary: true }];
  const extra = [row._plannedWRData].concat(Array.isArray(row._secondaryWRs) ? row._secondaryWRs : []);
  for (const e of extra) if (_isObj(e)) entries.push({ e, primary: false });
  for (const { e, primary } of entries) {
    const id = _s(e.workRequestId).trim();
    if (id) {
      if (seen.has(id.toLowerCase())) continue;
      seen.add(id.toLowerCase());
    } else if (!primary) continue;
    if (!_isOpen(e)) continue;
    out.push({ e, primary, wrId: id });
  }
  return out;
}

/** candidateWrIds(row) -> the ids of the row's open WRs (the controller reads their first-seen keys). */
function candidateWrIds(row) {
  return _openEntries(row).map((x) => x.wrId).filter(Boolean);
}

/** sourceOf(row, entry, primary, canonicalUnit) -> 'offsite' | 'internal'. */
function sourceOf(row, entry, primary, canonicalUnit) {
  const r = _isObj(row) ? row : {};
  const e = _isObj(entry) ? entry : {};
  if (primary) {
    let signals = [];
    try { signals = followUp.isOffsite(r, canonicalUnit).signals; } catch (_) { signals = []; }
    const owns = !r._offsiteWrId || _s(r._offsiteWrId) === _s(r.workRequestId);
    if (signals.length > 0 && owns) return 'offsite';
    return WK.kindOf(r) === 'dealer' && owns ? 'offsite' : 'internal';
  }
  const id = _s(e.workRequestId).trim();
  if (id && _s(r._offsiteWrId).trim() === id) return 'offsite';
  return WK.kindOf(e) === 'dealer' ? 'offsite' : 'internal';
}

// ── first-seen clock (ap_meta value '<ms>|<cents|na>') ───────────────────────────
function hveMetaKey(unit, wrId) {
  return META_PREFIX + sha1(_s(unit) + '|' + _s(wrId)).slice(0, 24);
}
function formatFirstSeen(ms, cents) {
  return String(Math.round(ms)) + '|' + (cents == null ? 'na' : String(cents));
}
function parseFirstSeen(v) {
  const m = /^(\d{1,16})\|(na|\d{1,16})$/.exec(_s(v));
  return m ? { ms: Number(m[1]), sig: m[2] } : null;
}

function _amountOf(entry, primary) {
  let a = primary ? _num(entry.estimateSubmittedAmount) : null;
  if (a == null || a <= 0) a = _num(primary ? entry.estimatePendingCost : entry.totalCost);
  return a != null && a > 0 ? a : null;
}

function _vendorOf(row, entry, primary) {
  return _s(entry.dealerName || entry.subVendor || entry.vendor || (primary ? '' : row.vendor)).trim();
}
function _componentOf(row, entry, primary) {
  const src = primary ? row : entry;
  const c = [_s(src.level1).trim(), _s(src.level2).trim()].filter(Boolean).join(' / ');
  return c.slice(0, 120);
}

/**
 * evaluateHve({ row, canonicalUnit, decisivCase, episodeKey, firstSeen, now, delayMs })
 *   -> { item|null, gate, dueAt|null, pendingWrs:[{ wrId, source, anchorAt, anchorFrom }], pendingWrIds:[], seenWanted:[{ wrId, sig, ms }] }
 * `firstSeen` is { [wrId]: '<ms>|<cents|na>' } (the stored ap_meta values). Never throws on bad input.
 */
function evaluateHve(input) {
  const x = _isObj(input) ? input : {};
  const row = _isObj(x.row) ? x.row : null;
  const now = Number.isFinite(x.now) ? x.now : null;
  const none = (gate, extra) => Object.assign({ item: null, gate, dueAt: null, pendingWrs: [], pendingWrIds: [], seenWanted: [] }, extra || {});
  if (!row || now == null) return none(GATES.NO_PENDING_ESTIMATE);
  const delayMs = Number.isFinite(x.delayMs) && x.delayMs >= 0 ? x.delayMs : HVE_INTERNAL_DELAY_MS;
  const firstSeen = _isObj(x.firstSeen) ? x.firstSeen : {};
  const cu = _isObj(x.canonicalUnit) ? x.canonicalUnit : null;
  const unit = _s(row.equipmentId).trim();

  // Off-site approval truth (primary only): a pending Decisiv / dealer approval counts as pending.
  let approval = null;
  const approvalOf = () => {
    if (approval) return approval;
    try {
      approval = OT.resolveApproval({ row, decisivCase: x.decisivCase || null, now, episode: followUp.episodeOf(row) }) || { state: 'none', at: null };
    } catch (_) { approval = { state: 'none', at: null }; }
    return approval;
  };

  const all = [];   // every open WR, classified
  for (const { e, primary, wrId } of _openEntries(row)) {
    const sig = pendingSignal(e, { primary });
    const source = sourceOf(row, e, primary, cu);
    let pending = sig.pending;
    let approvalAt = null;
    if (primary && source === 'offsite') {
      const ap = approvalOf();
      if (ap.state === 'pending') { pending = true; approvalAt = _ms(ap.at); }
    }
    all.push({ e, primary, wrId, source, pending, approvalAt, escalated: isHveEscalated(e.escalations), dealerish: source === 'offsite' });
  }

  const pendings = all.filter((w) => w.pending && w.wrId);
  const pendingWrIds = pendings.map((w) => w.wrId);
  if (!pendings.length) return none(GATES.NO_PENDING_ESTIMATE);
  const open = pendings.filter((w) => !w.escalated);
  if (!open.length) return none(GATES.ALREADY_ESCALATED, { pendingWrIds });

  // One escalation per unit: a non-dealer estimate is covered by an open dealer WR that is
  // itself pending or already carries the HVE escalation.
  const dealerCovers = all.some((w) => w.dealerish && w.wrId && (w.escalated || w.pending));
  const cands = open.filter((w) => w.dealerish || !dealerCovers);
  if (!cands.length) return none(GATES.DEALER_WR_COVERS, { pendingWrIds });

  const seenWanted = [];
  const pendingWrs = [];
  for (const w of cands) {
    const amount = _amountOf(w.e, w.primary);
    const cents = amount == null ? null : Math.round(amount * 100);
    const sigStr = cents == null ? 'na' : String(cents);
    let anchor = null;
    let anchorFrom = 'first_seen';
    let token = '';
    const submitted = w.primary ? _ms(w.e.estimateSubmittedAt) : null;
    if (submitted != null) { anchor = submitted; anchorFrom = 'estimate'; token = _s(w.e.estimateSubmittedAt); }
    else if (w.primary && w.source === 'offsite' && w.approvalAt != null) { anchor = w.approvalAt; anchorFrom = 'approval'; token = 'approval:' + w.approvalAt; }
    else {
      const seen = parseFirstSeen(firstSeen[w.wrId]);
      if (seen && seen.sig === sigStr) anchor = seen.ms;
      else { anchor = now; seenWanted.push({ wrId: w.wrId, sig: sigStr, ms: now }); }
      token = 'first_seen:' + anchor;
    }
    if (anchor > now) anchor = now;   // clock skew: a future anchor counts as now
    const dueAt = w.source === 'offsite' ? anchor : anchor + delayMs;
    Object.assign(w, { amount, cents, anchor, anchorFrom, dueAt, token });
    pendingWrs.push({ wrId: w.wrId, source: w.source, anchorAt: anchor, anchorFrom });
  }

  const due = cands.filter((w) => now >= w.dueAt)
    .sort((a, b) => (a.source === b.source ? 0 : (a.source === 'offsite' ? -1 : 1)) || a.anchor - b.anchor || (a.wrId < b.wrId ? -1 : a.wrId > b.wrId ? 1 : 0));
  if (!due.length) {
    return { item: null, gate: GATES.HVE_WAITING_4H, dueAt: Math.min(...cands.map((w) => w.dueAt)), pendingWrs, pendingWrIds, seenWanted };
  }

  const w = due[0];
  const offsite = w.source === 'offsite';
  const others = pendingWrs.filter((p) => p.wrId !== w.wrId).map((p) => 'also pending: ' + p.wrId);
  const refUrls = w.primary ? followUp._ownedOffsiteUrls(row) : [];
  let downtimeDays = null;
  try { downtimeDays = followUp.downtimeDaysOf(row, now); } catch (_) { downtimeDays = null; }
  const gate = offsite ? GATES.HVE_DUE_OFFSITE : GATES.HVE_DUE_INTERNAL_4H;
  const item = {
    action: ACTION,
    template: TEMPLATE,
    asks: [],
    confirmAsks: [],
    facts: {
      unit, wrId: w.wrId, source: w.source, amount: w.amount, anchorAt: w.anchor, anchorFrom: w.anchorFrom, dueAt: w.dueAt,
      vendor: _vendorOf(row, w.e, w.primary), component: _componentOf(row, w.e, w.primary), downtimeDays,
      serviceUrl: _s(w.e._relayUrl || (w.primary ? row._relayUrl : '')).trim() || null,
      refUrl: refUrls.length ? refUrls[0] : null,
    },
    internal: {},
    ref: { refMode: 'escalation', wrId: w.wrId, aaid: _s(row.aaid).trim() || null },
    repeat: null,
    commitment: null,
    escalate: true,
    escalateReason: offsite ? 'offsite_pending' : 'internal_pending_4h',
    why: [offsite ? 'off-site estimate waiting for approval' : 'AAP estimate not approved for 4 h'].concat(others),
    gate,
    fingerprint: sha1([_s(x.episodeKey), ACTION, w.wrId, (w.cents == null ? 'na' : w.cents) + '|' + w.token].join('|')),
  };
  return { item, gate, dueAt: w.dueAt, pendingWrs, pendingWrIds, seenWanted };
}

module.exports = {
  evaluateHve, isPendingWr: (entry, opts) => pendingSignal(entry, opts).pending, pendingSignal, sourceOf, isHveEscalated,
  candidateWrIds, hveMetaKey, parseFirstSeen, formatFirstSeen,
  HVE_INTERNAL_DELAY_MS, HVE_ALIASES, GATES, ACTION, TEMPLATE, META_PREFIX,
};
