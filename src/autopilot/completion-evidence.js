'use strict';
/**
 * autopilot/completion-evidence.js — the shared "is this repair-complete claim credible?" rule
 * (repair timeline design §11.1, mandatory fix MF-1, approval §28.1). Pure: no I/O, no clock reads,
 * no module imports. Callers pass the row, the decisivCaseCache entry they already hold (or null)
 * and the parsed notes (fu-ledger parseNotes output: [{ at, author, location, side, text }]).
 *
 * A tow-request template ("FAS HAS CONFIRMED WITH POC THAT UNIT IS READY FOR PICK UP …"), our own
 * ask ("please confirm whether repairs are complete") or an Uptime Center tow-assignment note is
 * never read as a finished repair. The Uptime Center coordinates the case; only the servicing
 * dealer's own notes count as arrival or repair evidence.
 */

const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;

const TOW_TEMPLATE_MARKERS = Object.freeze([
  /FAS HAS CONFIRMED WITH POC/i, /READY FOR PICK\s*-?\s*UP/i, /Unit\s+Drive-?able\s*:/i,
  /Unit\s+ready\s*:\s*(YES|NO)/i, /Location\s*:\s*[A-Z]{3}\d{1,2}\s*@/i, /Please\s+assign\s+to\b/i,
  /Amazon\s+POC\b/i, /EMS\s+Case\s+Update/i,
]);
const ASK_RE = /\b(whether|please (confirm|advise|let us know)|can you|could you|confirm (if|whether))\b/i;
// MF-1: tow-assignment / tow-logistics wording (live 321908 "… will be towing unit").
const TOW_LOGISTICS_RE = /\b(will be towing|tow(ing)? (company|provider) assigned|assigned to .* tow|tow (eta|scheduled))\b/i;
const STAGE_TEXT_RE = /approval requested for the estimate|repair status set to|case status set to (checked in|in diagnosis|in repair|asset ready)|\basset is ready\b/i;
const NOT_DEALER_LOC_RE = /uptime|^amazon/i;
const TOW_IN_PROCESS_RE = /\bTOW\s+TO\s+(?:SHOP|DEALER)(?:\s*\/\s*(?:SHOP|DEALER))?\b[^\n]{0,80}\bin\s+process\b/i;
// Tow done: "TOW: amz-… completed 10/20", "unit has been towed", "towed to shop". A return tow never counts.
const TOW_DONE_RE = /(?<!return\s)\btow\s*:?\s*(?:#?\s*amz-[a-z0-9]+\s+)?(?:is\s+|was\s+|has\s+been\s+)?completed?\b|\b(?:has been|have been|was) towed\b(?!\s+back)|\btowed (?:in|to (?:the )?(?:shop|dealer))\b/i;
const PICKUP_RE = /\b(picked up|en route|in transit to)\b/i;
const PICKUP_FUTURE_RE = /\b(to be|will be|can be|be) picked up\b/i;
const EST_URL_RE = /https?:\/\/(?:volvopg\.asist|pssmfleet|paccarpg)\.decisiv\.net\/fleet\/estimates\/(\d+)/i;
const DTNA_URL_RE = /^https:\/\/dtna\.my\.site\.com\/Servicetracker\/s\/case\//i;
const STAGES = Object.freeze(['arrival', 'diagnosis', 'approval', 'repair', 'ready']);
const REL_LINE_RE = /^\s*(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\s*-\s*[^:\n]{1,80}:\s*(.*)$/;

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _notes(notes) { return (Array.isArray(notes) ? notes : []).filter((n) => _isObj(n) && Number.isFinite(n.at)); }

/** isTowRequestTemplate(text) -> true when at least two template markers match. */
function isTowRequestTemplate(text) {
  const t = _s(text);
  if (!t) return false;
  let n = 0;
  for (const re of TOW_TEMPLATE_MARKERS) if (re.test(t) && ++n >= 2) return true;
  return false;
}
/** isAskSentence(sentence) -> true for a question or a request to confirm (never for a plain claim). */
function isAskSentence(sentence) {
  const t = _s(sentence).trim();
  return !!t && (ASK_RE.test(t) || /\?\s*$/.test(t));
}

function _openTowWr(row) {
  return (Array.isArray(row._secondaryWRs) ? row._secondaryWRs : []).some((w) => _isObj(w) && !_s(w.completed).trim()
    && !/complete|closed|cancel/i.test(_s(w.serviceState))
    && /\btow/i.test([w.vendor, w.issueDetails, w.serviceCategory, w._wrType].map(_s).join(' ')));
}
/** offsiteDealer(row) -> true when the repair is at an off-site dealer (not a yard / mobile repair). */
function offsiteDealer(row) {
  const r = _isObj(row) ? row : {};
  for (const u of [r.offsiteShopEventUrl, r.savedOffsiteUrl, r.asistSrUrl]) {
    const s = _s(u).trim();
    if (EST_URL_RE.test(s) || DTNA_URL_RE.test(s)) return true;
  }
  return r.lifecycleReason === 'Offsite Shop Repair' || _openTowWr(r);
}
/** dealerAuthored(n) -> a note written by the servicing dealer (MF-1: never Uptime, Amazon or tow logistics). */
function dealerAuthored(n) {
  return _isObj(n) && n.side === 'dealer' && !NOT_DEALER_LOC_RE.test(_s(n.location).trim())
    && !isTowRequestTemplate(n.text) && !TOW_LOGISTICS_RE.test(_s(n.text));
}
function _stageNote(n) {
  if (!STAGE_TEXT_RE.test(_s(n.text))) return false;
  if (dealerAuthored(n)) return true;
  // Stage text relayed by the OEM / Uptime desk comes from the dealer's case; tow logistics never count.
  const oemLike = n.side === 'oem' || (n.side === 'dealer' && /uptime/i.test(_s(n.location)));
  return oemLike && !isTowRequestTemplate(n.text) && !TOW_LOGISTICS_RE.test(_s(n.text));
}
function _apiStageArrivalOrLater(row) {
  if (STAGES.includes(_s(row.offsiteStage).trim().toLowerCase())) return true;
  const h = Array.isArray(row.offsiteStageHistory) ? row.offsiteStageHistory : [];
  return h.some((e) => _isObj(e) && STAGES.includes(_s(e.stage).trim().toLowerCase()));
}
function _relayLines(row) {
  return _s(row.fullConversation).replace(/\r/g, '').split('\n');
}
function _towCompletedFact(row, notes) {
  if (_relayLines(row).some((l) => TOW_DONE_RE.test(l))) return true;
  return notes.some((n) => n.side !== 'amazon' && TOW_DONE_RE.test(_s(n.text)));
}

/** arrivalEvidence(row, dcEntry, notes) -> true when the unit reached the dealer (or the dealer is working the case). */
function arrivalEvidence(row, dcEntry, notes) {
  const r = _isObj(row) ? row : {};
  const ns = _notes(notes);
  const towAt = Math.max(0, ...ns.filter((n) => isTowRequestTemplate(n.text)).map((n) => n.at));
  const dealerAfterTow = ns.some((n) => n.at > towAt && dealerAuthored(n));
  const stageText = ns.some((n) => n.at > towAt && _stageNote(n));
  return _apiStageArrivalOrLater(r)
    || !!(_isObj(dcEntry) && dcEntry.checkedInAt)
    || !!r.decisivCheckedInAt
    || _towCompletedFact(r, ns)
    || !!(_isObj(r.rtLocation) && r.rtLocation.everAtDealer)
    || dealerAfterTow || stageText;
}

function _mdMs(mm, dd, refMs) {
  if (!Number.isFinite(refMs)) return null;
  let y = new Date(refMs).getUTCFullYear();
  let t = Date.UTC(y, mm - 1, dd);
  if (t > refMs + 2 * DAY) { y -= 1; t = Date.UTC(y, mm - 1, dd); }
  return Number.isFinite(t) ? t : null;
}

/** towPending({ row, dcEntry, notes, now }) -> { pending, since, reasons[] } (evidence at or before now). */
function towPending(input) {
  const x = _isObj(input) ? input : {};
  const r = _isObj(x.row) ? x.row : {};
  const now = Number.isFinite(x.now) ? x.now : null;
  const upTo = now == null ? Infinity : now;
  const ns = _notes(x.notes).filter((n) => n.at <= upTo);
  const reasons = [];
  const at = [];
  const tpl = ns.filter((n) => isTowRequestTemplate(n.text));
  if (tpl.length) { reasons.push('tow_template'); at.push(Math.min(...tpl.map((n) => n.at))); }
  const ref = now != null ? now : _ms(r.created);
  for (const l of _relayLines(r)) {
    if (!TOW_IN_PROCESS_RE.test(l)) continue;
    const m = REL_LINE_RE.exec(l);
    const t = m ? _mdMs(+m[1], +m[2], ref) : null;
    if (t != null && t > upTo) continue;
    if (!reasons.includes('tow_in_process')) reasons.push('tow_in_process');
    if (t != null) at.push(t);
  }
  if (_openTowWr(r)) {
    reasons.push('tow_wr');
    for (const w of r._secondaryWRs) { const t = _isObj(w) ? _ms(w.created) : null; if (t != null && t <= upTo) at.push(t); }
  }
  const none = { pending: false, since: null, reasons: [] };
  if (!reasons.length || _towCompletedFact(r, ns) || arrivalEvidence(r, x.dcEntry, ns)) return none;
  return { pending: true, since: at.length ? Math.min(...at) : null, reasons };
}

/** leftYardEvidence(row, notes) -> true only when location or tow evidence shows the unit left the yard (§28.1). */
function leftYardEvidence(row, notes) {
  const r = _isObj(row) ? row : {};
  const rl = _isObj(r.rtLocation) ? r.rtLocation : null;
  if (rl && (rl.cls === 'IN_TRANSIT' || rl.leftYard === true || Number.isFinite(rl.leftYardAt) || rl.lastTransition === 'left_yard'
    || (Array.isArray(rl.transitions) && rl.transitions.some((t) => t === 'left_yard' || (_isObj(t) && (t.kind === 'left_yard' || t.event === 'left_yard')))))) return true;
  return _notes(notes).some((n) => (/uptime|tow/i.test(_s(n.location)) || /tow/i.test(_s(n.author)))
    && PICKUP_RE.test(_s(n.text)) && !PICKUP_FUTURE_RE.test(_s(n.text)) && !isTowRequestTemplate(n.text));
}

const COMPLETION_PHRASE_RE = /\brepairs?\s+(?:is|are|has\s+been|have\s+been|were|was)\s+complete[d]?\b|\bcomplete[d]?\b|ready\s+for\s+pick\s*-?\s*up|\basset\s+(?:is\s+)?ready\b|\bunit\s+is\s+ready\b|\brepaired\b/i;
// The sentences of text that carry a completion phrase ('?' stays with its sentence).
function _completionSentences(text) {
  const parts = _s(text).split(/(?<=[.!?;])\s+|\n+/);
  return parts.filter((p) => COMPLETION_PHRASE_RE.test(p));
}
// ASK: every sentence that carries the completion phrase is a question or a request to confirm.
function _askClaim(text) {
  const ss = _completionSentences(text);
  return ss.length > 0 && ss.every(isAskSentence);
}

/**
 * completionCheck({ row, dcEntry, notes, claimAt, claimSide, claimText, claimSource, now })
 *   -> { credible, reasons: [codes] }
 * With no claim (no claimAt and no claimText) only TOW_PENDING, NO_ARRIVAL and AT_YARD_NEVER_DEALER
 * are evaluated. claimSource 'relay' marks a Relay comment claim (Amazon side by nature), which is
 * not checked for AUTHOR_NOT_DEALER.
 */
function completionCheck(input) {
  const x = _isObj(input) ? input : {};
  const r = _isObj(x.row) ? x.row : {};
  const ns = _notes(x.notes);
  const now = Number.isFinite(x.now) ? x.now : null;
  const claimAt = Number.isFinite(x.claimAt) ? x.claimAt : null;
  const hasClaim = claimAt != null || !!_s(x.claimText).trim();
  const reasons = [];
  if (hasClaim) {
    const text = _s(x.claimText);
    if (isTowRequestTemplate(text)) reasons.push('TOW_TEMPLATE');
    if (_askClaim(text)) reasons.push('ASK');
    if (x.claimSide === 'amazon' && x.claimSource !== 'relay') reasons.push('AUTHOR_NOT_DEALER');
  }
  const at = claimAt != null ? claimAt : now;
  if (towPending({ row: r, dcEntry: x.dcEntry, notes: ns, now: at }).pending) reasons.push('TOW_PENDING');
  if (offsiteDealer(r) && !arrivalEvidence(r, x.dcEntry, ns)) {
    reasons.push('NO_ARRIVAL');
    const rl = _isObj(r.rtLocation) ? r.rtLocation : null;
    const fixAt = rl ? _ms(rl.fixAt) : null;
    if (rl && rl.cls === 'AT_YARD' && fixAt != null && now != null && now - fixAt <= DAY) reasons.push('AT_YARD_NEVER_DEALER');
  }
  if (hasClaim && claimAt != null) {
    const created = _ms(r.created);
    if (created != null && created > claimAt + MIN) reasons.push('WR_AFTER_CLAIM');
  }
  return { credible: reasons.length === 0, reasons };
}

module.exports = {
  TOW_TEMPLATE_MARKERS, TOW_LOGISTICS_RE, STAGE_TEXT_RE, isTowRequestTemplate, isAskSentence, offsiteDealer,
  dealerAuthored, arrivalEvidence, towPending, completionCheck, leftYardEvidence,
};
