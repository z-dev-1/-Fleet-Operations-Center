'use strict';
/**
 * autopilot/out-of-scope.js — 1P out-of-scope detection (autopilot defects FIX-PLAN item 9). Pure: no I/O, no clock
 * reads; requires only sibling autopilot modules.
 *
 * outOfScopeOf({ row, relayMsgs, journey }) -> {
 *   hit, wrId, vendor, vendorKey, signals[], quote, at, open, createdAt, suppress, dealerSuccessor }
 *
 * It scans two places, and only WRs whose kindOf is '1P' (TA, AMERIT, KOONER, COX, GOODYEAR, VELOCITI):
 *   - the row's primary WR: its external vendor Relay messages (fu-ledger isExternalVendorMsg) and its Internal Only
 *     comments (relayMsgs, from fu-ledger.relayMessages);
 *   - the digests of retired 1P journey members (row.journey). This is the only place a vendor comment posted after
 *     the WR completed shows up (324040: COX commented one second after its WR completed).
 * Signals: a vendor signal (VENDOR_SIGNAL_RE) in an external vendor message; Internal Only "AFP Dealer Referral";
 * Internal Only "Repair Complete: No" together with "Not Eligible", or isRepairComplete === false on a completed 1P WR.
 * Hit: at least one vendor signal, or AFP Dealer Referral together with Repair Complete: No. An Internal Only comment
 * that says "tow to dealer" is never a vendor signal.
 *
 * dealerSuccessor: the id of a dealer WR (kindOf 'dealer', not cancelled) in the journey, on the row or among its
 * secondaries, created after the 1P WR; null when there is none. suppress: the row's primary WR is a 1P WR of the
 * same vendor, so vendor ETR / status asks on this row would go to that vendor.
 */

const WK = require('./wr-kind');
const L = require('./fu-ledger');

const VENDOR_SIGNAL_RE = /tow(ed)?\s+to\s+(a\s+)?dealer(ship)?|can\s*not\s+proceed|unable\s+to\s+(proceed|repair)|internal\s+engine|needs?\s+(an?\s+)?(oem\s+)?dealer/i;
const AFP_RE = /AFP\s+Dealer\s+Referral/i;
const REPAIR_NO_RE = /Repair\s+Complete:\s*No\b/i;
const NOT_ELIGIBLE_RE = /Not\s+Eligible/i;
const QUOTE_MAX = 200;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const SIGNALS = Object.freeze({
  VENDOR: 'vendor_out_of_scope', AFP: 'afp_dealer_referral', REPAIR_NO: 'repair_complete_no',
  NOT_ELIGIBLE: 'reactivation_not_eligible', RC_FALSE: 'is_repair_complete_false',
});
const NONE = Object.freeze({
  hit: false, wrId: null, vendor: null, vendorKey: null, signals: Object.freeze([]), quote: null, at: null, open: false,
  createdAt: null, suppress: false, dealerSuccessor: null,
});

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }

/** quoteOf(text) -> the sentence holding the first vendor signal onward, one line, no email / phone, <= 200 chars. */
function quoteOf(text) {
  const t = _s(text).replace(EMAIL_RE, '[email]').replace(PHONE_RE, '[phone]').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const m = VENDOR_SIGNAL_RE.exec(t);
  let start = 0;
  if (m) {
    for (let i = m.index - 1; i > 0; i--) {
      if (/[.!?]/.test(t[i]) && t[i + 1] === ' ') { start = i + 2; break; }
    }
  }
  const q = t.slice(start);
  return q.length > QUOTE_MAX ? q.slice(0, QUOTE_MAX - 1) + '\u2026' : q;
}

function _completed(w) {
  if (!_isObj(w) || WK.isCancelled(w)) return false;
  if (_s(w.completedAt || w.completed).trim()) return true;
  return /complet|closed/i.test(_s(w.status || w.serviceState));
}
function _internalSignals(texts, rcFalse) {
  const out = [];
  if (texts.some((t) => AFP_RE.test(t))) out.push(SIGNALS.AFP);
  if (texts.some((t) => REPAIR_NO_RE.test(t)) && texts.some((t) => NOT_ELIGIBLE_RE.test(t))) out.push(SIGNALS.REPAIR_NO, SIGNALS.NOT_ELIGIBLE);
  if (rcFalse) out.push(SIGNALS.RC_FALSE);
  return out;
}
function _isHit(signals) {
  if (signals.includes(SIGNALS.VENDOR)) return true;
  return signals.includes(SIGNALS.AFP) && (signals.includes(SIGNALS.REPAIR_NO) || signals.includes(SIGNALS.RC_FALSE));
}

