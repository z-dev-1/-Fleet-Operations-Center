'use strict';
/**
 * autopilot/dealer-trigger.js — more dealer-ticket triggers (TASK REQUIRED ADDITION 9 and FINDING 9b). Pure: no I/O, no
 * clock reads; requires only sibling autopilot modules.
 *
 * A unit's WR needs a dealer ticket for the MCS Buddy when it is Cancelled, Vendor rejected, or ended as Cannot Complete
 * (out of scope), read from the WR status AND from the notes (journey digests, repairTimeline, asistNotes, savedNotes,
 * the Relay conversation).
 *
 *   terminalReasonOf(wr) -> 'cancelled' | 'vendor_rejected' | 'cannot_complete' | null     one WR (row, secondary or journey member)
 *   ticketWrOf(row, journey, trig?) -> { wrId, vendor, ro, serviceUrl, member }            the RIGHT WR for the ticket (9b rule 1)
 *   triggerOf({ row, journey, now }) -> { hit, kind, signals[], wrId, vendor, ro, at, createdAt, quote, namedDealerHint, source }
 *   namedDealerOf(text) -> string | null                                                    the dealer a note names ("spoke with Gabrielli in Bloomsbury nj")
 *
 * kind: 'cancelled' | 'vendor_rejected' | 'cannot_complete' | 'out_of_scope' (notes only).
 */

const WK = require('./wr-kind');

const CANCEL_RE = /cancel/i;
const REJECT_RE = /reject/i;
const CC_RE = /cannot\s+complete|\(CC\)/i;
const CC_REASON_RE = /selected\s+reason:\s*([^.\n]*)/i;
const REPAIR_COMPLETE_RE = /repair(?:s)?\s+complete/i;
const NOTE_RES = Object.freeze([
  /out[\s-]of[\s-]scope/i,
  /requires?\s+dealer(?:[\s-]level)?\s+repair/i,
  /needs?\s+to\s+go\s+to\s+(?:the\s+)?dealer/i,
  /vendor\s+(?:has\s+)?rejected/i,
  /\b(?:work\s+order|WO|WR)\s+(?:was\s+)?(?:rejected|cancel+ed)\b/i,
]);
const SIGNAL = Object.freeze({
  cancelled: 'wr_cancelled', vendor_rejected: 'vendor_rejected', cannot_complete: 'cannot_complete', out_of_scope: 'notes_out_of_scope',
});
const NOTE_FIELDS = Object.freeze(['repairTimeline', 'asistNotes', 'savedNotes', 'fullConversation']);
const QUOTE_MAX = 200;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _clean(text) {
  const t = _s(text).replace(EMAIL_RE, '[email]').replace(PHONE_RE, '[phone]').replace(/\s+/g, ' ').trim();
  return t.length > QUOTE_MAX ? t.slice(0, QUOTE_MAX - 1) + '\u2026' : t;
}
function _planned(w) { return WK.isPlanned(w); }
function _status(w) { return _s(w.status || w.serviceState); }

/** A Cannot Complete comment whose selected reason is not repair-complete. */
function _ccReasonOf(text) {
  const t = _s(text);
  if (!CC_RE.test(t)) return false;
  const m = CC_REASON_RE.exec(t);
  return !(m && REPAIR_COMPLETE_RE.test(m[1]));
}

/** terminalReasonOf(wr) -> the terminal-but-unresolved reason of one WR, or null. A PLANNED WR never counts. */
function terminalReasonOf(wr) {
  const w = _isObj(wr) ? wr : {};
  if (_planned(w) || WK.isTow(w)) return null;
  const st = _status(w) + ' ' + _s(w.subState);
  if (CANCEL_RE.test(st)) return 'cancelled';
  if (REJECT_RE.test(st)) return 'vendor_rejected';
  const vc = _isObj(w.digest) && _isObj(w.digest.vendorComment) ? w.digest.vendorComment : null;
  if (vc && _ccReasonOf(vc.text)) return 'cannot_complete';
  return null;
}

