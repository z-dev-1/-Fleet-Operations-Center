'use strict';
/**
 * autopilot/offsite-truth.js — the source-of-truth resolver for an off-site unit (off-site
 * follow-up design §B4, mandatory fix MF-5). Pure: no I/O, no clock reads.
 *
 * Off-site evidence (dealer and OEM-agent notes, DTNA feed, the Decisiv case) is the default
 * truth. A Relay / AAP claim wins when it is newer than the newest off-site claim for the same
 * field by more than CLOSE_MS (4 h by default); within CLOSE_MS with a different value the
 * resolver picks nothing and returns a confirm ask. Only dated evidence times are used; sync
 * times never are. Our own Amazon-side Decisiv notes are never off-site evidence. A Relay fact
 * that repeats the off-site value known at its time (our OFFSITE comment, a structured AAP
 * field or an AAP history change mirroring the portal) is an echo, not a claim.
 */

const L = require('./fu-ledger');
const T = require('./fu-timing');
const CE = require('./completion-evidence');

const HOUR = T.HOUR;
const DAY = T.DAY;
const OFFSITE_SOURCES = new Set(['decisiv', 'dtna']);
const RELAY_SOURCES = new Set(['relay', 'relaygarage/vendor', 'relaygarage/fas', 'relaygarage/approver']);
const STAGE_LABEL = Object.freeze({
  arrival: 'CHECKED IN', diagnosis: 'IN DIAGNOSIS', approval: 'AWAITING APPROVAL', repair: 'IN REPAIR', ready: 'READY',
});
const PARTS_LABEL = Object.freeze({ ordered: 'PARTS ORDERED', backorder: 'PARTS ON BACKORDER', arrived: 'PARTS ARRIVED' });
const FIELD_LABEL = Object.freeze({ stage: 'REPAIR STATUS', parts: 'PARTS STATUS', etr: 'ETR' });
const APPROVED_RE = /^\s*approved\s*$/i;
const AUTH_HOLD_RE = /hold\s*\(?\s*auth|awaiting\s+(approval|auth)|pending\s+approval/i;
const APPROVAL_NOTE_RE = /approval requested for the estimate version|repair status set to pending approval|waiting on approv/i;

function closeMs(cfg) { return (cfg && Number.isFinite(cfg.closeThresholdHours) ? cfg.closeThresholdHours : 4) * HOUR; }
const CLOSE_MS = closeMs(null);

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _facts(block) { return _isObj(block) && Array.isArray(block.facts) ? block.facts.filter(_isObj) : []; }
function _events(block) { return _isObj(block) && Array.isArray(block.events) ? block.events.filter(_isObj) : []; }
function _ymdOf(v) {
  const s = _s(v).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) return m[1];
  const t = _ms(s);
  return t == null ? null : T.localYmd(t);
}
function stageOf(text) {
  const s = _s(text).toLowerCase();
  if (!s.trim()) return null;
  if (/ready|complete/.test(s)) return 'ready';
  if (/repair|in progress|work in/.test(s)) return 'repair';
  if (/approv|authori|estimate/.test(s)) return 'approval';
  if (/diag/.test(s)) return 'diagnosis';
  if (/arriv|check(ed)?[\s-]?in|received/.test(s)) return 'arrival';
  return null;
}
function _md(ms) { const d = new Date(ms); return String(d.getMonth() + 1).padStart(2, '0') + '/' + String(d.getDate()).padStart(2, '0'); }
function _mdYmd(ymd) { const m = /^\d{4}-(\d{2})-(\d{2})$/.exec(_s(ymd)); return m ? m[1] + '/' + m[2] : _s(ymd); }
function valueLabel(field, v) {
  if (field === 'stage') return STAGE_LABEL[v] || _s(v).toUpperCase();
  if (field === 'parts') return PARTS_LABEL[v] || _s(v).toUpperCase();
  return 'ETR ' + _mdYmd(v);
}
function isRepairMet(f) {
  return f.kind === 'etcMention' && f.marker === 'met' && (f.etcKind === 'repairCompletion' || f.chain === 'repairCompletion');
}
function isEtrFact(f) {
  return f.kind === 'etcMention' && f.etcKind === 'repairCompletion' && f.value != null && f.value !== '' && !f.negated && !f.marker;
}

