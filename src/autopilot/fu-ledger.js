'use strict';
/**
 * autopilot/fu-ledger.js — what we said / asked and what the dealer said, on the Decisiv
 * side and the Relay side, plus the normalized facts and fingerprints the follow-up loop
 * dedupes on (off-site follow-up design §B5.5, §B6). Pure: no I/O. Message text is read
 * only by the anchored regexes here and is never returned in a fingerprint or stored.
 *
 * _conversationEntries, _classifyRelayAuthor and dtnaSideOf are local copies (the autopilot may not
 * require the dbr / repair-intel layers); parity tests pin them to the originals.
 */

const crypto = require('crypto');
const T = require('./fu-timing');
const TOW = require('./tow');
const WK = require('./wr-kind');

const MIN = 60 * 1000;
const DAY = T.DAY;
const PRIOR_MS = 3 * DAY;

// ── Decisiv note lines (decisiv_api.formatActivityLogs shape, UTC stamps) ──
const LINE_RE = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) ([^\n]{1,120}?)(?: \(([^\n]{1,120}?)\))?: (.*)$/;
// Our own template titles (template ids are built from the match, no title text is kept here).
const OUR_TITLE_RE = /(^|\s—\s)(UPDATE\sREQUEST|STATUS CHECK|ETR CONFIRMATION|FOLLOW-UP|PARTS UPDATE\sREQUEST|CONFIRMATION NEEDED)\b/;
const OEM_UPDATE_RE = /\bdealer\s+update\b|\bper\s+(the\s+)?dealer\b|\bcalled\b[^.]{0,80}\b(spoke|advised)\b|\b(dealer|shop)\s+(advised|states|confirmed)\b/i;
const TO_US_RE = /\b(please|pls|kindly)\s+(approve|authori[sz]e|advise( how to proceed)?|confirm (if|whether) (we|you|amazon))\b|\bhow (would you like|do you want) (us )?to proceed\b|\b(still )?waiting on (your )?(approval|authori[sz]ation|po|decision)\b|\bneed(s)? (your )?(approval|authori[sz]ation|a po|po|direction|decision)\b|\bapprove (the )?(estimate|repair|quote|supplement)\b/i;
const OFFSITE_ECHO_RE = /^\s*OFFSITE - /m;

function _num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }
function _s(v) { return v == null ? '' : String(v); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _events(block) { return _isObj(block) && Array.isArray(block.events) ? block.events.filter(_isObj) : []; }
function _facts(block) { return _isObj(block) && Array.isArray(block.facts) ? block.facts.filter(_isObj) : []; }
function _current(episode) {
  const start = episode && _num(episode.startMs);
  return (at, prior) => prior !== 'prior' && !(start != null && at != null && at < start - PRIOR_MS);
}

// ── Copy of src/dbr/fleet-dbr-evidence.conversationEntries (line 175) ──────
const CONV_ENTRY_MAX = 600;
const CONV_UNDATED_TAIL = 4000;
const ENTRY_START_RE = /^\s*(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)\s*-|^-\s/;
const ENTRY_RE = /^\s*(\d{1,2}\/\d{1,2}(?:\/\d{2,4})?)?\s*-\s*([^:\n]{1,80}?)\s*:\s*(.*)$/s;
const CONV_NOISE_RE = /yard location update/i;
const EMAIL_MARKER_ALL_RE = /\s*\[em:[0-9a-f]{8}\]/gi;
const LEAD_MD_RE = /^\s*\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\s*-?\s*/;
function _cs(v) {
  if (v == null) return '';
  if (Array.isArray(v)) return v.map(_cs).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    let j = '';
    try { j = JSON.stringify(v); } catch (_) { j = ''; }
    return j.length > 600 ? j.slice(0, 600) : j;
  }
  return String(v);
}
function _clip(s, max) { return s.length > max ? (max > 1 ? s.slice(0, max - 1) + '\u2026' : '') : s; }
function _clipTail(s, max) { return s.length > max ? (max > 1 ? '\u2026' + s.slice(s.length - max + 1) : '') : s; }
function _one(s) { return s.replace(/\s+/g, ' ').trim(); }
function _sig(s) { return _one(_cs(s).replace(EMAIL_MARKER_ALL_RE, '').replace(LEAD_MD_RE, '')).toLowerCase(); }
function _conversationEntries(text) {
  const raw = _cs(text).replace(/\r/g, '');
  const lines = raw.split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i < lines.length && /^\s*conversation\s*$/i.test(lines[i])) i += 1;
  const chunks = [];
  let cur = null;
  let dated = false;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const m = ENTRY_START_RE.exec(l);
    if (m) {
      if (m[1]) dated = true;
      cur = [l];
      chunks.push(cur);
    } else if (cur) {
      cur.push(l);
    } else if (l.trim()) {
      cur = [l];
      chunks.push(cur);
    }
  }
  if (!dated) {
    const body = _one(raw.replace(/^\s*conversation\s*\n/i, ''));
    return body ? [{ date: '', author: '', body: _clipTail(body, CONV_UNDATED_TAIL) }] : [];
  }
  const entries = [];
  for (const c of chunks) {
    const whole = c.join('\n');
    const m = ENTRY_RE.exec(whole);
    let date = '';
    let author = '';
    let body;
    if (m) { date = m[1] || ''; author = _one(m[2]); body = m[3]; } else body = whole;
    body = _clip(_one(body), CONV_ENTRY_MAX);
    if (!body || CONV_NOISE_RE.test(body)) continue;
    entries.push({ date, author, body });
  }
  const seen = new Set();
  const out = [];
  for (let k = entries.length - 1; k >= 0; k--) {
    const sig = _sig(entries[k].body);
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(entries[k]);
  }
  return out;
}

