'use strict';
/**
 * autopilot/offsite-followup.js — the per-unit follow-up evaluation (off-site follow-up design
 * §B5; mandatory fixes MF-3, MF-8, MF-9). Pure: no I/O, no clock reads, no AI.
 *
 * evaluate(input) decides, for one down unit, what (if anything) to stage: an Offsite Update
 * Relay comment, a dealer template (routeOf: Decisiv reply, DTNA, a Relay Garage WR comment, or
 * proposal text only when the unit has no Relay Garage work order),
 * a dealer question for the user's private channel, or an internal repair-complete flag. Gates
 * G1-G9 run in order. The input is exactly { row, canonicalUnit, decisivCase, dtnaCase, ledger,
 * commitments, partsEtas, caseReasons, aiVendorFollowUp, now, cfg }; follow-up item rows are
 * never an input, so a staged item can never close itself.
 */

const OT = require('./offsite-truth');
const L = require('./fu-ledger');
const T = require('./fu-timing');
const CM = require('./fu-commitments');
const A = require('./fu-asks');
const CE = require('./completion-evidence');
const WK = require('./wr-kind');
const TOW = require('./tow');
const ARR = require('./arrival');
const OOS = require('./out-of-scope');
const DT = require('./dealer-trigger');

const DAY = T.DAY;
const HOUR = T.HOUR;

const GATES = Object.freeze({
  NOT_OFFSITE: 'NOT_OFFSITE', NO_EPISODE_EVIDENCE: 'NO_EPISODE_EVIDENCE', WE_OWE_REPLY: 'WE_OWE_REPLY',
  WE_OWE_DECISION: 'WE_OWE_DECISION', WE_OWE_APPROVAL: 'WE_OWE_APPROVAL', REPAIR_COMPLETE: 'REPAIR_COMPLETE',
  RECORD_READY_UNVERIFIED: 'RECORD_READY_UNVERIFIED', NO_REPLY_REF: 'NO_REPLY_REF', DEALER_FRESH: 'DEALER_FRESH',
  FAR_ETR_QUIET: 'FAR_ETR_QUIET', COMMITMENT_PENDING: 'COMMITMENT_PENDING', DUPLICATE_PENDING: 'DUPLICATE_PENDING',
  DISMISSED: 'DISMISSED', ANSWERED: 'ANSWERED', OUR_NOTE_COOLDOWN: 'OUR_NOTE_COOLDOWN', NOTHING_DUE: 'NOTHING_DUE',
  NO_NEW_OFFSITE_FACTS: 'NO_NEW_OFFSITE_FACTS', RELAY_CURRENT: 'RELAY_CURRENT', AWAITING_TOW: 'AWAITING_TOW',
  TOW_WO: 'TOW_WO', OUT_OF_SCOPE_1P: 'OUT_OF_SCOPE_1P',
});
const INTERNAL_FACT_KEYS = Object.freeze([
  'serviceUrl', 'decisivUrl', 'aapExpectedCompletedAt', 'destinationName', 'destinationCity', 'destinationState',
  'towHint', 'signals', 'lifecycleState', 'priorWrs',
]);
const DEFAULTS = Object.freeze({
  scope: 'offsite', staleHours: 24, farEtrCheckInDays: 2, stageStallBusinessDays: 5, preEtrBusinessDays: 1,
  businessDays: true, commitmentGraceHours: 3, escalateNoUpdateDays: 3, escalateOnCallAttempts: true,
  ourAskCooldownHours: 48, closeThresholdHours: 4, maxAsks: 3,
  towNudgeHours: TOW.DEFAULT_NUDGE_HOURS, towBreachHours: TOW.DEFAULT_BREACH_HOURS,
});
const PART_RE = /^[A-Z0-9][A-Z0-9_+./-]{0,39}$/i;

function _s(v) { return typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : ''); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _first(...vs) { for (const v of vs) { const s = _s(v).trim(); if (s) return s; } return null; }
function _cfg(cfg) {
  const src = _isObj(cfg) && _isObj(cfg.followUp) ? cfg.followUp : (_isObj(cfg) ? cfg : {});
  const out = Object.assign({}, DEFAULTS);
  for (const k of Object.keys(src)) if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
  return out;
}

// ── Predicate, reply ref, case number ──────────────────────────────────────
function _towRefs(row) {
  const t = row.towRefs;
  return Array.isArray(t) ? t.length > 0 : !!_s(t).trim();
}
/** isOffsite(row, canonicalUnit) -> { offsite, signals, towHint } (FR-1). */
function isOffsite(row, canonicalUnit) {
  const r = _isObj(row) ? row : {};
  const cu = _isObj(canonicalUnit) ? canonicalUnit : {};
  const signals = [];
  if (['offsiteShopEventUrl', 'savedOffsiteUrl', 'asistSrUrl'].some((k) => _s(r[k]).trim())) signals.push('url');
  if (r.lifecycleReason === 'Offsite Shop Repair') signals.push('reason');
  if (cu.location === 'offsite') signals.push('canonical_offsite');
  const tow = _towRefs(r);
  const dealerWr = !!_s(r.dealerName).trim() && (!r._offsiteWrId || r._offsiteWrId === r.workRequestId);
  if (cu.location === 'in_transit' && tow && dealerWr) signals.push('tow_to_dealer');
  const towHint = (cu.location === 'in_transit' || tow) && !signals.includes('tow_to_dealer');
  return { offsite: /unavail/i.test(_s(r.lifecycleState)) && signals.length > 0, signals, towHint };
}

const REPLY_HOST_RE = /^(?:volvopg\.asist|pssmfleet|paccarpg)\.decisiv\.net$/i;
/** replyRefOf(row) -> { estimateId, srUrl } for the current WR's Decisiv estimate URL, else null. */
function replyRefOf(row) {
  const r = _isObj(row) ? row : {};
  for (const k of ['asistSrUrl', 'offsiteShopEventUrl', 'savedOffsiteUrl']) {
    let u;
    try { u = new URL(String(r[k] || '')); } catch (_) { continue; }
    const m = /^\/fleet\/estimates\/(\d{1,15})(?:\/|$)/.exec(u.pathname);
    if (u.protocol === 'https:' && REPLY_HOST_RE.test(u.host) && m && (!r._offsiteWrId || r._offsiteWrId === r.workRequestId)) {
      return { estimateId: m[1], srUrl: 'https://' + u.host.toLowerCase() + '/fleet/estimates/' + m[1] };
    }
  }
  return null;
}