/** The evidence filters of §B4 for one episode (MF-5 adds relayHistF). */
function filters(episode, now) {
  const start = episode && Number.isFinite(episode.startMs) ? episode.startMs : null;
  const nowMs = Number.isFinite(now) ? now : null;
  const current = (f) => {
    if (!f || f.episode === 'prior') return false;
    const t = _ms(f.at);
    if (start != null && t != null && t < start - 3 * DAY) return false;
    if (nowMs != null && t != null && t > nowMs + DAY) return false;
    return true;
  };
  const offsiteF = (f) => current(f) && OFFSITE_SOURCES.has(f.source) && (f.side === 'dealer' || f.side === 'oem');
  const relayCommentF = (f) => current(f) && RELAY_SOURCES.has(f.source) && (f.side === 'amazon' || f.side === 'vendor');
  const relayStructF = (f) => current(f) && RELAY_SOURCES.has(f.source) && f.side === 'system' && f.via === 'structured';
  const relayHistF = (f) => current(f) && RELAY_SOURCES.has(f.source) && f.via === 'history' && f.side !== 'system';
  return { current, offsiteF, relayCommentF, relayStructF, relayHistF };
}
function allFacts(row) {
  const r = _isObj(row) ? row : {};
  return _facts(r.offsiteFacts).concat(_facts(r.relayFacts));
}

function _sameValue(field, a, b) {
  if (a == null || b == null) return false;
  if (field === 'etr') return _ymdOf(a) === _ymdOf(b);
  return _s(a) === _s(b);
}
// Value of the newest dated off-site claim at or before t; else the undated claim; else undefined.
function _offsiteValueAt(claims, t) {
  let best = null;
  for (const c of claims.dated) if (c.at <= t && (!best || c.at > best.at)) best = c;
  if (best) return best.value;
  return claims.undated ? claims.undated.value : undefined;
}
function _newest(list) { let b = null; for (const c of list) if (!b || c.at > b.at) b = c; return b; }
function _dated(at, now) { return at != null && (!Number.isFinite(now) || at <= now + DAY); }

/**
 * resolveOffsiteTruth({ row, decisivCase, dtnaCase, portalLabel, now, episode, cfg }) ->
 *   { fields: { stage, parts, etr }, lastOffsiteAt, lastRelayAt, lastRelayClaimAt, confirmAsks, overrides,
 *     completionConflicts: [{ at, side, reasons }] }   // "ready" claims the completion rule rejected
 */
