'use strict';
/**
 * dealers/drivable.js — "Drivable?" for the DEALER WO ticket (DESIGN 9.2c). Pure: no requires, no I/O, no clock reads.
 *
 *   parseDrivable(text) -> 'No' | 'Yes' | null     NO patterns first, so "not drivable" is never a Yes
 *   drivableOf({dvir, row, notes, now}) -> {value:'Yes'|'No'|'Unknown', source:'dvir'|'issue'|'decisiv'|'keyword'|'safety'|'none', at}
 *
 * dvir: the result of a read-only open-DVIR call ({ok, open:[{condition}]}) or null. notes: [{text, at}] (the entries
 * fu-ledger parseNotes returns). The module never fetches; ticket-facts.prepare does the one DVIR call.
 * Trust order: DVIR, explicit statements (newest first), safety phrases, weak keywords, Unknown. Never a default Yes.
 */

const NO_RES = [
  /\b(?:not|non|un)[\s-]?(?:\w+\s+)?(?:drivable|driveable)\b/i,
  /\b(?:can'?t|cannot|can not|unable to|not able to)\s+(?:be\s+)?(?:driven|drive|move|moved)\b/i,
  /\b(?:needs?|requires?)\s+(?:a\s+)?tow(?:ed|ing)?\b/i,
  /\btow\s+(?:is\s+)?(?:required|needed)\b/i,
  /\bdrive-?able\s*[:-]\s*no\b/i,
];
const YES_RES = [
  /\bdrive-?able\s*[:-]\s*yes\b/i,
  /\b(?:drivable|driveable)\b/i,
  /\bcan\s+be\s+driven\b/i,
  /\bable\s+to\s+drive\b/i,
];
const DECISIV_RE = /\bdrive-?able\s*[:-]\s*(?:no|yes)\b/i;
const SAFETY_RE = /\b(self[\s-]?accelerat\w*|brakes?\s+(?:are\s+)?(?:inoperable|inoperative|failed|out)|no\s+brakes|loss\s+of\s+brakes?|steering\s+(?:failure|loss)|uncontrolled\s+accelerat\w*)\b/i;
const KEYWORD_RE = /\b(accident|collision|no start|won'?t start|wont start|tow(?:ed|ing)?|inoperable|inoperative|severe damage)\b/i;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const TEXT_MAX = 2000;

function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const t = Date.parse(_s(v));
  return Number.isFinite(t) ? t : 0;
}
function _prep(text) { return _s(text).replace(CTRL_RE, ' ').toLowerCase().slice(0, TEXT_MAX); }

/** 'No' on any NO pattern, else 'Yes' on a YES pattern, else null. */
function parseDrivable(text) {
  const t = _prep(text);
  if (!t.trim()) return null;
  if (NO_RES.some((re) => re.test(t))) return 'No';
  if (YES_RES.some((re) => re.test(t))) return 'Yes';
  return null;
}

function _dvirOf(dvir) {
  if (!_isObj(dvir) || dvir.ok === false || !Array.isArray(dvir.open) || !dvir.open.length) return null;
  const items = dvir.open.filter(_isObj);
  if (items.some((i) => _s(i.condition).toUpperCase() === 'NOT_DRIVABLE')) return 'No';
  if (items.length && items.every((i) => _s(i.condition).toUpperCase() === 'DRIVABLE')) return 'Yes';
  return null;
}

function drivableOf(input) {
  const x = _isObj(input) ? input : {};
  const row = _isObj(x.row) ? x.row : {};
  const dv = _dvirOf(x.dvir);
  if (dv) return { value: dv, source: 'dvir', at: null };

  const wrAt = _ms(row.wrCreatedAt || row.created);
  const cands = [];
  for (const k of ['issueDetails', 'issueSummary', 'wrTitle']) {
    const v = parseDrivable(row[k]);
    if (v) cands.push({ value: v, at: wrAt, source: 'issue' });
  }
  for (const n of Array.isArray(x.notes) ? x.notes : []) {
    if (!_isObj(n)) continue;
    const v = parseDrivable(n.text);
    if (v) cands.push({ value: v, at: _ms(n.at) || wrAt, source: DECISIV_RE.test(_s(n.text)) ? 'decisiv' : 'issue' });
  }
  if (cands.length) {
    // Newest first; on equal times NO beats YES, and a Decisiv note beats issue text.
    cands.sort((a, b) => (b.at - a.at)
      || ((b.value === 'No' ? 1 : 0) - (a.value === 'No' ? 1 : 0))
      || ((b.source === 'decisiv' ? 1 : 0) - (a.source === 'decisiv' ? 1 : 0)));
    const w = cands[0];
    return { value: w.value, source: w.source, at: w.at || null };
  }

  const weak = [_s(row.lifecycleReason), _s(row.issueDetails), _s(row.issueSummary), _s(row.wrTitle)].join(' \n ').replace(CTRL_RE, ' ');
  if (SAFETY_RE.test(weak)) return { value: 'No', source: 'safety', at: null };
  if (KEYWORD_RE.test(weak)) return { value: 'No', source: 'keyword', at: null };
  return { value: 'Unknown', source: 'none', at: null };
}

/** The field text: "No · DVIR", "Yes · issue text", "Unknown – confirm"; an override shows "· you". */
function drivableLabel(d, override) {
  if (override === 'Yes' || override === 'No') return override + ' \u00B7 you';
  if (override === 'Unknown') return 'Unknown \u2013 confirm';
  const v = _isObj(d) ? d : {};
  if (v.value !== 'Yes' && v.value !== 'No') return 'Unknown \u2013 confirm';
  const src = { dvir: 'DVIR', issue: 'issue text', decisiv: 'Decisiv note', keyword: 'keyword', safety: 'safety' }[v.source] || 'unknown';
  return v.value + ' \u00B7 ' + src;
}

module.exports = { parseDrivable, drivableOf, drivableLabel };