// ── Copy of src/repair-intel/wo-extract.classifyRelayAuthor (line 223) ─────
const VENDOR_SYSTEM_AUTHORS = ['Amerit', 'COX', 'TA', 'KWNE', 'PETE_STORE', 'CEI', 'DSP_ENTERED', 'FLEETNET', 'VELOCITY'];
function _classifyRelayAuthor(createdBy, opts = {}) {
  const a = _s(createdBy).trim();
  if (a === 'RelayGarage') return { source: 'relay', side: 'system' };
  if (a === 'Fleet Ops Center') return { source: 'relay', side: 'amazon' };
  if (a && (a === _s(opts.vendor).trim() || VENDOR_SYSTEM_AUTHORS.includes(a) || /^[A-Z][A-Z0-9_]{1,15}$/.test(a))) {
    return { source: 'relaygarage/vendor', side: 'vendor' };
  }
  if (/^[a-z][a-z0-9]{2,15}$/.test(a)) return { source: 'relaygarage/fas', side: 'amazon' };
  return { source: 'relay', side: 'unknown' };
}

// ── Copy of src/repair-intel/wo-extract._dtnaSide (line 853) ───────────────
/** dtnaSideOf(from) -> 'system' | 'amazon' | 'oem' | 'dealer' for a DTNA comment author (FromName). */
function dtnaSideOf(from) {
  const a = _s(from);
  if (/API User|ROSync API|Geofence/i.test(a)) return 'system';
  if (/^AFP FAS\b/i.test(a)) return 'amazon';
  if (/^CRM Admin\b/i.test(a)) return 'oem';
  return 'dealer';
}

/**
 * dtnaMessages(entry, { now, episode }) -> [{ at, side, id, text }] oldest first, from a
 * dtnaCaseCache entry's comments[]. Comments with no parseable date, from before the episode
 * (start - 3 d) or more than a day ahead of now are dropped.
 */
function dtnaMessages(entry, opts) {
  const e = _isObj(entry) ? entry : {};
  const o = opts || {};
  const now = _num(o.now) != null ? o.now : Date.now();
  const start = o.episode ? _num(o.episode.startMs) : null;
  const out = [];
  for (const c of Array.isArray(e.comments) ? e.comments : []) {
    if (!_isObj(c)) continue;
    const at = _ms(c.at);
    if (at == null || (start != null && at < start - PRIOR_MS) || at > now + DAY) continue;
    out.push({ at, side: dtnaSideOf(c.from), id: _s(c.id).slice(0, 80), text: _s(c.text) });
  }
  return out.sort((a, b) => a.at - b.at);
}

// ── Decisiv notes (asistNotes cache) ────────────────────────────────────────
function sideOfLocation(loc) {
  if (!loc) return 'unknown';
  if (/^amazon\b/i.test(loc)) return 'amazon';
  return /originator:\s*uptime/i.test(loc) ? 'oem' : 'dealer';
}

/** parseNotes(row) -> [{ at, author, location, side, text, episode }] oldest first. */
function parseNotes(row) {
  const r = _isObj(row) ? row : {};
  const events = _events(r.offsiteFacts).filter((e) => e.via === 'note' || e.via === 'system');
  const out = [];
  let cur = null;
  for (const line of _s(r.asistNotes).replace(/\r/g, '').split('\n')) {
    const m = LINE_RE.exec(line);
    if (m) {
      const at = Date.parse(m[1] + 'T' + m[2] + ':00Z');
      cur = { at: Number.isFinite(at) ? at : null, author: m[3].trim(), location: m[4] ? m[4].trim() : '', text: m[5] };
      out.push(cur);
    } else if (cur && line.trim()) {
      cur.text += '\n' + line;
    }
  }
  const used = new Set();
  for (const e of out) {
    let best = -1;
    for (let i = 0; i < events.length; i++) {
      if (used.has(i)) continue;
      const t = _ms(events[i].at);
      if (t == null || e.at == null || Math.abs(t - e.at) > MIN) continue;
      if (best < 0 || _s(events[i].author).trim().toLowerCase() === e.author.toLowerCase()) best = i;
    }
    if (best >= 0) {
      used.add(best);
      e.side = events[best].side || 'unknown';
      if (events[best].episode) e.episode = events[best].episode;
    } else {
      e.side = sideOfLocation(e.location);
    }
  }
  return out.filter((e) => e.at != null).sort((a, b) => a.at - b.at);
}