function resolveOffsiteTruth(input) {
  const x = input || {};
  const row = _isObj(x.row) ? x.row : {};
  const dc = _isObj(x.decisivCase) && x.decisivCase.ok !== false ? x.decisivCase : {};
  const now = Number.isFinite(x.now) ? x.now : null;
  const episode = x.episode || {};
  const F = filters(episode, now);
  const facts = allFacts(row);
  const messages = L.relayMessages(row, { now: now == null ? undefined : now, episode });
  const close = closeMs(x.cfg);
  const startMs = Number.isFinite(episode.startMs) ? episode.startMs : null;
  const currentAt = (t) => t != null && !(startMs != null && t < startMs - 3 * DAY) && _dated(t, now);
  // Repair timeline §11.2: one parse per resolve; a "ready" claim must pass the shared completion rule.
  const notes = L.parseNotes(row);
  const dcEntry = Object.keys(dc).length ? dc : null;
  const completionConflicts = [];
  const claimTextOf = (f, at) => {
    const who = _s(f.author).trim().toLowerCase();
    const n = notes.find((p) => at != null && Math.abs(p.at - at) <= 60e3 && (!who || p.author.toLowerCase() === who));
    return n ? n.text : _s(f.snippet || f.raw);
  };
  const credibleReady = (claim) => {
    const chk = CE.completionCheck(Object.assign({ row, dcEntry, notes, now: now == null ? undefined : now }, claim));
    if (!chk.credible) completionConflicts.push({ at: claim.claimAt == null ? null : claim.claimAt, side: claim.claimSide || null, reasons: chk.reasons });
    return chk.credible;
  };

  // Off-site claims first (the echo rule reads them).
  const off = { stage: { dated: [], undated: null }, parts: { dated: [], undated: null }, etr: { dated: [], undated: null } };
  const stageSince = _ms(row.offsiteStageSince);
  const rowStage = stageOf(row.offsiteStage);
  if (rowStage && currentAt(stageSince)) off.stage.dated.push({ value: rowStage, at: stageSince, src: 'offsiteStage' });
  // DTNA case entry: its stage is a dated claim only when the row carries no off-site stage.
  const dtna = _isObj(x.dtnaCase) ? x.dtnaCase : null;
  const dtnaSince = dtna && !_s(row.offsiteStage).trim() ? _ms(dtna.stageSince) : null;
  const dtnaStage = dtnaSince != null ? stageOf(dtna.offsiteStage) : null;
  if (dtnaStage && currentAt(dtnaSince)) off.stage.dated.push({ value: dtnaStage, at: dtnaSince, src: 'dtnaCase' });
  const dtnaMsgs = dtna ? L.dtnaMessages(dtna, { now: now == null ? undefined : now, episode }) : [];
  const dcSince = _ms(dc.stageSince);
  const dcStage = stageOf(dc.stage);
  if (dcStage && currentAt(dcSince)) off.stage.dated.push({ value: dcStage, at: dcSince, src: 'decisivCase' });
  const detail = _s(row.offsiteStageDetail);
  if (currentAt(stageSince)) {
    if (/b\/o|back.?order/i.test(detail)) off.parts.dated.push({ value: 'backorder', at: stageSince, src: 'stageDetail' });
    else if (/parts\s*ordered/i.test(detail)) off.parts.dated.push({ value: 'ordered', at: stageSince, src: 'stageDetail' });
  }
  for (const f of facts) {
    if (!F.offsiteF(f)) continue;
    const at = _ms(f.at);
    if (!_dated(at, now)) continue;
    if (isRepairMet(f) && credibleReady({ claimAt: at, claimSide: f.side, claimText: claimTextOf(f, at) })) off.stage.dated.push({ value: 'ready', at, src: 'fact' });
    if (f.kind === 'partStatus' && f.value && !f.negated) off.parts.dated.push({ value: _s(f.value), at, src: 'fact' });
    if (isEtrFact(f)) off.etr.dated.push({ value: _ymdOf(f.value), at, src: 'fact' });
  }
  if (/repair completed/i.test(_s(dc.repairStatus)) && credibleReady({ claimSide: 'dealer', claimText: _s(dc.repairStatus) })) {
    off.stage.undated = off.stage.undated || { value: 'ready', src: 'repairStatus' };
  }
  const dcEtr = _ymdOf(dc.etr);
  if (dcEtr) {
    const match = off.etr.dated.find((c) => c.value === dcEtr);
    if (match) off.etr.dated.push({ value: dcEtr, at: match.at, src: 'decisivCase' });
    else off.etr.undated = { value: dcEtr, src: 'decisivCase' };
  }
  const repairEtc = _ymdOf(row.repairEtc);
  const etcSrc = _s(row.repairEtcSource).toLowerCase();
  const etcPortal = etcSrc === 'decisiv' || etcSrc === 'dtna';
  if (repairEtc && etcPortal && !off.etr.undated) off.etr.undated = { value: repairEtc, src: 'repairEtc' };

  // Relay claims (echo facts dropped per field).
  const echoCandidate = (f) => {
    if (F.relayStructF(f) || F.relayHistF(f)) return true;
    if (f.side !== 'amazon') return false;
    const m = L.messageForFact(f, messages);
    return !!(m && m.echo);
  };
  const isEchoFact = (f, field, value) => {
    if (!echoCandidate(f)) return false;
    const at = _ms(f.at);
    return _sameValue(field, value, _offsiteValueAt(off[field], (at == null ? 0 : at) + 60e3));
  };
  const rel = { stage: [], parts: [], etr: [] };
  const echoFacts = [];
  for (const f of facts) {
    const comment = F.relayCommentF(f);
    const struct = F.relayStructF(f);
    const hist = F.relayHistF(f);
    if (!comment && !struct && !hist) continue;
    const at = _ms(f.at);
    if (!_dated(at, now)) continue;
    const push = (field, value) => {
      if (isEchoFact(f, field, value)) { echoFacts.push({ f, field }); return; }
      rel[field].push({ value, at, src: comment ? 'comment' : (struct ? 'structured' : 'history'), fact: f });
    };
    if (comment && isRepairMet(f) && credibleReady({ claimAt: at, claimSide: f.side, claimSource: 'relay', claimText: _s(f.snippet || f.raw) })) push('stage', 'ready');
    if (f.kind === 'partStatus' && f.value && !f.negated) push('parts', _s(f.value));
    if (isEtrFact(f)) push('etr', _ymdOf(f.value));
  }
  const relayUndatedEtr = repairEtc && !etcPortal ? { value: repairEtc, src: 'repairEtc' } : null;

  const fields = {};
  const confirmAsks = [];
  const overrides = [];
  const portal = /^[A-Z]{2,12}$/.test(_s(x.portalLabel)) ? x.portalLabel : 'DECISIV';
  for (const field of ['stage', 'parts', 'etr']) {
    const O = _newest(off[field].dated);
    const R = _newest(rel[field]);
    const U = off[field].undated;
    const res = { value: null, source: null, at: null, conflict: false, offsite: O ? { value: O.value, at: O.at } : (U ? { value: U.value, at: null } : null), relay: R ? { value: R.value, at: R.at } : null };
    const conflict = (o, oAt) => {
      res.conflict = true;
      confirmAsks.push({
        field, offsite: o, relay: R.value, offsiteAt: oAt, relayAt: R.at,
        text: portal + ' SHOWS ' + valueLabel(field, o) + ', OUR NOTES SHOW ' + valueLabel(field, R.value) + ' (' + _md(R.at) + ')',
      });
    };
    if (O && R) {
      if (R.at - O.at > close) { Object.assign(res, { value: R.value, source: 'relay', at: R.at }); overrides.push({ field, from: 'offsite', to: 'relay' }); }
      else if (O.at - R.at > close) Object.assign(res, { value: O.value, source: 'offsite', at: O.at });
      else if (_sameValue(field, O.value, R.value)) Object.assign(res, { value: O.value, source: 'both', at: Math.max(O.at, R.at) });
      else conflict(O.value, O.at);
    } else if (O) Object.assign(res, { value: O.value, source: 'offsite', at: O.at });
    else if (R && U) {
      if (_sameValue(field, U.value, R.value)) Object.assign(res, { value: R.value, source: 'both', at: R.at });
      else conflict(U.value, null);
    } else if (R) Object.assign(res, { value: R.value, source: 'relay', at: R.at });
    else if (U) Object.assign(res, { value: U.value, source: 'offsite', at: null });
    else if (field === 'etr' && relayUndatedEtr) Object.assign(res, { value: relayUndatedEtr.value, source: 'relay', at: null, relay: { value: relayUndatedEtr.value, at: null } });
    fields[field] = res;
  }

  // Derived times.
  let lastOffsiteAt = null;
  const bump = (t) => { if (t != null && (lastOffsiteAt == null || t > lastOffsiteAt)) lastOffsiteAt = t; };
  for (const e of _events(row.offsiteFacts)) {
    if ((e.via === 'note' || e.via === 'feed') && e.side === 'dealer' && F.current(e)) {
      const t = _ms(e.at);
      if (_dated(t, now)) bump(t);
    }
  }
  for (const n of notes) {
    if (n.side === 'oem' && n.episode !== 'prior' && currentAt(n.at) && L.OEM_UPDATE_RE.test(n.text)) bump(n.at);
    if (n.side === 'dealer' && n.episode !== 'prior' && currentAt(n.at)) bump(n.at);
  }
  for (const m of dtnaMsgs) {
    if (m.side === 'dealer' || (m.side === 'oem' && L.OEM_UPDATE_RE.test(m.text))) bump(m.at);
  }
  if (currentAt(stageSince)) bump(stageSince);
  if (currentAt(dcSince)) bump(dcSince);
  if (dtnaStage && currentAt(dtnaSince)) bump(dtnaSince);

  const echoAt = new Set(echoFacts.map((e) => _ms(e.f.at)));
  const claimAt = new Set([].concat(rel.stage, rel.parts, rel.etr).map((c) => c.at));
  let lastRelayAt = null;
  for (const m of messages) {
    if (m.side !== 'amazon' && m.side !== 'vendor') continue;
    if (m.echo) {
      const own = facts.filter((f) => f.side === m.side && _ms(f.at) != null && Math.abs(_ms(f.at) - m.at) <= 60e3);
      const echoOnly = own.every((f) => echoAt.has(_ms(f.at)) && !claimAt.has(_ms(f.at)));
      if (echoOnly) continue;
    }
    if (lastRelayAt == null || m.at > lastRelayAt) lastRelayAt = m.at;
  }
  let lastRelayClaimAt = null;
  for (const c of [].concat(rel.stage, rel.parts, rel.etr)) if (lastRelayClaimAt == null || c.at > lastRelayClaimAt) lastRelayClaimAt = c.at;

  return { fields, lastOffsiteAt, lastRelayAt, lastRelayClaimAt, confirmAsks, overrides, completionConflicts };
}

