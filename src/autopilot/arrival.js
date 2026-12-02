'use strict';
/**
 * autopilot/arrival.js — was the unit already at the dealer before the GPS arrival (autopilot defects item 7.2)?
 * Pure: no I/O, no clock reads. A GPS arrived_dealer is one input, never the sole trigger: a flap (left, then
 * "arrived" again) on a unit the dealer is already working must not read as a first arrival.
 *
 * arrivalState({ row, dcEntry, notes, relayMsgs, loc, journey, episode, stage, approval, estimates: [{ at }] })
 *   -> { firstArrivalAt | null, alreadyPresent, since | null, basis[] }
 * alreadyPresent is true when any of these is dated before loc.arrivedAt (undated stage / estimate evidence counts):
 *   - an earlier arrived_dealer / left_dealer in this episode (loc.firstAtDealerAt);
 *   - CE.arrivalEvidence parts: a dealer-authored note or dealer / OEM stage text after the last tow template,
 *     Decisiv checkedInAt, the API off-site stage;
 *   - an external vendor Relay comment that is not tow logistics;
 *   - an Amazon-side note or comment reporting the unit at the dealer or in repair, or the resolved stage at
 *     diagnosis or later;
 *   - an estimate or an approval on the case.
 * Case / WO creation and journey handoffs (a dealer WR created after a 1P WR) are never arrival evidence, and
 * neither are tow-phase comments: nothing here reads row.created, wrCreatedAt or journey members.
 */

const CE = require('./completion-evidence');
const L = require('./fu-ledger');
const T = require('./fu-timing');

const LATE_STAGES = Object.freeze(['diagnosis', 'approval', 'repair', 'ready']);
const API_STAGES = Object.freeze(['arrival', 'diagnosis', 'approval', 'repair', 'ready']);
// Amazon-side wording that the unit is at the dealer or being worked on (321838: "unit is actively in repair").
const IN_REPAIR_RE = /\b(actively in repair|(?:is|currently|now|still) (?:in|under) (?:repair|diagnos\w*)|being (?:diagnosed|repaired|worked on)|(?:has been|was|is|got) checked in|(?:is|currently|still) (?:at|in) the (?:dealer(?:ship)?|shop|bay)|in diagnosis|diagnosis (?:is )?(?:complete|done|finished)|tech(?:nician)? (?:is )?(?:working on|diagnosing))\b/i;

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _towText(text) { return CE.isTowRequestTemplate(text) || CE.TOW_LOGISTICS_RE.test(_s(text)); }
function _reportsPresence(text) {
  const t = _s(text);
  if (!IN_REPAIR_RE.test(t) || _towText(t)) return false;
  // A question or a request to confirm ("can you confirm the unit is in repair?") is not a report.
  const hits = t.split(/(?<=[.!?;])\s+|\n+/).filter((p) => IN_REPAIR_RE.test(p));
  return hits.some((p) => !CE.isAskSentence(p));
}