function _dealerToken(names) {
  for (const n of names) {
    const tok = _s(n).split(/[^A-Za-z]+/).find((w) => w.length >= 4);
    if (tok) return tok.toLowerCase();
  }
  return null;
}
/** §B5.6: an off-site entry asks us something. */
function isQuestionToUs(entry, dealerNames) {
  const e = entry || {};
  if (e.side !== 'dealer' && e.side !== 'oem') return false;
  const text = _s(e.text);
  if (TO_US_RE.test(text)) return true;
  if (!text.includes('?')) return false;
  const tok = _dealerToken(Array.isArray(dealerNames) ? dealerNames : [dealerNames]);
  return !!tok && _s(e.location).toLowerCase().includes(tok);
}
function isOffsiteUpdateEntry(e) {
  return !!e && (e.side === 'dealer' || (e.side === 'oem' && OEM_UPDATE_RE.test(_s(e.text))));
}

// ── Relay messages (fullConversation joined to relayFacts.events) ───────────
function isOffsiteEcho(text) { return OFFSITE_ECHO_RE.test(_s(text)); }

/**
 * relayMessages(row, { now, episode }) -> [{ at, atFallback, side, author, text, echo, internal }] newest last.
 * internal: the matched relayFacts event's Internal Only flag (true | false); null when no event matched or the
 * event carries no flag (unknown visibility).
 */
function relayMessages(row, opts) {
  const r = _isObj(row) ? row : {};
  const o = opts || {};
  const now = _num(o.now) != null ? o.now : Date.now();
  const cur = _current(o.episode);
  const events = _events(r.relayFacts).filter((e) => e.via === 'comment' && _ms(e.at) != null)
    .map((e) => ({ e, at: _ms(e.at) })).sort((a, b) => a.at - b.at);
  const used = new Set();
  const out = [];
  const rowIsTow = WK.kindOf(r) === 'tow';
  const openTow = !!TOW.towWrOf(r);
  const entries = _conversationEntries(r.fullConversation).slice().reverse();
  for (const en of entries) {
    const md = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(_s(en.date));
    if (!md) continue;
    const mo = +md[1];
    const dd = +md[2];
    const author = _s(en.author).trim();
    let hit = -1;
    for (let i = 0; i < events.length; i++) {
      if (used.has(i)) continue;
      const d = new Date(events[i].at);
      if (d.getMonth() + 1 !== mo || d.getDate() !== dd) continue;
      if (_s(events[i].e.author).trim().toLowerCase() !== author.toLowerCase()) continue;
      hit = i;
      break;
    }
    let at;
    let side;
    let internal = null;
    let atFallback = false;
    if (hit >= 0) {
      used.add(hit);
      at = events[hit].at;
      side = events[hit].e.side || 'unknown';
      if (typeof events[hit].e.internal === 'boolean') internal = events[hit].e.internal;
    } else {
      let y = md[3] ? (+md[3] < 100 ? 2000 + +md[3] : +md[3]) : new Date(now).getFullYear();
      at = new Date(y, mo - 1, dd, 12).getTime();
      if (!md[3] && T.localYmd(at) > T.localYmd(now)) { y -= 1; at = new Date(y, mo - 1, dd, 12).getTime(); }
      atFallback = true;
      side = _classifyRelayAuthor(author, { vendor: r.vendor }).side;
    }
    if (!Number.isFinite(at) || !cur(at)) continue;
    const m = { at, atFallback, side, author, text: en.body, echo: isOffsiteEcho(en.body), internal };
    // Item 6: a tow-logistics comment (the tow vendor on a tow WR, or ETA / driver / pickup wording while the row
    // has an open tow WR) is phase 'tow'. A question on a non-tow WR is never tagged, even if it mentions a tow.
    const question = TO_US_RE.test(_s(m.text)) || _s(m.text).includes('?');
    if (TOW.isTowLogistics(m, { towWr: rowIsTow, openTow, question })) m.phase = 'tow';
    out.push(m);
  }
  return out.sort((a, b) => a.at - b.at);
}
/** A vendor comment the vendor can see: side vendor, verified not Internal Only, not tagged with a phase (tow logistics). */
function isExternalVendorMsg(m) {
  return _isObj(m) && m.side === 'vendor' && m.internal === false && !m.phase;
}