/** The dealer a note names, as a short search hint, or null. */
function namedDealerOf(text) {
  const t = _s(text).replace(/\s+/g, ' ');
  let m = /((?:[A-Z][\w&'.-]*)(?:\s+[A-Z][\w&'.-]*){0,3})\s+[Cc]onfirmed\s+as\s+(?:the\s+)?receiving\s+dealer/.exec(t);
  if (m) return m[1].trim();
  m = /spoke\s+(?:with|to)\s+([A-Za-z0-9&'.-]+(?:\s+[A-Za-z0-9&'.-]+)?)\s+(?:in|at)\s+([A-Za-z.]+(?:\s+[A-Za-z.]+)?)/i.exec(t);
  if (m) return (m[1] + ' ' + m[2]).trim();
  return null;
}

function _noteLines(row) {
  const out = [];
  for (const k of NOTE_FIELDS) {
    for (const line of _s(row[k]).split(/\r?\n/)) { const l = line.trim(); if (l) out.push(l); }
  }
  return out;
}
function _members(journey) {
  return _isObj(journey) && Array.isArray(journey.members) ? journey.members.filter(_isObj) : [];
}

/**
 * ticketWrOf(row, journey, trig) -> the WR the ticket is about. Order (9b): the member carrying the trigger (trig.wrId),
 * then journey.trackedWrId, then row.workRequestId unless it is PLANNED, then an unplanned non-tow secondary, then the row's.
 * Never a PLANNED WR while an unplanned repair WR exists.
 */