function arrivalState(input) {
  const x = _isObj(input) ? input : {};
  const row = _isObj(x.row) ? x.row : {};
  const loc = _isObj(x.loc) ? x.loc : (_isObj(row.rtLocation) ? row.rtLocation : null);
  const arrivedAt = loc ? _ms(loc.arrivedAt) : null;
  const none = { firstArrivalAt: null, alreadyPresent: false, since: null, basis: [] };
  if (arrivedAt == null) return none;
  const ep = _isObj(x.episode) && Number.isFinite(x.episode.startMs) ? x.episode.startMs : null;
  const floor = ep != null ? ep - 3 * T.DAY : null;
  const arrYmd = T.localYmd(arrivedAt);
  const hits = [];
  // A dated item counts when it is before the arrival (and in this episode); undated (at null) items count as-is.
  const add = (basis, at, opts) => {
    const t = at == null ? null : _ms(at);
    if (t != null) {
      if (floor != null && t < floor) return;
      if (opts && opts.dayOnly ? !(T.localYmd(t) < arrYmd) : !(t < arrivedAt)) return;
    }
    hits.push({ basis, at: t });
  };

  // 1. GPS: an earlier arrived_dealer / left_dealer in this episode.
  if (Number.isFinite(loc.firstAtDealerAt)) add('earlier GPS arrival', loc.firstAtDealerAt);

  // 2. CE.arrivalEvidence parts, dated: dealer notes / stage text after the last tow template, check-in, API stage.
  const notes = (Array.isArray(x.notes) ? x.notes : []).filter((n) => _isObj(n) && Number.isFinite(n.at));
  const towAt = Math.max(0, ...notes.filter((n) => CE.isTowRequestTemplate(n.text)).map((n) => n.at));
  for (const n of notes) {
    if (n.at <= towAt || _towText(n.text)) continue;
    if (CE.dealerAuthored(n)) { add('dealer note', n.at); continue; }
    const oemLike = n.side === 'oem' || (n.side === 'dealer' && /uptime/i.test(_s(n.location)));
    if (oemLike && CE.STAGE_TEXT_RE.test(_s(n.text))) { add('dealer stage note', n.at); continue; }
    // 4. Amazon side (our notes, the Uptime desk): the unit reported at the dealer or in repair.
    if ((n.side === 'amazon' || oemLike) && _reportsPresence(n.text)) add('note reports unit in repair', n.at);
  }
  const dc = _isObj(x.dcEntry) ? x.dcEntry : null;
  if (dc && dc.checkedInAt) add('Decisiv checked in', dc.checkedInAt);
  if (row.decisivCheckedInAt) add('Decisiv checked in', row.decisivCheckedInAt);
  const apiStage = _s(row.offsiteStage).trim().toLowerCase();
  if (API_STAGES.includes(apiStage)) {
    const since = _ms(row.offsiteStageSince);
    // An undated 'arrival' stage may be the check-in that follows this arrival; an undated later stage cannot be.
    if (since != null || LATE_STAGES.includes(apiStage)) add('dealer stage ' + apiStage, since);
  }
  for (const h of Array.isArray(row.offsiteStageHistory) ? row.offsiteStageHistory : []) {
    if (_isObj(h) && API_STAGES.includes(_s(h.stage).trim().toLowerCase()) && _ms(h.at) != null) add('dealer stage ' + _s(h.stage).trim().toLowerCase(), h.at);
  }

  // 3 + 4. Relay: an external vendor comment (not tow logistics), or an Amazon comment reporting the unit in repair.
  for (const m of Array.isArray(x.relayMsgs) ? x.relayMsgs : []) {
    if (!_isObj(m) || !Number.isFinite(m.at) || m.phase || _towText(m.text)) continue;
    const opts = { dayOnly: m.atFallback === true };
    if (L.isExternalVendorMsg(m)) add('vendor comment', m.at, opts);
    else if (m.side === 'amazon' && _reportsPresence(m.text)) add('comment reports unit in repair', m.at, opts);
  }
  const st = _isObj(x.stage) ? x.stage : null;
  if (st && LATE_STAGES.includes(_s(st.value))) add('stage ' + st.value, st.at);

  // 5. An estimate or an approval on the case.
  const ap = _isObj(x.approval) ? x.approval : null;
  if (ap && ap.state && ap.state !== 'none') add('estimate ' + ap.state, ap.at);
  else {
    // Estimate facts keep their dates, so an estimate the dealer submits after this arrival is not prior presence.
    for (const e of Array.isArray(x.estimates) ? x.estimates : []) if (_isObj(e)) add('estimate on the case', e.at == null ? null : e.at);
  }

  if (!hits.length) return { firstArrivalAt: arrivedAt, alreadyPresent: false, since: null, basis: [] };
  const dated = hits.filter((h) => h.at != null).map((h) => h.at);
  return {
    firstArrivalAt: null, alreadyPresent: true, since: dated.length ? Math.min(...dated) : null,
    basis: [...new Set(hits.map((h) => h.basis))],
  };
}

module.exports = { arrivalState, IN_REPAIR_RE };