/** The Relay message a fact came from (§B4 echo rule), or null. */
function messageForFact(fact, messages) {
  const t = _ms(fact && fact.at);
  if (t == null) return null;
  const list = Array.isArray(messages) ? messages : [];
  const exact = list.find((m) => !m.atFallback && Math.abs(m.at - t) <= MIN);
  if (exact) return exact;
  const day = T.localYmd(t);
  const sameDay = list.filter((m) => m.side === 'amazon' && T.localYmd(m.at) === day);
  if (sameDay.length === 1 && sameDay[0].atFallback) return sameDay[0];
  return null;
}

// ── Our own text -> ask keys and facts ─────────────────────────────────────
const ASK_PATTERNS = [
  [/PLEASE CONFIRM REPAIR STATUS/i, 'CONFIRM_STAGE'],
  [/PLEASE CONFIRM PARTS STATUS/i, 'CONFIRM_PARTS'],
  [/PLEASE CONFIRM ETR/i, 'CONFIRM_ETR'],
  [/CONFIRM UNIT WILL BE COMPLETE BY(?: \d{1,2}\/\d{1,2})?/i, 'ETR_CONFIRM'],
  [/CONFIRM REPAIR STILL ON TRACK(?: FOR \d{1,2}\/\d{1,2} ETR)?/i, 'ON_TRACK'],
  [/IF NOT, REVISED ETR AND REASON/i, 'REVISED_ETR'],
  [/REVISED ETR/i, 'REVISED_ETR'],
  [/REASON FOR DELAY/i, 'DELAY_REASON'],
  [/CURRENT (?:REPAIR )?STATUS/i, 'CURRENT_STATUS'],
  [/NEXT STEP/i, 'CURRENT_STATUS'],
  [/DIAGNOSIS FINDINGS/i, 'DIAGNOSIS'],
  [/ESTIMATE ETA/i, 'ESTIMATE_ETA'],
  [/REPAIR START DATE(?: \(PARTS ARRIVED \d{1,2}\/\d{1,2}\))?/i, 'REPAIR_START'],
  [/PART NUMBER(?:\(S\)|S)?(?: FOR \S+)?/i, 'PART_NUMBERS'],
  [/PARTS ETA(?: FOR \S+)?/i, 'PARTS_ETA'],
  [/ORDER \/ PO #(?: FOR \S+)?|PARTS ORDER STATUS/i, 'ORDER_NUMBER'],
  [/ADD DUE PM\/DOT INSPECTION TO RO/i, 'PM_DOT'],
];
const CUES = [
  [/\b(etr|etc|completion date)\b/i, 'ETR'],
  [/\bparts?\b.*\b(eta|arriv)/i, 'PARTS_ETA'],
  [/part (number|#)/i, 'PART_NUMBERS'],
  [/\b(order|po|backorder)\s*(#|number)/i, 'ORDER_NUMBER'],
  [/\b(status|update|progress)\b/i, 'CURRENT_STATUS'],
  [/diag/i, 'DIAGNOSIS'],
];
function _uniq(a) { return a.filter((v, i) => a.indexOf(v) === i); }
function _mdToYmd(mo, dd, refMs) {
  const ref = _num(refMs) != null ? refMs : Date.now();
  const y = new Date(ref).getFullYear();
  let t = new Date(y, mo - 1, dd).getTime();
  if (t < ref - 180 * DAY) t = new Date(y + 1, mo - 1, dd).getTime();
  return T.localYmd(t);
}

/** parseOurText(text, { at }) -> { template, asks: [key], facts: { stage, etr, partsStatus } } */
function parseOurText(text, opts) {
  const t = _s(text);
  const at = opts && _num(opts.at);
  const tm = OUR_TITLE_RE.exec(t);
  const template = tm ? tm[2].replace(/[\s-]+/g, '_').toUpperCase() : null;
  const asks = [];
  const needAt = t.search(/\bNEED:/);
  if (needAt >= 0) {
    let sec = t.slice(needAt + 5);
    const end = sec.search(/\b(NOTE|REASON|DOWNTIME|REF|VENDOR WO):/);
    if (end >= 0) sec = sec.slice(0, end);
    for (const [re, key] of ASK_PATTERNS) {
      const g = new RegExp(re.source, 'gi');
      if (g.test(sec)) { asks.push(key); sec = sec.replace(new RegExp(re.source, 'gi'), ' '); }
    }
    if (/(^|[^A-Z])ETR([^A-Z]|$)/i.test(sec)) asks.push('ETR');
  } else if (!isOffsiteEcho(t)) {
    for (const [re, key] of CUES) if (re.test(t)) asks.push(key);
  }
  const facts = {};
  const etr = /\|\s*ETR:\s*(\d{1,2})\/(\d{1,2})\b/i.exec(t);
  if (etr) facts.etr = _mdToYmd(+etr[1], +etr[2], at);
  if (isOffsiteEcho(t) || /\bEST\b.*\bAS OF\b|\bNOTES:/i.test(t)) {
    if (/back[\s-]?order/i.test(t)) facts.partsStatus = 'backorder';
    else if (/\bparts?\s+(arrived|received|in)\b/i.test(t)) facts.partsStatus = 'arrived';
    else if (/\bparts?\s+ordered\b|\bordered\b/i.test(t)) facts.partsStatus = 'ordered';
    if (/\bready\b|repairs?\s+(are\s+|is\s+)?complete/i.test(t)) facts.stage = 'ready';
  }
  return { template, asks: _uniq(asks), facts };
}

// ── Normalized facts and fingerprints ──────────────────────────────────────
function normalizeFacts(resolver, facts) {
  const rf = (resolver && resolver.fields) || {};
  const f = facts || {};
  const val = (k) => (rf[k] && rf[k].value != null ? rf[k].value : null);
  const stage = val('stage');
  return {
    stage,
    etr: val('etr'),
    partsStatus: val('parts'),
    partsEta: f.partsEta || null,
    partNumbers: (Array.isArray(f.partNumbers) ? f.partNumbers.map(String) : []).slice().sort(),
    ro: f.ro || null,
    ready: stage === 'ready',
  };
}
function factsFp(norm) { return sha1(JSON.stringify(norm || {})); }
function asksFp(keys) { return sha1((Array.isArray(keys) ? keys : []).map(String).slice().sort().join('|')); }
function _askKeys(item) {
  const a = item && Array.isArray(item.asks) ? item.asks : [];
  return a.map((x) => (typeof x === 'string' ? x : x && x.key)).filter(Boolean);
}
/** MF-2: the repeat-ask cycle is part of the fingerprint for updateRequest / updateRequestRelay / dtnaUpdateRequest / proposalText. */
function itemFp(item, ctx) {
  const it = item || {};
  const c = ctx || {};
  const usesCycle = (it.action === 'updateRequest' || it.action === 'updateRequestRelay' || it.action === 'dtnaUpdateRequest' || it.action === 'proposalText')
    && it.template !== 'ETR_CONFIRMATION';
  const body = it.action === 'offsiteUpdate' ? factsFp(it.norm) : asksFp(_askKeys(it));
  const etr = (it.facts && it.facts.etr) || it.etr || '';
  return sha1([c.episodeKey || '', it.action || '', it.template || '', body, etr, usesCycle ? String(c.cycleAt || 0) : ''].join('|'));
}

// ── Ledger rows ────────────────────────────────────────────────────────────
function _json(v, dflt) {
  if (v == null) return dflt;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch (_) { return dflt; }
}
function _rowKeys(r) { const k = r.keys != null ? r.keys : _json(r.keys_json, []); return Array.isArray(k) ? k.map(String) : []; }
function _rowFacts(r) { const f = r.facts != null ? r.facts : _json(r.facts_json, {}); return _isObj(f) ? f : {}; }
/**
 * episodeKeyMatches(keys, key): key equals one of keys, or starts with '<wrId>:' for a '<wrId>:*' entry
 * (the legacy WR-based keys of a journey; autopilot defects item 5).
 */
function episodeKeyMatches(keys, key) {
  const k = _s(key);
  return (Array.isArray(keys) ? keys : [keys]).some((x) => { const s = _s(x); return !!s && (s.endsWith(':*') ? k.startsWith(s.slice(0, -1)) : k === s); });
}
function _ledger(ledger, episodeKey) {
  const keys = (Array.isArray(episodeKey) ? episodeKey : [episodeKey]).filter((k) => !!k);
  return (Array.isArray(ledger) ? ledger : []).filter((r) => _isObj(r) && _num(r.at) != null
    && (!keys.length || !r.episode_key || episodeKeyMatches(keys, r.episode_key)));
}

function _relayFactsOf(row, msg) {
  const out = {};
  for (const f of _facts(row && row.relayFacts)) {
    const t = _ms(f.at);
    if (t == null || Math.abs(t - msg.at) > MIN || f.side !== msg.side) continue;
    if (f.kind === 'partStatus' && f.value) out.partsStatus = String(f.value);
    if (f.kind === 'etcMention' && f.etcKind === 'repairCompletion' && f.value && !f.negated && !f.marker) out.etr = String(f.value);
    if (f.kind === 'etcMention' && f.marker === 'met' && (f.etcKind === 'repairCompletion' || f.chain === 'repairCompletion')) out.stage = 'ready';
  }
  return out;
}
function _msgFacts(row, msg) {
  const p = parseOurText(msg.text, { at: msg.at }).facts;
  const out = Object.assign({}, p, _relayFactsOf(row, msg));
  return { stage: out.stage || null, etr: out.etr || null, partsStatus: out.partsStatus || null };
}

/** Thread ledger rows (§B6.3 "thread") for our Amazon-side notes and Relay comments. */
function threadLedgerRows(row, opts) {
  const o = opts || {};
  const unit = _s(o.unit || (row && row.equipmentId)).trim().toUpperCase();
  const now = _num(o.now) != null ? o.now : Date.now();
  const cur = _current(o.episode);
  const out = [];
  for (const e of parseNotes(row)) {
    if (e.side !== 'amazon' || !cur(e.at, e.episode)) continue;
    const keys = parseOurText(e.text, { at: e.at }).asks;
    out.push({
      unit_id: unit, episode_key: o.episodeKey || '', channel: 'decisiv', what: 'asks', fp: asksFp(keys),
      keys_json: JSON.stringify(keys), facts_json: null, status: 'sent', source: 'thread',
      source_ref: 'note:' + unit + ':' + e.at + ':' + sha1(e.text).slice(0, 8), at: e.at, updated_at: now,
    });
  }
  for (const m of relayMessages(row, { now, episode: o.episode })) {
    if (m.side !== 'amazon') continue;
    const facts = _msgFacts(row, m);
    out.push({
      unit_id: unit, episode_key: o.episodeKey || '', channel: 'relay', what: 'facts', fp: factsFp(facts),
      keys_json: null, facts_json: JSON.stringify(facts), status: 'sent', source: 'thread',
      source_ref: 'comment:' + unit + ':' + m.at + ':' + sha1(m.text).slice(0, 8), at: m.at, updated_at: now,
    });
  }
  // Our own (AFP FAS) DTNA case comments are "our asks" on the dealer portal.
  for (const m of dtnaMessages(o.dtnaCase, { now, episode: o.episode })) {
    if (m.side !== 'amazon') continue;
    const keys = parseOurText(m.text, { at: m.at }).asks;
    out.push({
      unit_id: unit, episode_key: o.episodeKey || '', channel: 'dtna', what: 'asks', fp: asksFp(keys),
      keys_json: JSON.stringify(keys), facts_json: null, status: 'sent', source: 'thread',
      source_ref: 'dtna:' + unit + ':' + (m.id || m.at), at: m.at, updated_at: now,
    });
  }
  return out;
}

/**
 * lastMessages({ row, ledger, now, episode, resolver, decisivCase, dtnaCase, episodeKey }) ->
 *   { decisiv: { ours, theirs }, relay: { ours, theirs }, openAsk, askedAt }
 * Only the ledger and cached row text are read (no follow-up item rows).
 */
function lastMessages(input) {
  const x = input || {};
  const row = _isObj(x.row) ? x.row : {};
  const now = _num(x.now) != null ? x.now : Date.now();
  const cur = _current(x.episode);
  const okAt = (t) => t != null && t <= now + DAY;
  const ledger = _ledger(x.ledger, x.episodeKey).filter((r) => r.source !== 'thread');
  const dc = _isObj(x.decisivCase) ? x.decisivCase : {};
  const notes = parseNotes(row).filter((e) => okAt(e.at) && cur(e.at, e.episode));
  // The DTNA case thread shares the dealer-portal bucket ("decisiv"): a unit never has both refs.
  const dtna = dtnaMessages(x.dtnaCase, { now, episode: x.episode });

  const oursD = notes.filter((e) => e.side === 'amazon').map((e) => {
    const keys = parseOurText(e.text, { at: e.at }).asks;
    return { at: e.at, asks: keys, fp: asksFp(keys), via: 'note' };
  }).concat(dtna.filter((m) => m.side === 'amazon').map((m) => {
    const keys = parseOurText(m.text, { at: m.at }).asks;
    return { at: m.at, asks: keys, fp: asksFp(keys), via: 'dtna' };
  }));
  for (const r of ledger) {
    if ((r.channel !== 'decisiv' && r.channel !== 'dtna') || (r.status !== 'pending' && r.status !== 'sent')) continue;
    const keys = _rowKeys(r);
    const fp = r.fp || asksFp(keys);
    if (r.status === 'sent' && oursD.some((o) => o.via !== 'ledger' && o.fp === fp && o.at >= r.at - MIN)) continue;
    oursD.push({ at: r.at, asks: keys, fp, via: 'ledger', status: r.status, source: r.source });
  }
  oursD.sort((a, b) => a.at - b.at);
  const theirsD = notes.filter((e) => e.side === 'dealer' || e.side === 'oem')
    .concat(dtna.filter((m) => m.side === 'dealer' || m.side === 'oem')).sort((a, b) => a.at - b.at);
  const tD = theirsD.length ? theirsD[theirsD.length - 1] : null;
  const dealerNames = [row.dealerName, dc.dealerShortName];

  const msgs = relayMessages(row, { now, episode: x.episode });
  const oursR = msgs.filter((m) => m.side === 'amazon').map((m) => {
    const facts = _msgFacts(row, m);
    return { at: m.at, facts, fp: factsFp(facts), echo: m.echo };
  });
  for (const r of ledger) {
    if (r.channel !== 'relay' || (r.status !== 'pending' && r.status !== 'sent')) continue;
    const f = _rowFacts(r);
    oursR.push({ at: r.at, facts: f, fp: r.fp || factsFp(f), via: 'ledger', status: r.status });
  }
  oursR.sort((a, b) => a.at - b.at);
  const vendorR = msgs.filter((m) => m.side === 'vendor');

  const lastOffsiteAt = x.resolver && _num(x.resolver.lastOffsiteAt) != null ? x.resolver.lastOffsiteAt
    : (theirsD.filter(isOffsiteUpdateEntry).map((e) => e.at).pop() || null);
  const open = oursD.filter((o) => o.asks.length && (lastOffsiteAt == null || o.at > lastOffsiteAt));
  const askedAt = {};
  for (const o of oursD) for (const k of o.asks) askedAt[k] = Math.max(askedAt[k] || 0, o.at);
  const lastD = oursD.length ? oursD[oursD.length - 1] : null;
  const lastR = oursR.length ? oursR[oursR.length - 1] : null;
  return {
    decisiv: {
      ours: lastD ? { at: lastD.at, asks: lastD.asks, fp: lastD.fp } : null,
      theirs: tD ? { at: tD.at, side: tD.side, isUpdate: isOffsiteUpdateEntry(tD), isQuestion: isQuestionToUs(tD, dealerNames) } : null,
    },
    relay: {
      ours: lastR ? { at: lastR.at, facts: lastR.facts, fp: lastR.fp } : null,
      theirs: vendorR.length ? { at: vendorR[vendorR.length - 1].at, side: 'vendor' } : null,
    },
    openAsk: open.length ? { at: open[open.length - 1].at, keys: _uniq([].concat(...open.map((o) => o.asks))), n: open.length } : null,
    askedAt,
  };
}

// ── Dedupe (§B6.4) ─────────────────────────────────────────────────────────
const ETR_KEYS = new Set(['ETR', 'REVISED_ETR', 'ETR_CONFIRM', 'ON_TRACK', 'CONFIRM_ETR']);

/**
 * dedupeAsks(ctx) -> { gate: null|'DUPLICATE_PENDING'|'DISMISSED'|'ANSWERED'|'OUR_NOTE_COOLDOWN', keys, repeat }
 * ctx: { keys, template, ledger, last, resolver, partsEtaFacts, partFactAt, orderFactAt, etrYmd, now, cfg, episodeKey }
 * MF-3: the pending rule reads only pending ledger rows with source write_gate.
 */
function dedupeAsks(ctx) {
  const c = ctx || {};
  const now = _num(c.now) != null ? c.now : Date.now();
  const cfg = c.cfg || {};
  const keys = (Array.isArray(c.keys) ? c.keys : []).slice();
  const fp = asksFp(keys);
  const ledger = _ledger(c.ledger, c.episodeKey);
  const lastOffsiteAt = c.resolver && _num(c.resolver.lastOffsiteAt);
  if (ledger.some((r) => r.source === 'write_gate' && r.status === 'pending' && r.channel !== 'relay' && (r.fp || asksFp(_rowKeys(r))) === fp)) {
    return { gate: 'DUPLICATE_PENDING', keys, repeat: null };
  }
  if (ledger.some((r) => r.status === 'dismissed' && r.channel !== 'relay' && (r.fp || asksFp(_rowKeys(r))) === fp
    && !(lastOffsiteAt != null && lastOffsiteAt > r.at))) {
    return { gate: 'DISMISSED', keys, repeat: null };
  }
  const last = c.last || {};
  const askedAt = last.askedAt || {};
  const staleMs = (Number.isFinite(cfg.staleHours) ? cfg.staleHours : 24) * T.HOUR;
  const etrAt = c.resolver && c.resolver.fields && c.resolver.fields.etr && c.resolver.fields.etr.offsite
    ? _num(c.resolver.fields.etr.offsite.at) : null;
  const etaFacts = Array.isArray(c.partsEtaFacts) ? c.partsEtaFacts : [];
  const answered = (k) => {
    const a = _num(askedAt[k]);
    if (a == null) return false;
    if (ETR_KEYS.has(k)) return etrAt != null && etrAt > a;
    if (k === 'PARTS_ETA') return etaFacts.some((f) => _num(f.at) != null && f.at > a);
    if (k === 'PART_NUMBERS') return _num(c.partFactAt) != null && c.partFactAt > a;
    if (k === 'ORDER_NUMBER') return _num(c.orderFactAt) != null && c.orderFactAt > a;
    // Status-type asks: an off-site update after our ask that is still fresh answers it.
    return lastOffsiteAt != null && lastOffsiteAt > a && now - lastOffsiteAt < staleMs;
  };
  const left = keys.filter((k) => !answered(k));
  if (!left.length) return { gate: 'ANSWERED', keys: [], repeat: null };
  const oa = last.openAsk;
  const overlap = !!(oa && Array.isArray(oa.keys) && oa.keys.some((k) => left.includes(k)));
  const cooldown = (Number.isFinite(cfg.ourAskCooldownHours) ? cfg.ourAskCooldownHours : 48) * T.HOUR;
  if (overlap && now - oa.at < cooldown) {
    const dayBefore = c.etrYmd && T.localYmd(T.ymdMs(c.etrYmd) - 12 * T.HOUR) === T.localYmd(now);
    const exempt = c.template === 'FOLLOW_UP' || (c.template === 'ETR_CONFIRMATION' && dayBefore);
    if (!exempt) return { gate: 'OUR_NOTE_COOLDOWN', keys: left, repeat: null };
  }
  return { gate: null, keys: left, repeat: overlap ? { n: oa.n + 1, lastAskedAt: oa.at } : null };
}

/**
 * offsiteUpdateGate({ resolver, norm, last, ledger, episodeKey }) -> { stage, relayGate, fields }
 * Stage only when a field carries an off-site value newer than our last Relay comment that
 * differs from it and from every pending / sent Relay ledger row.
 */
function offsiteUpdateGate(ctx) {
  const c = ctx || {};
  const res = c.resolver || {};
  const norm = c.norm || {};
  const ours = c.last && c.last.relay ? c.last.relay.ours : null;
  const oursAt = ours ? _num(ours.at) : null;
  const lastOff = _num(res.lastOffsiteAt);
  const fieldsOf = res.fields || {};
  const evidence = (k) => {
    const f = fieldsOf[k];
    return f && (f.source === 'offsite' || f.source === 'both') && f.offsite ? _num(f.offsite.at) : null;
  };
  const newest = Math.max(lastOff == null ? -Infinity : lastOff, ...['stage', 'etr', 'parts'].map((k) => (evidence(k) == null ? -Infinity : evidence(k))));
  if (!Number.isFinite(newest) || (oursAt != null && newest <= oursAt)) return { stage: false, relayGate: 'NO_NEW_OFFSITE_FACTS', fields: [] };
  const relayRows = _ledger(c.ledger, c.episodeKey).filter((r) => r.channel === 'relay' && (r.status === 'pending' || r.status === 'sent'));
  const fp = factsFp(norm);
  if (relayRows.some((r) => r.fp === fp) || (ours && ours.fp === fp)) return { stage: false, relayGate: 'RELAY_CURRENT', fields: [] };
  const map = { stage: 'stage', etr: 'etr', partsStatus: 'parts' };
  const changed = [];
  for (const k of Object.keys(map)) {
    const v = norm[k];
    const at = evidence(map[k]);
    if (v == null || at == null) continue;
    if (oursAt != null && at <= oursAt) continue;
    if (ours && ours.facts && ours.facts[k] === v) continue;
    if (relayRows.some((r) => _rowFacts(r)[k] === v)) continue;
    changed.push(k);
  }
  return changed.length ? { stage: true, relayGate: null, fields: changed } : { stage: false, relayGate: 'RELAY_CURRENT', fields: [] };
}

module.exports = {
  LINE_RE, OUR_TITLE_RE, OEM_UPDATE_RE, TO_US_RE,
  sha1, sideOfLocation, parseNotes, isQuestionToUs, isOffsiteUpdateEntry,
  relayMessages, isExternalVendorMsg, isOffsiteEcho, messageForFact, parseOurText, dtnaSideOf, dtnaMessages,
  normalizeFacts, factsFp, asksFp, itemFp, threadLedgerRows, lastMessages, dedupeAsks, offsiteUpdateGate, episodeKeyMatches,
  _conversationEntries, _classifyRelayAuthor,
};