// The row's primary WR, when it is a 1P WR: its external vendor messages and its Internal Only comments.
function _primaryFinding(row, relayMsgs) {
  const wrId = _s(row.workRequestId).trim();
  if (!wrId || WK.kindOf(row) !== '1P') return null;
  const msgs = (Array.isArray(relayMsgs) ? relayMsgs : []).filter(_isObj);
  const vendorMsgs = msgs.filter((m) => L.isExternalVendorMsg(m) && VENDOR_SIGNAL_RE.test(_s(m.text)));
  const internal = msgs.filter((m) => m.internal === true);
  const signals = vendorMsgs.length ? [SIGNALS.VENDOR] : [];
  for (const k of _internalSignals(internal.map((m) => _s(m.text)), row.isRepairComplete === false && _completed(row))) signals.push(k);
  if (!_isHit(signals)) return null;
  const last = vendorMsgs.length ? vendorMsgs[vendorMsgs.length - 1] : null;
  const flagAt = internal.filter((m) => AFP_RE.test(_s(m.text)) || REPAIR_NO_RE.test(_s(m.text))).map((m) => m.at).filter(Number.isFinite);
  return {
    wrId, vendor: _s(row.vendor).trim() || WK.vendorKeyOf(row), vendorKey: WK.vendorKeyOf(row), signals,
    quote: last ? quoteOf(last.text) : null, at: last ? last.at : (flagAt.length ? Math.max(...flagAt) : null),
    open: WK.isOpen(row), createdAt: WK.createdAtOf(row),
  };
}

// A retired 1P journey member: its digest (last external vendor comment + Internal Only flags) and final state.
function _memberFinding(m) {
  if (!_isObj(m) || !(m.retiredAt || m.held) || !_s(m.wrId).trim()) return null;
  if ((m.kind || WK.kindOf(m)) !== '1P') return null;
  const dg = _isObj(m.digest) ? m.digest : {};
  const vc = _isObj(dg.vendorComment) ? dg.vendorComment : null;
  const flags = Array.isArray(dg.flags) ? dg.flags : [];
  const vendorHit = !!vc && VENDOR_SIGNAL_RE.test(_s(vc.text));
  const signals = vendorHit ? [SIGNALS.VENDOR] : [];
  if (flags.includes('AFP_DEALER_REFERRAL')) signals.push(SIGNALS.AFP);
  if (flags.includes('REPAIR_COMPLETE_NO') && flags.includes('REACTIVATION_NOT_ELIGIBLE')) signals.push(SIGNALS.REPAIR_NO, SIGNALS.NOT_ELIGIBLE);
  if (m.isRepairComplete === false && _completed(m)) signals.push(SIGNALS.RC_FALSE);
  if (!_isHit(signals)) return null;
  return {
    wrId: _s(m.wrId).trim(), vendor: _s(m.vendor).trim(), vendorKey: WK.vendorKeyOf(m), signals,
    quote: vendorHit ? quoteOf(vc.text) : null, ro: _s(m.ro).trim() || null,
    at: vendorHit && _ms(vc.at) != null ? _ms(vc.at) : (_ms(m.completedAt) != null ? _ms(m.completedAt) : _ms(m.retiredAt)),
    open: false, createdAt: WK.createdAtOf(m),
  };
}

/** dealerSuccessorOf({ row, journey, sinceMs }) -> the id of a non-cancelled dealer WR created after sinceMs, or null. */
function dealerSuccessorOf(x) {
  const o = _isObj(x) ? x : {};
  const row = _isObj(o.row) ? o.row : {};
  const members = _isObj(o.journey) && Array.isArray(o.journey.members) ? o.journey.members : [];
  const since = Number.isFinite(o.sinceMs) ? o.sinceMs : null;
  const cands = members.filter(_isObj).concat(_s(row.workRequestId).trim() ? [row] : [], Array.isArray(row._secondaryWRs) ? row._secondaryWRs.filter(_isObj) : []);
  for (const w of cands) {
    const id = WK.idOf(w);
    if (!id || WK.isCancelled(w)) continue;
    // A journey member carries its kind; a row or secondary card is classified here.
    const kind = w.kind && w.wrId ? w.kind : WK.kindOf(w);
    if (kind !== 'dealer') continue;
    const at = WK.createdAtOf(w);
    if (since != null && at != null && at < since) continue;
    return id;
  }
  return null;
}

/** outOfScopeOf({ row, relayMsgs, journey }) -> the finding (see the header); { hit:false, ... } when there is none. */
function outOfScopeOf(x) {
  const o = _isObj(x) ? x : {};
  const row = _isObj(o.row) ? o.row : {};
  const journey = _isObj(o.journey) ? o.journey : (_isObj(row.journey) ? row.journey : null);
  let f = _primaryFinding(row, o.relayMsgs);
  if (!f) {
    // The primary WR's own retired member is scanned too: its digest can hold a comment the row no longer shows.
    const members = journey && Array.isArray(journey.members) ? journey.members : [];
    for (const m of members) {
      const c = _memberFinding(m);
      if (c && (!f || (c.at || 0) > (f.at || 0))) f = c;
    }
  }
  if (!f) return Object.assign({}, NONE, { signals: [] });
  const suppress = _s(row.workRequestId).trim() !== '' && WK.kindOf(row) === '1P' && WK.vendorKeyOf(row) === f.vendorKey;
  return Object.assign({ hit: true }, f, { suppress, dealerSuccessor: dealerSuccessorOf({ row, journey, sinceMs: f.createdAt }) });
}

module.exports = { VENDOR_SIGNAL_RE, SIGNALS, QUOTE_MAX, outOfScopeOf, dealerSuccessorOf, quoteOf };