function ticketWrOf(row, journey, trig) {
  const r = _isObj(row) ? row : {};
  const j = _isObj(journey) ? journey : (_isObj(r.journey) ? r.journey : null);
  const members = _members(j);
  const pickMember = (id) => members.find((m) => WK.idOf(m) === id) || null;
  const rowId = _s(r.workRequestId).trim();
  const fromMember = (m) => ({
    wrId: WK.idOf(m), vendor: _s(m.vendorName || m.vendor).trim(), ro: _s(m.ro).split(/[;,]/)[0].trim(),
    serviceUrl: _urlFor(r, WK.idOf(m)), member: m,
  });
  const tid = trig && _s(trig.wrId).trim();
  if (tid) {
    const m = pickMember(tid);
    if (m) return fromMember(m);
    if (tid === rowId) return { wrId: rowId, vendor: _s(r.vendor).trim(), ro: _roOf(r.vendorWorkOrderId), serviceUrl: _urlFor(r, rowId), member: null };
  }
  const tracked = j && _s(j.trackedWrId).trim();
  if (tracked) {
    const m = pickMember(tracked);
    if (m && !_planned(m)) return fromMember(m);
  }
  if (rowId && !_planned(r)) return { wrId: rowId, vendor: _s(r.vendor).trim(), ro: _roOf(r.vendorWorkOrderId), serviceUrl: _urlFor(r, rowId), member: null };
  for (const w of Array.isArray(r._secondaryWRs) ? r._secondaryWRs.filter(_isObj) : []) {
    if (_planned(w) || WK.isTow(w) || !WK.idOf(w)) continue;
    return { wrId: WK.idOf(w), vendor: _s(w.vendor).trim(), ro: _roOf(w.vendorWorkOrderId), serviceUrl: _urlFor(r, WK.idOf(w)), member: null };
  }
  return { wrId: rowId, vendor: _s(r.vendor).trim(), ro: _roOf(r.vendorWorkOrderId), serviceUrl: _s(r.serviceUrl).trim() || null, member: null };
}
function _roOf(v) { return _s(Array.isArray(v) ? v[0] : v).split(/[;,]/)[0].trim(); }
/** The AAP WR link of a WR id, from the row's own serviceUrl (…/service/<id>). */
function _urlFor(row, wrId) {
  const u = _s(row && row.serviceUrl).trim();
  if (!wrId) return null;
  if (!u) return 'https://aap-na.corp.amazon.com/v2/service/' + encodeURIComponent(wrId);
  return /\/service\/[^/?#\s]+$/.test(u) ? u.replace(/[^/?#\s]+$/, encodeURIComponent(wrId)) : null;
}

const NONE = Object.freeze({
  hit: false, kind: null, signals: Object.freeze([]), wrId: null, vendor: null, ro: null, at: null, createdAt: null, quote: null,
  namedDealerHint: null, source: null,
});

/** triggerOf({ row, journey, now }) -> the finding (see the header); { hit:false, ... } when there is none. */
function triggerOf(x) {
  const o = _isObj(x) ? x : {};
  const row = _isObj(o.row) ? o.row : {};
  const journey = _isObj(o.journey) ? o.journey : (_isObj(row.journey) ? row.journey : null);
  const found = [];

  // 1. Journey members (status, then the vendor's last comment).
  for (const m of _members(journey)) {
    if (_planned(m) || WK.isTow(m) || (m.kind && m.kind === 'tow')) continue;
    const kind = terminalReasonOf(m);
    const vc = _isObj(m.digest) && _isObj(m.digest.vendorComment) ? m.digest.vendorComment : null;
    const text = vc ? _s(vc.text) : '';
    if (kind) {
      found.push({ kind, source: 'journey', wrId: WK.idOf(m), vendor: _s(m.vendorName || m.vendor).trim(), ro: _s(m.ro).split(/[;,]/)[0].trim(),
        at: (vc && _ms(vc.at)) || _ms(m.completedAt) || _ms(m.retiredAt), createdAt: WK.createdAtOf(m), text });
    } else if (text && NOTE_RES.some((re) => re.test(text))) {
      found.push({ kind: 'out_of_scope', source: 'journey', wrId: WK.idOf(m), vendor: _s(m.vendorName || m.vendor).trim(), ro: _s(m.ro).split(/[;,]/)[0].trim(),
        at: _ms(vc.at) || _ms(m.completedAt), createdAt: WK.createdAtOf(m), text });
    }
  }
  // 2. The row's own primary WR status (a planned primary never counts).
  const own = terminalReasonOf(row);
  if (own) {
    found.push({ kind: own, source: 'status', wrId: _s(row.workRequestId).trim(), vendor: _s(row.vendor).trim(), ro: _roOf(row.vendorWorkOrderId),
      at: null, createdAt: WK.createdAtOf(row), text: '' });
  }
  // 3. Notes (repairTimeline, asistNotes, savedNotes, the Relay conversation).
  const noteHit = _noteLines(row).filter((l) => NOTE_RES.some((re) => re.test(l)));
  const best = found.length ? found.slice().sort((a, b) => (b.at || 0) - (a.at || 0))[0] : null;
  let f = best;
  if (!f && noteHit.length) {
    const tw = ticketWrOf(row, journey, null);
    f = { kind: 'out_of_scope', source: 'notes', wrId: tw.wrId, vendor: tw.vendor, ro: tw.ro, at: null, createdAt: null, text: noteHit[noteHit.length - 1] };
  }
  if (!f) return Object.assign({}, NONE, { signals: [] });

  const pool = [f.text].concat(_noteLines(row), journey ? _members(journey).map((m) => (_isObj(m.digest) && _isObj(m.digest.vendorComment) ? _s(m.digest.vendorComment.text) : '')) : []);
  let hint = null;
  for (const t of pool.slice().reverse()) { hint = namedDealerOf(t); if (hint) break; }
  const signals = [SIGNAL[f.kind]];
  if (f.kind === 'cannot_complete' && NOTE_RES[0].test(f.text)) signals.push('vendor_out_of_scope');
  return {
    hit: true, kind: f.kind, signals, wrId: f.wrId || null, vendor: f.vendor || null, ro: f.ro || null,
    at: f.at != null ? f.at : null, createdAt: f.createdAt != null ? f.createdAt : null,
    quote: f.text ? _clean(f.text) : null, namedDealerHint: hint, source: f.source,
  };
}

module.exports = { terminalReasonOf, ticketWrOf, triggerOf, namedDealerOf, SIGNAL, NOTE_RES, QUOTE_MAX };