/** caseNumberOf(row, { episode }) -> the Decisiv case number for the dealer REF, or null. */
function caseNumberOf(row, opts) {
  const r = _isObj(row) ? row : {};
  const ref = replyRefOf(r);
  const id = _s(r.decisivCaseId).trim();
  if (/^\d{7,9}$/.test(id) && (!ref || id !== ref.estimateId)) return id;
  const start = opts && opts.episode && Number.isFinite(opts.episode.startMs) ? opts.episode.startMs : null;
  let best = null;
  for (const n of L.parseNotes(r)) {
    if (n.episode === 'prior' || (start != null && n.at < start - 3 * DAY)) continue;
    const m = /Case #(\d{7,9})/.exec(n.text);
    if (m && (!ref || m[1] !== ref.estimateId)) best = m[1];
  }
  return best;
}

// MF-9: local pure copy of the writes-layer DTNA ownership rule (relay-action-draft.js lines 180-195).
function _ownedOffsiteUrls(r) {
  if (r._offsiteWrId && r.workRequestId && String(r._offsiteWrId) !== String(r.workRequestId)) return [];
  return [r.offsiteShopEventUrl, r.savedOffsiteUrl, r.asistSrUrl].map((v) => _s(v).trim()).filter(Boolean);
}
const _DTNA_CASE_URL_RE = /^https:\/\/dtna\.my\.site\.com\/Servicetracker\/s\/case\/(500[A-Za-z0-9]{15})/;
function _ownedDtnaCaseNumber(r) {
  const no = _s(r.dtnaCaseNumber).trim();
  if (!no) return null;
  return _ownedOffsiteUrls(r).some((u) => _DTNA_CASE_URL_RE.test(u) && !/[\s"'<>]/.test(u)) ? no : null;
}
/** dtnaRefOf(row) -> { caseId, caseNumber } for the current WR's owned DTNA case URL, else null. */
function dtnaRefOf(row) {
  const r = _isObj(row) ? row : {};
  for (const u of _ownedOffsiteUrls(r)) {
    if (/[\s"'<>]/.test(u)) continue;
    const m = _DTNA_CASE_URL_RE.exec(u);
    if (!m) continue;
    const no = _ownedDtnaCaseNumber(r);
    return { caseId: m[1], caseNumber: no && /^\d{1,12}$/.test(no) ? no : null };
  }
  return null;
}
function _ownedDecisivUrl(r) {
  for (const u of _ownedOffsiteUrls(r)) {
    if (/[\s"'<>]/.test(u)) continue;
    try {
      const parsed = new URL(u);
      if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase().endsWith('.decisiv.net')) return u;
    } catch (_) { /* not a URL */ }
  }
  return null;
}

// ── Route (autopilot defects item 2, user decision 3) ──────────────────────
const ROUTE_ACTION = Object.freeze({ decisiv: 'updateRequest', dtna: 'dtnaUpdateRequest', relay: 'updateRequestRelay', proposal: 'proposalText' });
const ROUTE_REF_MODE = Object.freeze({ decisiv: 'dealer', dtna: 'dtna', relay: 'relay', proposal: 'proposal' });
/**
 * routeOf(row, { ref, dtnaOn, dtnaWhy }) -> { route, vendorSync, why[] }. First match wins:
 * a Decisiv reply ref -> 'decisiv'; a usable DTNA ref -> 'dtna'; any Relay Garage work order ->
 * 'relay' whatever the vendor integration (integration only sets vendorSync: 'vendor_system' when
 * the comment also reaches the vendor's own system, else 'rg_only'); no work order -> 'proposal'.
 */
function routeOf(row, opts) {
  const r = _isObj(row) ? row : {};
  const o = _isObj(opts) ? opts : {};
  if (o.ref) return { route: 'decisiv', vendorSync: null, why: [] };
  if (o.dtnaOn) return { route: 'dtna', vendorSync: null, why: [] };
  const why = o.dtnaWhy ? [o.dtnaWhy] : [];
  if (_s(r.workRequestId).trim()) {
    const integ = WK.integrationOf(r);
    if (integ === 'unknown') why.push('vendor integration unknown');
    return { route: 'relay', vendorSync: integ === 'integrated' ? 'vendor_system' : 'rg_only', why };
  }
  why.push('no Relay Garage work order');
  return { route: 'proposal', vendorSync: null, why };
}

// ── Follow-up episode key (autopilot defects item 5) ──────────────────────
/** legacyKeyOf(row) -> the pre-journey key: workRequestId + ':' + the reply-ref estimate id (or 'none'). */
function legacyKeyOf(row) {
  const r = _isObj(row) ? row : {};
  const ref = replyRefOf(r);
  return _s(r.workRequestId) + ':' + (ref ? ref.estimateId : 'none');
}
/**
 * journeyKeyOf(row) -> 'J:' + row.journey.id (one key per downtime episode, whatever WR is primary) when the row
 * carries a journey; otherwise the legacy key. The controller and evaluate both use this, so they cannot drift.
 */
function journeyKeyOf(row) {
  const r = _isObj(row) ? row : {};
  const id = _isObj(r.journey) ? _s(r.journey.id).trim() : '';
  return id ? 'J:' + id : legacyKeyOf(r);
}
/**
 * legacyKeysOf(row) -> ['<wrId>:*', ...] for the row's WR and every journey member (the WR-based keys follow-up
 * rows, ledger rows and commitments were written under before the journey key); [] without a journey.
 */
function legacyKeysOf(row) {
  const r = _isObj(row) ? row : {};
  if (!_isObj(r.journey) || !_s(r.journey.id).trim()) return [];
  const ids = [_s(r.workRequestId).trim()].concat((Array.isArray(r.journey.members) ? r.journey.members : []).map((m) => (_isObj(m) ? _s(m.wrId).trim() : '')));
  return [...new Set(ids.filter(Boolean))].map((id) => id + ':*');
}

// ── Episode (MF-8) ─────────────────────────────────────────────────────────
function episodeOf(row) {
  const r = _isObj(row) ? row : {};
  const created = Date.parse(_s(r.created));
  if (Number.isFinite(created)) return { startMs: created, from: 'created' };
  const cands = [];
  const since = _ms(r.offsiteStageSince);
  if (since != null) cands.push(since);
  const rf = _isObj(r.relayFacts) ? r.relayFacts : null;
  if (rf && Array.isArray(rf.events) && (!r.relayFactsWr || !r.workRequestId || r.relayFactsWr === r.workRequestId)) {
    for (const e of rf.events) { const t = _isObj(e) ? _ms(e.at) : null; if (t != null) cands.push(t); }
  }
  return cands.length ? { startMs: Math.min(...cands), from: 'evidence' } : { startMs: null, from: null };
}
function downtimeDaysOf(row, now) {
  const created = Date.parse(_s(row.created));
  if (Number.isFinite(created) && now >= created) return Math.floor((now - created) / DAY);
  const m = /(\d+)\s*d/i.exec(_s(row.workDuration));
  return m ? Number(m[1]) : null;
}

// ── Facts block (§B5.3) ────────────────────────────────────────────────────
function _ids(row, kind, F) {
  const out = [];
  for (const f of OT.allFacts(row)) {
    if (f.kind !== kind || !(F.offsiteF(f) || F.relayCommentF(f) || F.relayStructF(f))) continue;
    const v = _s(f.value).trim().toUpperCase();
    if (v && PART_RE.test(v) && !out.includes(v)) out.push(v);
  }
  return out.slice(0, 3);
}
function _newestAt(row, kind, F) {
  let best = null;
  for (const f of OT.allFacts(row)) {
    if (f.kind !== kind || !(F.offsiteF(f) || F.relayCommentF(f) || F.relayStructF(f))) continue;
    const t = _ms(f.at);
    if (t != null && (best == null || t > best)) best = t;
  }
  return best;
}
function _ymd(v) { const m = /^(\d{4}-\d{2}-\d{2})/.exec(_s(v)); return m ? m[1] : null; }

function buildFacts(ctx) {
  const { row, dc, resolver, approval, ref, caseNo, now, partsEta, F } = ctx;
  const dtna = _isObj(ctx.dtnaCase) ? ctx.dtnaCase : null;
  const fields = resolver.fields;
  const stage = fields.stage.value;
  const etr = fields.etr.value;
  const lastDealerUpdateAt = Math.max(resolver.lastOffsiteAt || 0, resolver.lastRelayClaimAt || 0) || null;
  const roRaw = _first(row.vendorWorkOrderId, row.dealerRo, row.decisivRoNumber, dc.roNumber, dtna ? dtna.repairOrderNo : null);
  const estimateId = ref ? ref.estimateId : null;
  const facts = {
    unit: _first(row.equipmentId),
    component: _first(row.savedPrimaryComponent, row.level1, row.serviceCategory),
    dealerName: _first(row.dealerName, dc.dealerShortName, row.vendor),
    dealerCity: _first(row.dealerCity, dc.dealerCity),
    dealerState: _first(row.dealerState, dc.dealerState),
    estimateId,
    caseNo,
    ro: roRaw && roRaw !== caseNo && roRaw !== estimateId ? roRaw : null,
    stage,
    stageLabel: stage ? OT.STAGE_LABEL[stage] : null,
    stageDetail: _first(row.offsiteStageDetail) ? _first(row.offsiteStageDetail).slice(0, 120) : null,
    stageAsOf: fields.stage.at,
    stageSource: fields.stage.source,
    etr,
    etrMissed: !!(etr && etr < T.localYmd(now)),
    partsStatus: fields.parts.conflict ? 'unconfirmed' : fields.parts.value,
    partsAsOf: fields.parts.at,
    partNumbers: _ids(row, 'part', F),
    orderNumbers: _ids(row, 'order', F),
    partsEta: partsEta ? partsEta.ymd : null,
    pmDue: _ymd(row.pmDue),
    dotDue: _ymd(row.dotDue),
    lastDealerUpdateAt,
    callAttempts: Number(row.dealerCallAttempts) || 0,
    etcSlipCount: Number(row.etcSlipCount) || 0,
    refUrl: ref ? ref.srUrl : _ownedDecisivUrl(row),
    dtnaCaseNo: _ownedDtnaCaseNumber(row) || (dtna ? _first(dtna.caseNumber) : null),
    hasEstimate: approval.state !== 'none' || OT.allFacts(row).some((f) => f.kind === 'estimate' && F.current(f)),
    partsArrivedAt: fields.parts.value === 'arrived' && fields.parts.at != null ? T.localYmd(fields.parts.at) : null,
    partsDelay: /parts\s*delay/i.test(_s(row.lifecycleReason)),
    pmAddedToRo: row.pmAddedToRo === true,
  };
  const dd = downtimeDaysOf(row, now);
  if (dd != null) facts.downtimeDays = dd;
  if (facts.dtnaCaseNo && !/^\d{1,12}$/.test(facts.dtnaCaseNo)) facts.dtnaCaseNo = null;
  return facts;
}
function internalFactsOf(row, pred) {
  return {
    serviceUrl: _first(row.serviceUrl), decisivUrl: _first(row.asistSrUrl, row.offsiteShopEventUrl, row.savedOffsiteUrl),
    aapExpectedCompletedAt: _first(row.aapExpectedCompletedAt), destinationName: _first(row.destinationName),
    destinationCity: _first(row.destinationCity), destinationState: _first(row.destinationState),
    towHint: pred.towHint, signals: pred.signals.slice(), lifecycleState: _first(row.lifecycleState),
    priorWrs: priorWrsOf(row),
  };
}
/**
 * priorWrsOf(row) -> the retired WRs of the row's journey (autopilot defects item 10), oldest first. Internal context
 * only: it is never a fact, never printed in a vendor-facing template, and no item targets one of these WRs.
 */
function priorWrsOf(row) {
  const j = _isObj(row.journey) && Array.isArray(row.journey.members) ? row.journey : null;
  if (!j) return [];
  const cur = _s(row.workRequestId).trim();
  return j.members.filter((m) => _isObj(m) && m.retiredAt && _s(m.wrId).trim() && _s(m.wrId).trim() !== cur)
    .map((m) => ({
      wrId: _s(m.wrId).trim(), vendor: _first(m.vendor), kind: _first(m.kind), status: _first(m.status), completedAt: _first(m.completedAt),
      flags: _isObj(m.digest) && Array.isArray(m.digest.flags) ? m.digest.flags.slice() : [],
      linkBasis: _isObj(m.link) ? _first(m.link.basis) : null,
    }))
    .sort((a, b) => (_ms(a.completedAt) || 0) - (_ms(b.completedAt) || 0));
}

// ── Questions to us (§B5.6) and canonical triggers ─────────────────────────
function _questionTrigger(row, cu, dc, episode, now, dtnaMsgs) {
  const start = Number.isFinite(episode.startMs) ? episode.startMs : null;
  const notes = L.parseNotes(row).filter((n) => n.episode !== 'prior' && !(start != null && n.at < start - 3 * DAY) && n.at <= now + DAY)
    .concat(Array.isArray(dtnaMsgs) ? dtnaMsgs : []).sort((a, b) => a.at - b.at);
  const off = notes.filter((n) => n.side === 'dealer' || n.side === 'oem');
  const ours = notes.filter((n) => n.side === 'amazon');
  const newestOff = off.length ? off[off.length - 1] : null;
  const newestOurs = ours.length ? ours[ours.length - 1].at : null;
  if (newestOff && (newestOurs == null || newestOff.at > newestOurs)
    && L.isQuestionToUs(newestOff, [row.dealerName, dc.dealerShortName])) {
    return { trigger: null, noteAt: newestOff.at, noteSha: L.sha1(newestOff.text), side: newestOff.side };
  }
  // Relay: only a verified external vendor comment (not Internal Only, not RelayGarage, not tow logistics) counts.
  const relay = L.relayMessages(row, { now, episode });
  const ext = relay.filter(L.isExternalVendorMsg);
  // Only our vendor-visible Relay comments answer the vendor; an Internal Only note of ours does not.
  const relayOurs = relay.filter((m) => m.side === 'amazon' && m.internal === false);
  const lastOursAt = Math.max(newestOurs || 0, relayOurs.length ? relayOurs[relayOurs.length - 1].at : 0) || null;
  const newestExt = ext.length ? ext[ext.length - 1] : null;
  const vendorName = _first(row.vendor);
  const extEntry = newestExt ? { side: 'dealer', text: newestExt.text, location: newestExt.author } : null;
  // The author is matched against the dealer names and, separately, the vendor name.
  if (newestExt && (lastOursAt == null || newestExt.at > lastOursAt)
    && (L.isQuestionToUs(extEntry, [row.dealerName, dc.dealerShortName]) || L.isQuestionToUs(extEntry, [vendorName]))) {
    return { trigger: null, noteAt: newestExt.at, noteSha: L.sha1(newestExt.text), side: 'vendor', askedBy: vendorName || _first(newestExt.author) };
  }
  let trigger = null;
  const awaiting = cu.awaitingReply;
  if (cu.decisionRequired === true) trigger = 'decision_required';
  else if (cu.nextActionType === 'reply_to_vendor') trigger = 'reply_to_vendor';
  else if ((Array.isArray(awaiting) && awaiting.length) || (typeof awaiting === 'string' && awaiting.trim())) trigger = 'awaiting_reply';
  if (!trigger) return null;
  // Canonical-only: no external message newer than our last message backs the trigger.
  const newestAny = newestExt && (!newestOff || newestExt.at > newestOff.at) ? newestExt : newestOff;
  const backed = !!newestAny && (lastOursAt == null || newestAny.at > lastOursAt);
  return {
    trigger, noteAt: newestOff ? newestOff.at : 0, noteSha: L.sha1('canonical|' + trigger),
    side: backed ? (newestAny === newestExt ? 'vendor' : newestAny.side) : 'internal', canonicalOnly: !backed,
    askedBy: backed && newestAny === newestExt ? vendorName || _first(newestExt.author) : null,
  };
}

function _hasEpisodeEvidence(row, resolver, F, episode, dc, dtnaMsgs) {
  const start = Number.isFinite(episode.startMs) ? episode.startMs : null;
  for (const f of OT.allFacts(row)) if (F.offsiteF(f) && _ms(f.at) != null) return true;
  if ((Array.isArray(dtnaMsgs) ? dtnaMsgs : []).some((m) => m.side === 'dealer' || m.side === 'oem')) return true;
  const ev = _isObj(row.offsiteFacts) && Array.isArray(row.offsiteFacts.events) ? row.offsiteFacts.events : [];
  if (ev.some((e) => _isObj(e) && (e.side === 'dealer' || e.side === 'oem') && _ms(e.at) != null && F.current(e))) return true;
  const since = _ms(row.offsiteStageSince);
  if (since != null && (start == null || since >= start - 3 * DAY)) return true;
  const dcs = _ms(dc.stageSince);
  if (dcs != null && (start == null || dcs >= start - 3 * DAY)) return true;
  return resolver.lastRelayClaimAt != null;
}
function _recordReady(caseReasons) {
  return (Array.isArray(caseReasons) ? caseReasons : []).some((r) => r === 'RECORD_READY_FOR_PICKUP'
    || (_isObj(r) && (r.recordRepairPhase === 'ready_for_pickup' || r.repair_phase === 'ready_for_pickup')));
}

function _md(ms) { const d = new Date(ms); return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0'); }
function _commitmentsOf(list) {
  return (Array.isArray(list) ? list : []).filter(_isObj).map((c) => ({
    side: c.side, source: c.source, at: _ms(c.at), dueAt: _ms(c.dueAt != null ? c.dueAt : c.due_at), kind: c.kind,
    via: c.via, msgKey: c.msgKey || c.msg_key || null,
  })).filter((c) => c.at != null);
}

function _mdHm(ms) {
  const d = new Date(ms);
  const h = d.getHours();
  return _md(ms) + ' ' + (h % 12 || 12) + ':' + String(d.getMinutes()).padStart(2, '0') + (h < 12 ? ' AM' : ' PM');
}
/**
 * towCheckItems({ row, now, cfg, episodeKey, internal }) -> [] | [towCheck item] (item 6 tow clock). From
 * towNudgeHours without pickup / completion: an internal card. From towBreachHours: the same row escalates
 * (tow_overdue) with a vendor-visible Relay Garage comment on the tow WR (routeOf on the tow WR).
 */
function towCheckItems(t) {
  const row = t.row;
  const pick = TOW.towWrOf(row);
  if (!pick) return [];
  const w = pick.wr;
  const clk = TOW.towClock({ row, towWr: w, now: t.now, cfg: t.cfg });
  if (!clk.stage) return [];
  const towId = _s(w.workRequestId).trim();
  const breach = clk.stage === 'breach';
  const facts = {
    unit: _first(row.equipmentId), towWrId: towId, towVendor: _first(w.vendor), towFrom: _first(clk.tow.from), towTo: _first(clk.tow.to),
    towDirection: clk.tow.direction, towCreatedAt: clk.tow.createdAt, towHours: clk.hours, towStage: clk.stage,
  };
  const dd = downtimeDaysOf(row, t.now);
  if (dd != null) facts.downtimeDays = dd;
  const why = ['tow WR created ' + _mdHm(clk.tow.createdAt) + ', ' + clk.hours + ' h ago, no pickup/completion seen'];
  let ref;
  if (breach) {
    // A tow WR is a Relay Garage WR, so routeOf gives relay; integration only sets vendorSync.
    const rt = routeOf(w, {});
    ref = { refMode: ROUTE_REF_MODE[rt.route], wrId: towId, vendorSync: rt.vendorSync, vendor: _first(w.vendor) };
    for (const y of rt.why) why.push(y);
    if (rt.route === 'relay' && rt.vendorSync !== 'vendor_system') why.push('tow vendor not integrated: also call the tow provider');
  } else {
    ref = { refMode: 'internal', wrId: towId, vendor: _first(w.vendor) };
  }
  return [{
    action: 'towCheck', template: 'TOW_CHECK', asks: breach ? [{ key: 'CURRENT_STATUS', text: 'PLEASE CONFIRM TOW ETA / PICKUP STATUS' }] : [],
    confirmAsks: [], facts, internal: t.internal, ref, repeat: null, commitment: null,
    escalate: breach, escalateReason: breach ? 'tow_overdue' : null, why,
    fingerprint: L.sha1(t.episodeKey + '|towCheck|' + towId + '|' + clk.stage),
  }];
}

/** The AAP WR link of a WR id, built from the row's own serviceUrl (…/service/<primary id>); null when there is none. */
function _serviceUrlOf(row, wrId) {
  const u = _first(row.serviceUrl);
  if (!u) return null;
  if (_s(row.workRequestId).trim() === wrId) return u;
  return /\/service\/[^/?#\s]+$/.test(u) ? u.replace(/[^/?#\s]+$/, encodeURIComponent(wrId)) : null;
}
/**
 * mcsBuddyItems({ row, oos, now, internal, stampFp }) -> [mcsBuddyEscalation item] (autopilot defects item 9). An
 * internal card that the user sends to the MCS Buddy (template MCS_OUT_OF_SCOPE, Slack text, never a vendor post).
 * Fingerprint journeyKey|oos|<wrId>: at most one per 1P WR.
 */
function mcsBuddyItems(t) {
  const { row, oos } = t;
  const ownDtna = _ownedDtnaCaseNumber(row);
  const facts = {
    unit: _first(row.equipmentId), vendor: oos.vendor || null, wrId: oos.wrId, signals: oos.signals.slice(), quote: oos.quote || null,
    outOfScopeAt: oos.at, ro: oos.wrId === _s(row.workRequestId).trim() ? _first(row.vendorWorkOrderId) : (oos.ro || null),
    serviceUrl: _serviceUrlOf(row, oos.wrId), refUrl: _ownedDecisivUrl(row),
    dtnaCaseNo: ownDtna && /^\d{1,12}$/.test(ownDtna) ? ownDtna : null, domicile: _first(row.domicileSite),
  };
  const dd = downtimeDaysOf(row, t.now);
  if (dd != null) facts.downtimeDays = dd;
  const why = ['1P out of scope: ' + oos.signals.join(', ')];
  if (!oos.open) why.push('1P WR closed; no dealer work request in the journey yet');
  const spec = {
    action: 'mcsBuddyEscalation', template: 'MCS_OUT_OF_SCOPE', asks: [], confirmAsks: [], facts, internal: t.internal,
    ref: { refMode: 'internal', wrId: oos.wrId, vendor: oos.vendor || null }, repeat: null, commitment: null,
    escalate: false, escalateReason: null, why,
  };
  t.stampFp(spec, (k) => L.sha1(k + '|oos|' + oos.wrId));
  return [spec];
}

/**
 * dealerTriggerItems({ row, tr, now, internal, stampFp }) -> [mcsBuddyEscalation item] for a Cancelled / Vendor rejected /
 * Cannot Complete (out of scope) WR read from the status or the notes (TASK REQUIRED ADDITION 9, FINDING 9b). The WR is the
 * one that carries the trigger, never an unrelated PLANNED PM WR. Same fingerprint form as mcsBuddyItems (journeyKey|oos|<wrId>),
 * so one ticket per unit per trigger episode and no re-fire on the next sync.
 */
function dealerTriggerItems(t) {
  const { row, tr } = t;
  const tw = DT.ticketWrOf(row, _isObj(row.journey) ? row.journey : null, tr);
  const wrId = tw.wrId || tr.wrId || '';
  const facts = {
    unit: _first(row.equipmentId), vendor: tw.vendor || tr.vendor || null, wrId, signals: tr.signals.slice(), quote: tr.quote || null,
    outOfScopeAt: tr.at, ro: tw.ro || tr.ro || null, serviceUrl: tw.serviceUrl || _serviceUrlOf(row, wrId), refUrl: _ownedDecisivUrl(row),
    dtnaCaseNo: null, domicile: _first(row.domicileSite), trigger: tr.kind, triggerSource: tr.source, namedDealerHint: tr.namedDealerHint || null,
  };
  const ownDtna = _ownedDtnaCaseNumber(row);
  if (ownDtna && /^\d{1,12}$/.test(ownDtna)) facts.dtnaCaseNo = ownDtna;
  const dd = downtimeDaysOf(row, t.now);
  if (dd != null) facts.downtimeDays = dd;
  const spec = {
    action: 'mcsBuddyEscalation', template: 'MCS_OUT_OF_SCOPE', asks: [], confirmAsks: [], facts, internal: t.internal,
    ref: { refMode: 'internal', wrId, vendor: facts.vendor }, repeat: null, commitment: null,
    escalate: false, escalateReason: null, why: ['dealer ticket trigger: ' + tr.kind + ' (' + tr.source + ')'],
  };
  t.stampFp(spec, (k) => L.sha1(k + '|oos|' + wrId));
  return [spec];
}

/** evaluate(input) -> Evaluation (§B5). */
function evaluate(input) {
  const x = _isObj(input) ? input : {};
  const row = _isObj(x.row) ? x.row : {};
  const cu = _isObj(x.canonicalUnit) ? x.canonicalUnit : {};
  const dc = _isObj(x.decisivCase) && x.decisivCase.ok !== false ? x.decisivCase : {};
  const now = Number.isFinite(x.now) ? x.now : Date.now();
  const cfg = _cfg(x.cfg);
  const pred = isOffsite(row, cu);
  const ref = replyRefOf(row);
  const episodeKey = journeyKeyOf(row);
  // Ledger rows written under the WR-based keys of this journey still count (item 5 transition safety).
  const ledgerKeys = [episodeKey].concat(legacyKeysOf(row));
  // The concrete pre-journey keys ('<wrId>:<estimate|none>') of the journey's WRs. A card also carries the
  // fingerprints it had under them (legacyFingerprints), so the controller keeps a card staged before the
  // journey-key switch instead of closing it as 'changed' and staging a new row.
  const priorKeys = legacyKeysOf(row).map((k) => k.slice(0, -1) + (ref ? ref.estimateId : 'none'));
  const stampFp = (spec, fn) => {
    spec.fingerprint = fn(episodeKey);
    if (priorKeys.length) spec.legacyFingerprints = priorKeys.map(fn);
    return spec;
  };
  // DTNA-only unit: an owned DTNA case whose pulled cache entry has a repair order (the
  // Post to DTNA path needs it) gets a dealer item; otherwise routeOf falls through to the Relay WR.
  const dtnaRef = ref ? null : dtnaRefOf(row);
  const dtnaEntry = _isObj(x.dtnaCase) ? x.dtnaCase : null;
  let dtnaWhy = null;
  if (dtnaRef) {
    const act = _isObj(cfg.actions) && _isObj(cfg.actions.dtnaUpdateRequest) ? cfg.actions.dtnaUpdateRequest.mode : undefined;
    if (!dtnaEntry || dtnaEntry.caseId !== dtnaRef.caseId) dtnaWhy = 'DTNA case not pulled';
    else if (!_s(dtnaEntry.repairOrderId).trim()) dtnaWhy = 'DTNA case has no repair order';
    else if (act === 'off') dtnaWhy = 'DTNA action off';
  }
  const dtnaOn = !!dtnaRef && !dtnaWhy;
  const dtnaCase = dtnaOn ? dtnaEntry : null;
  const base = {
    decision: 'none', items: [], gate: null, gateDetail: null, relayGate: null, watch: null,
    resolver: null, approval: null, last: null, episodeKey, predicate: pred,
  };
  // Item 6: the tow clock item rides along on every outcome (an open tow WR primary or secondary).
  const towItems = towCheckItems({ row, now, cfg, episodeKey, internal: internalFactsOf(row, pred) });
  // Item 9: the MCS Buddy item rides along like the tow clock item (set after G0).
  let oosItems = [];
  const done = (o) => {
    Object.assign(base, o);
    if (towItems.length && !base.items.some((it) => it.action === 'towCheck')) base.items = base.items.concat(towItems);
    if (oosItems.length && !base.items.some((it) => it.action === 'mcsBuddyEscalation')) {
      base.items = base.items.concat(oosItems);
      if (base.decision === 'none') base.decision = 'stage';
    }
    return base;
  };

  // G0: the primary WR is a tow and the unit has no open repair WR -> watch the tow only.
  const towPick = TOW.towWrOf(row);
  if (towPick && towPick.primary && !TOW.hasOpenRepair(row)) {
    return done({ decision: 'watch', gate: GATES.TOW_WO, watch: { reason: GATES.TOW_WO }, items: [] });
  }

  // Item 9 (after G0, before G1 / G3b): a 1P WR reported out of scope. With no dealer WR in the journey yet, an MCS
  // Buddy item is staged. With a dealer successor (the referral already happened, user decision 9.2) nothing is
  // staged; the finding is timeline context only. Either way, when the row's primary WR is that 1P vendor's WR, no
  // vendor ETR / status ask goes to it (gate OUT_OF_SCOPE_1P).
  const oos = OOS.outOfScopeOf({ row, relayMsgs: L.relayMessages(row, { now, episode: episodeOf(row) }), journey: _isObj(row.journey) ? row.journey : null });
  if (oos.hit) {
    if (!oos.dealerSuccessor) oosItems = mcsBuddyItems({ row, oos, now, internal: internalFactsOf(row, pred), stampFp });
    if (oos.suppress) {
      return done({
        decision: oosItems.length ? 'stage' : 'watch', gate: GATES.OUT_OF_SCOPE_1P, gateDetail: oos.dealerSuccessor ? 'dealer_successor' : null,
        watch: oosItems.length ? null : { reason: GATES.OUT_OF_SCOPE_1P }, items: [],
      });
    }
  }

  // Addition 9: a Cancelled / Vendor rejected / Cannot Complete WR (status or notes) with no 1P finding above.
  if (!oos.hit) {
    const tr = DT.triggerOf({ row, journey: _isObj(row.journey) ? row.journey : null, now });
    if (tr.hit && !OOS.dealerSuccessorOf({ row, journey: _isObj(row.journey) ? row.journey : null, sinceMs: tr.createdAt })) {
      oosItems = dealerTriggerItems({ row, tr, now, internal: internalFactsOf(row, pred), stampFp });
    }
  }

  // G1
  const viaScopeAll = !pred.offsite && cfg.scope === 'all' && x.aiVendorFollowUp === true;
  if (!pred.offsite && !viaScopeAll) return done({ gate: GATES.NOT_OFFSITE });

  // MF-8: episode start; G2
  const ep = episodeOf(row);
  if (ep.startMs == null) return done({ gate: GATES.NO_EPISODE_EVIDENCE });
  const episode = { startMs: ep.startMs };
  const F = OT.filters(episode, now);
  const resolver = OT.resolveOffsiteTruth({ row, decisivCase: dc, dtnaCase, portalLabel: dtnaOn ? 'DTNA' : undefined, now, episode, cfg });
  const approval = OT.resolveApproval({ row, decisivCase: dc, resolver, now, episode });
  base.resolver = resolver;
  base.approval = approval;
  const dtnaMsgs = dtnaCase ? L.dtnaMessages(dtnaCase, { now, episode }) : [];
  if (!_hasEpisodeEvidence(row, resolver, F, episode, dc, dtnaMsgs)) return done({ gate: GATES.NO_EPISODE_EVIDENCE });

  const ledger = Array.isArray(x.ledger) ? x.ledger : [];
  const last = L.lastMessages({ row, ledger, now, episode, resolver, decisivCase: dc, dtnaCase, episodeKey: ledgerKeys });
  base.last = last;
  const caseNo = caseNumberOf(row, { episode });
  const partsEtas = Array.isArray(x.partsEtas) ? x.partsEtas : [];
  const partsEta = A.partsEtaOf({ row, partsEtas, episode, now });
  const facts = buildFacts({ row, dc, dtnaCase, resolver, approval, ref, caseNo, now, partsEta, F });
  const internal = internalFactsOf(row, pred);
  const rt = routeOf(row, { ref, dtnaOn, dtnaWhy });
  const route = rt.route;
  const proposal = route === 'proposal';
  const refMode = ROUTE_REF_MODE[route];
  const refOf = () => Object.assign({ refMode, caseNo, refUrl: facts.refUrl, ro: facts.ro, dtnaCaseNo: facts.dtnaCaseNo, estimateId: facts.estimateId },
    dtnaOn ? { dtnaCaseId: dtnaRef.caseId } : {},
    route === 'relay' ? { wrId: _s(row.workRequestId).trim(), vendorSync: rt.vendorSync, vendor: _first(row.vendor) } : {});
  // Part C: the dashboard's Watching / KPI summary of the unit (dealer-facing facts only).
  base.summary = {
    stage: facts.stage, stageLabel: facts.stageLabel, etr: facts.etr, etrMissed: facts.etrMissed, partsStatus: facts.partsStatus,
    partsEta: facts.partsEta, partsDelay: facts.partsDelay, dealerName: facts.dealerName, dealerCity: facts.dealerCity,
    dealerState: facts.dealerState, component: facts.component, downtimeDays: facts.downtimeDays == null ? null : facts.downtimeDays,
    lastDealerUpdateAt: facts.lastDealerUpdateAt, refMode, refUrl: facts.refUrl, dtnaCaseNo: facts.dtnaCaseNo,
    dtnaCaseId: dtnaOn ? dtnaRef.caseId : null,
  };
  const lastOursAt = last.decisiv.ours ? last.decisiv.ours.at : 0;
  const cycleAt = Math.max(resolver.lastOffsiteAt || 0, lastOursAt || 0);
  const newEvidenceAt = Math.max(resolver.lastOffsiteAt || 0, resolver.lastRelayClaimAt || 0) || null;
  base.newEvidenceAt = newEvidenceAt;

  // Offsite Update (§B9): off-site units only, not after G3b.
  const offsiteUpdate = () => {
    if (!pred.offsite) return [];
    const norm = L.normalizeFacts(resolver, facts);
    const g = L.offsiteUpdateGate({ resolver, norm, last, ledger, episodeKey: ledgerKeys });
    if (!g.stage) { base.relayGate = g.relayGate; return []; }
    const spec = {
      action: 'offsiteUpdate', template: 'OFFSITE_UPDATE', asks: [], confirmAsks: [], facts, internal, norm, ref: refOf(),
      repeat: null, commitment: null, escalate: false, escalateReason: null, why: g.fields.map((k) => 'new off-site ' + k),
    };
    stampFp(spec, (k) => L.itemFp(spec, { episodeKey: k, cycleAt }));
    return [spec];
  };

  // Autopilot defects item 7: one arrival request (ARRIVAL_DIAG_ETA, routed by routeOf) on a genuine first GPS
  // arrival in this episode only. A unit already at the dealer before the GPS arrival (arrival.js) gets nothing,
  // and the gate summary says why. The fingerprint is journeyKey|arrival, so a GPS flap cannot re-stage it.
  // It adds an item only; no gate or decision changes. arrivalOffsiteUpdate / arrivalDealerNote are no longer emitted.
  const arrivalItems = () => {
    if (!pred.offsite) return [];
    const loc = _isObj(row.rtLocation) ? row.rtLocation : null;
    const arrivedAt = loc ? _ms(loc.arrivedAt) : null;
    if (arrivedAt == null || arrivedAt < ep.startMs) return [];
    const st = ARR.arrivalState({
      row, dcEntry: _isObj(x.decisivCase) && x.decisivCase.ok !== false ? x.decisivCase : null, notes: L.parseNotes(row),
      relayMsgs: L.relayMessages(row, { now, episode }), loc, journey: _isObj(row.journey) ? row.journey : null, episode,
      stage: resolver.fields.stage, approval,
      estimates: OT.allFacts(row).filter((f) => f.kind === 'estimate' && F.current(f)).map((f) => ({ at: _ms(f.at) })),
    });
    if (st.alreadyPresent) {
      base.summary.why = ['already at dealer ' + (st.since != null ? 'since ' + _md(st.since) : '(' + st.basis[0] + ')')];
      return [];
    }
    // A post of ours after the arrival on the routed channel already covers it (the same channel rule as the
    // controller's _fuOursAt): a Relay ref on our Relay post, any other ref on our Decisiv / DTNA post.
    const arrRef = refOf();
    const viaRelay = !!arrRef && arrRef.refMode === 'relay';
    const arrivedYmd = T.localYmd(arrivedAt);
    // Relay thread rows can carry a synthetic noon time, so they count only from the next local day.
    if (ledger.some((l) => _isObj(l) && l.status === 'sent' && Number.isFinite(l.at)
      && (viaRelay ? l.channel === 'relay' : (l.channel === 'decisiv' || l.channel === 'dtna'))
      && (l.channel === 'relay' && l.source === 'thread' ? T.localYmd(l.at) > arrivedYmd : l.at > arrivedAt))) return [];
    const complaint = _first(row.issueDetails, [row.level1, row.level2].map(_s).map((v) => v.trim()).filter(Boolean).join(' / '));
    const aFacts = Object.assign({}, facts, { arrivedAt },
      complaint ? { complaint: complaint.slice(0, 120) } : {}, _s(row.workRequestId).trim() ? { wrId: _s(row.workRequestId).trim() } : {});
    const spec = {
      action: 'arrivalRequest', template: 'ARRIVAL_DIAG_ETA', asks: A.buildAsks('ARRIVAL_DIAG_ETA', { facts: aFacts, now }, cfg),
      confirmAsks: [], facts: aFacts, internal, ref: arrRef, repeat: null, commitment: null, escalate: false, escalateReason: null,
      why: ['unit arrived at the dealer ' + _md(arrivedAt) + ' (first arrival)'].concat(rt.why),
    };
    stampFp(spec, (k) => L.sha1(k + '|arrival'));
    return [spec];
  };
  const relayAndArrival = () => offsiteUpdate().concat(arrivalItems());

  // G3b (off-site only)
  if (pred.offsite) {
    const q = _questionTrigger(row, cu, dc, episode, now, dtnaMsgs);
    if (q) {
      const gate = approval.state === 'pending' ? GATES.WE_OWE_APPROVAL
        : (q.trigger === 'decision_required' ? GATES.WE_OWE_DECISION : GATES.WE_OWE_REPLY);
      // A canonical trigger no external message backs is an internal decision card, never a "dealer asked" DM.
      const action = q.canonicalOnly ? 'decisionNeeded' : 'dealerQuestion';
      const why = q.canonicalOnly ? 'canonical ' + q.trigger + ' (no vendor message)'
        : (q.trigger ? 'canonical ' + q.trigger : (q.side === 'vendor' ? 'vendor comment asks us' : 'dealer note asks us'));
      const spec = {
        action, template: 'JUSTME_QUESTION', asks: [], confirmAsks: [], internal, ref: refOf(),
        facts: Object.assign({}, facts, { askedSide: q.side }, q.askedBy ? { askedBy: q.askedBy } : {}),
        repeat: null, commitment: null, escalate: false, escalateReason: null, noteAt: q.noteAt, noteSha: q.noteSha,
        side: q.side, trigger: q.trigger, gate, why: [why],
        // Item 5: a dealer question backed by a dated message is keyed on the unit, not the episode key, so the
        // same question matches across a WR flip or the journey-key switch. Undated (noteAt 0) and internal
        // decisionNeeded items stay on the episode key so they never match an earlier downtime.
        fingerprint: L.sha1((action === 'dealerQuestion' && q.noteAt > 0 ? _s(row.equipmentId).trim().toUpperCase() : episodeKey)
          + '|' + action + '|' + (q.trigger || 'note') + '|' + q.noteAt + '|' + q.noteSha),
      };
      // gateDetail tells a gate-only card (action mode off) that no dealer message backs this gate.
      return done({ decision: 'stage', items: [spec], gate, gateDetail: q.canonicalOnly ? 'decision_needed' : null });
    }
  }

  // G3
  if (approval.state === 'pending') return done({ gate: GATES.WE_OWE_APPROVAL, items: relayAndArrival() });

  // Repair timeline §11.2: a unit still waiting on its tow to the dealer is watched, never flagged complete.
  const credibleCompletion = resolver.fields.stage.value === 'ready';
  if (pred.offsite && !credibleCompletion && CE.towPending({ row, dcEntry: _isObj(x.decisivCase) && x.decisivCase.ok !== false ? x.decisivCase : null, notes: L.parseNotes(row), now }).pending) {
    return done({ decision: 'watch', gate: GATES.AWAITING_TOW, watch: { reason: 'awaiting tow to dealer' }, items: relayAndArrival() });
  }

  // G4 / G4b (off-site only)
  if (pred.offsite) {
    const readyStage = resolver.fields.stage.value === 'ready';
    if (readyStage || (cu.status === 'ready_for_pickup' && cu.aiReconciled !== true)) {
      const rf = resolver.fields.stage;
      const readyFacts = Object.assign({}, facts, {
        readyAt: rf.at != null ? T.localYmd(rf.at) : null, readySource: readyStage && rf.source === 'relay' ? 'aap' : 'dealer',
      });
      const spec = {
        action: 'completeFlag', template: 'COMPLETE_FLAG', asks: [], confirmAsks: [], facts: readyFacts, internal, ref: refOf(),
        repeat: null, commitment: null, escalate: false, escalateReason: null, why: ['repair complete'],
      };
      stampFp(spec, (k) => L.itemFp(spec, { episodeKey: k, cycleAt }));
      return done({ decision: 'flag', items: [spec].concat(relayAndArrival()), gate: GATES.REPAIR_COMPLETE });
    }
    if (_recordReady(x.caseReasons)) return done({ gate: GATES.RECORD_READY_UNVERIFIED, items: relayAndArrival() });
  }

  const relayItems = relayAndArrival();
  let gate = null;
  let gateDetail = null;
  if (!pred.offsite) gate = GATES.NOT_OFFSITE;
  else if (!ref && !dtnaOn) {
    gate = GATES.NO_REPLY_REF;
    const urls = [row.offsiteShopEventUrl, row.savedOffsiteUrl, row.asistSrUrl].map((v) => _s(v));
    gateDetail = facts.dtnaCaseNo || urls.some((u) => /dtna/i.test(u)) ? 'dtna'
      : (urls.some((u) => /decisiv\.net/i.test(u)) ? 'service_request' : 'other');
  }

  // G6 timing
  const commitments = _commitmentsOf(x.commitments);
  const active = CM.activeCommitment(commitments, facts.lastDealerUpdateAt, now, cfg);
  const lastAskAt = last.openAsk ? last.openAsk.at : (last.decisiv.ours ? last.decisiv.ours.at : null);
  const pick = A.chooseTemplate({
    facts, confirmAsks: resolver.confirmAsks, commitment: active, lastDealerAt: facts.lastDealerUpdateAt,
    lastAskAt, now, cfg, stageAsOf: resolver.fields.stage.at,
  });
  if (pick.watch) return done({ decision: 'watch', gate: gate || pick.watch.reason, gateDetail, watch: pick.watch, items: relayItems });
  const template = pick.template;

  // G7
  const staleMs = cfg.staleHours * HOUR;
  if (template !== 'FOLLOW_UP' && resolver.lastOffsiteAt != null && now - resolver.lastOffsiteAt < staleMs) {
    const watch = { reason: GATES.DEALER_FRESH, revisitAt: resolver.lastOffsiteAt + staleMs };
    return done({ decision: 'watch', gate: gate || GATES.DEALER_FRESH, gateDetail, watch, items: relayItems });
  }

  // G9 / G8
  const asks = A.buildAsks(template, { facts, confirmAsks: resolver.confirmAsks, approval, now }, cfg);
  if (!asks.length) return done({ gate: gate || GATES.NOTHING_DUE, gateDetail, items: relayItems });
  const dd = L.dedupeAsks({
    keys: asks.map((a) => a.key), template, ledger, last, resolver, now, cfg, episodeKey: ledgerKeys, etrYmd: facts.etr,
    partsEtaFacts: A.partsEtaFacts({ row, partsEtas, episode, now }),
    partFactAt: _newestAt(row, 'part', F), orderFactAt: _newestAt(row, 'order', F),
  });
  if (dd.gate) return done({ gate: gate || dd.gate, gateDetail: gate ? dd.gate : gateDetail, items: relayItems });
  const kept = asks.filter((a) => dd.keys.includes(a.key));

  // Escalation (§B5.4)
  const nDays = (Number(cfg.escalateNoUpdateDays) || 3) * DAY;
  const callEsc = cfg.escalateOnCallAttempts !== false && facts.callAttempts > 0;
  const noUpd = facts.lastDealerUpdateAt == null ? (facts.downtimeDays != null && facts.downtimeDays * DAY > nDays)
    : now - facts.lastDealerUpdateAt > nDays;
  // A DTNA case entry has no contacts or roles: no escalation tier.
  const escalate = route === 'decisiv' && (callEsc || noUpd);
  const why = ['template rule ' + pick.rule];
  if (facts.etrMissed) why.push('ETR ' + facts.etr + ' passed');
  if (facts.lastDealerUpdateAt) why.push('last dealer update ' + _md(facts.lastDealerUpdateAt));
  if (active) why.push('commitment due ' + _md(active.dueAt));
  for (const w of rt.why) why.push(w);
  const pulledAt = dtnaCase ? _ms(dtnaCase.pulledAt) : null;
  if (pulledAt != null && now - pulledAt > DAY) why.push('DTNA data pulled ' + _md(pulledAt));
  const spec = {
    action: ROUTE_ACTION[route], template, asks: kept, confirmAsks: resolver.confirmAsks.slice(0, 2),
    facts, internal, ref: refOf(), repeat: dd.repeat, commitment: template === 'FOLLOW_UP' && active ? active : null,
    escalate, escalateReason: escalate ? (facts.callAttempts > 0 ? 'call_attempts' : 'no_update_3d') : null, why,
  };
  stampFp(spec, (k) => L.itemFp(spec, { episodeKey: k, cycleAt }));
  return done({ decision: proposal ? 'proposal' : 'stage', items: [spec].concat(relayItems), gate, gateDetail });
}

module.exports = {
  GATES, INTERNAL_FACT_KEYS, isOffsite, replyRefOf, dtnaRefOf, caseNumberOf, episodeOf, downtimeDaysOf, routeOf, evaluate,
  journeyKeyOf, legacyKeyOf, legacyKeysOf,
  parseNotes: L.parseNotes, LINE_RE: L.LINE_RE,
  _ownedDtnaCaseNumber, _ownedOffsiteUrls, _DTNA_CASE_URL_RE,
};