const _RANK_SRC = { fleetStatus: 4, estimate: 3, stage: 2, note: 1, rowStatus: 0 };
const _RANK_STATE = { approved: 3, rejected: 2, pending: 1 };
function _pendingCost(v) {
  const n = parseFloat(_s(v).replace(/[$,\s]/g, ''));
  return Number.isFinite(n) && n > 0;
}

/** resolveApproval({ row, decisivCase, resolver, now, episode }) -> { state, at, source } */
function resolveApproval(input) {
  const x = input || {};
  const row = _isObj(x.row) ? x.row : {};
  const dc = _isObj(x.decisivCase) && x.decisivCase.ok !== false ? x.decisivCase : {};
  const now = Number.isFinite(x.now) ? x.now : null;
  const F = filters(x.episode || {}, now);
  if (_pendingCost(row.estimatePendingCost)) return { state: 'pending', at: null, source: 'pendingCost' };
  const dated = [];
  const undated = [];
  for (const f of allFacts(row)) {
    if (f.kind !== 'estimate') continue;
    if (!(F.offsiteF(f) || F.relayCommentF(f) || F.relayStructF(f) || F.relayHistF(f))) continue;
    const st = f.amountStatus === 'approved' ? 'approved' : (f.amountStatus === 'submitted' ? 'pending'
      : (f.amountStatus === 'rejected' || f.amountStatus === 'temp-reject' ? 'rejected' : null));
    const at = _ms(f.at);
    if (!st || !_dated(at, now)) continue;
    dated.push({ state: st, at, src: 'estimate' });
  }
  for (const n of L.parseNotes(row)) {
    if ((n.side === 'dealer' || n.side === 'oem') && n.episode !== 'prior' && F.current({ at: new Date(n.at).toISOString() })
      && APPROVAL_NOTE_RE.test(n.text)) dated.push({ state: 'pending', at: n.at, src: 'note' });
  }
  const stageSince = _ms(row.offsiteStageSince);
  if (stageOf(row.offsiteStage) === 'approval' && AUTH_HOLD_RE.test(_s(row.offsiteStageDetail)) && stageSince != null
    && F.current({ at: row.offsiteStageSince })) dated.push({ state: 'pending', at: stageSince, src: 'stage' });
  const fs = _s(dc.fleetStatus);
  const fsState = APPROVED_RE.test(fs) ? 'approved' : (/pending|awaiting|requested/i.test(fs) ? 'pending' : null);
  if (fsState) {
    const at = _ms(dc.stageSince);
    const dcStage = stageOf(dc.stage);
    // An approved fleetStatus on a stage past approval (repair / ready) is dated at stageSince:
    // the case left approval at that time (user ground truth 39351).
    const pastApproval = fsState === 'approved' && (dcStage === 'repair' || dcStage === 'ready');
    if ((dcStage === 'approval' || pastApproval) && at != null) dated.push({ state: fsState, at, src: 'fleetStatus' });
    else undated.push({ state: fsState, at: null, src: 'fleetStatus' });
  }
  const es = _s(row.estimateStatus);
  if (APPROVED_RE.test(es)) undated.push({ state: 'approved', at: null, src: 'rowStatus' });
  else if (/submitted|pending/i.test(es)) undated.push({ state: 'pending', at: null, src: 'rowStatus' });
  const pick = (list) => list.slice().sort((a, b) => ((b.at || 0) - (a.at || 0))
    || (_RANK_SRC[b.src] - _RANK_SRC[a.src]) || (_RANK_STATE[b.state] - _RANK_STATE[a.state]))[0];
  const best = dated.length ? pick(dated) : (undated.length ? pick(undated) : null);
  return best ? { state: best.state, at: best.at, source: best.src } : { state: 'none', at: null, source: null };
}

module.exports = {
  STAGE_LABEL, PARTS_LABEL, FIELD_LABEL, CLOSE_MS, OFFSITE_SOURCES, RELAY_SOURCES,
  closeMs, filters, allFacts, stageOf, valueLabel, isRepairMet, isEtrFact,
  resolveOffsiteTruth, resolveApproval,
};
