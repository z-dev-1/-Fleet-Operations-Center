'use strict';
/**
 * repair-timeline/sources.js — adapters from data the app already holds to candidate events
 * (design §7.1, §7.3, §8 rule 9, §11.2, §28.3, §28.5, D24, D26, D28, MF-1).
 *
 * Every candidate is { kind, at, atPrecision, source, sourceRef, verification, owner, actorSide,
 * slots, evidence, [chain, value], [norm, authorKey] }. Text that is kept (context, evidence text)
 * goes through the main redactForSharing first. Author names are never stored: parties are
 * organisations or roles, and authorKey / norm are dropped before storage.
 *
 * Reads only: fu-ledger (pure), fu-commitments (pure), completion-evidence (pure), the stores the
 * caller loaded. Nothing here writes anything; ap_fu_commitment is never written (§28.3).
 */

const crypto = require('crypto');
const FL = require('../autopilot/fu-ledger');
const FC = require('../autopilot/fu-commitments');
const CE = require('../autopilot/completion-evidence');
const T = require('./templates');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const COMMIT_GRACE_MS = 3 * HOUR;

const URL_ONLY_RE = /^\s*(?:https?:\/\/\S+\s*)+$/i;
const NOISE_RE = /follow-?up time has been set|one-click connect number|^\s*vre override|^\s*attachment|confirmed appointment time:\s*none/i;
const TOW_IN_PROCESS_RE = /\bTOW\s+TO\s+(?:SHOP|DEALER)(?:\s*\/\s*(?:SHOP|DEALER))?\b[^\n]{0,80}\bin\s+process\b/i;
const TOW_DONE_RE = /(?<!return\s)\btow\s*:?\s*(?:#?\s*amz-[a-z0-9]+\s+)?(?:is\s+|was\s+|has\s+been\s+)?completed?\b|\btowed (?:in|to (?:the )?(?:shop|dealer))\b/i;
const RETURN_TOW_RULE_RE = /do not set up (?:a )?return tow/i;
const APPROVED_RE = /\b(estimate|repair)s?\s+(?:is\s+|has been\s+)?(?:reviewed\s+and\s+)?approved\b|\bapproved\s+in\s+decisiv\b|^\s*approved\s+v\d+\b/i;
const CLAIM_RE = /\b(?:unit\s+(?:is\s+|was\s+)?(?:marked\s+(?:as\s+)?)?repaired|repairs?\s+(?:are|is|has been|have been|were|was)\s+complete[d]?|repairs complete\b|ready\s+for\s+pick\s*-?\s*up|asset\s+(?:is\s+)?ready)\b/i;
const NOT_CLAIM_RE = /\b(?:not\s+(?:yet\s+)?(?:repaired|complete)|whether|once\b|almost\b|will\s+(?:be\s+)?complete)/i;
const CORRECTION_RE = /(not (yet )?(repaired|complete)|still (at|on) (site|yard)|awaiting tow|correct(ed|ion))/i;
// D24 (§28.3): our call log says the dealer asked us to check back on a date.
const D24_RE = /\b(dealer|they|shop|service)\s+(asked|advised|said|requested)\b[^.]{0,60}\b(check back|follow up|call back|reach back)\b/i;
// Live 39582 wording ("Called <dealer> ... spoken with <contact> stated ... & requested to check back on Monday 11/30"):
// the subject of "requested" is the contact we spoke with. Only inside a call log.
const D24_CALL_RE = /\b(?:called|spoke(?:n)?\s+(?:with|to))\b[\s\S]{0,400}?\b(?:requested|asked|advised)\s+(?:us\s+)?to\s+(check back|follow up|call back|reach back)\b/i;
const WEEKDAYS = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
const ROUTINE_KINDS = new Set(['dealer', 'case', 'order', 'part', 'ro', 'dealerCode', 'decisivDealerId', 'altId', 'leadTime', 'vor', 'pmAdded']);
const FREE_MAIL = new Set(['gmail', 'yahoo', 'outlook', 'hotmail', 'aol', 'icloud']);
const EM_RE = /\[em:([0-9a-f]{8})\]/i;

let _redactFn = null;
function redact(text) {
  if (!_redactFn) {
    try { _redactFn = require('../orcha/redact_sharing').redactForSharing; } catch (_) { _redactFn = (t) => String(t == null ? '' : t); }
  }
  return _redactFn(text == null ? '' : String(text));
}
function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function _s(v) { return v == null ? '' : String(v); }
function _one(s) { return _s(s).replace(/\s+/g, ' ').trim(); }
function _isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function _ms(v) { if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(_s(v)); return Number.isFinite(t) ? t : null; }
function _pad(n) { return String(n).padStart(2, '0'); }
function localYmd(ms) { const d = new Date(ms); return d.getFullYear() + '-' + _pad(d.getMonth() + 1) + '-' + _pad(d.getDate()); }
function _ymdEnd(ymd) { const [y, m, d] = ymd.split('-').map(Number); return new Date(y, m - 1, d + 1, 0, 0, 0).getTime(); }
function _clip(text, words) { return T.clampWords(redact(_one(text)), words); }
function _facts(block) { return _isObj(block) && Array.isArray(block.facts) ? block.facts.filter(_isObj) : []; }
function _stripLead(text) {
  return _one(text).replace(/^(?:current case|case\s*#?\s*\d+)\s*[\u2014-]\s*/i, '');
}
/** norm(text) -> lower-case, punctuation collapsed, leading repost labels removed, first 160 chars. */
function norm(text) {
  let t = _stripLead(text).toLowerCase()
    .replace(/^(?:good (?:morning|afternoon|evening)[,!.]?\s*)/, '')
    .replace(/^(?:dealer(?:\s+(?:advised|update))?\s*:?\s*(?:amazon coordinator \d+\s*)?)/, '')
    .replace(/^(?:customer response\s*)/, '');
  t = t.replace(/[^a-z0-9]+/g, ' ').trim();
  return t.slice(0, 160);
}

/**
 * shortParty(name, decisivCase) -> the short organisation name for event lines and the Status block
 * (§28.5): the trailing ", ST (Make)" and "Truck Centers"-style words removed ("M&K Dunmore").
 * The Work Request card keeps the full name.
 */
function shortParty(name, decisivCase) {
  let s = _one(name) || _one(decisivCase && (decisivCase.dealerName || decisivCase.dealerShortName));
  if (!s) return '';
  s = s.replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/,\s*[A-Z]{2}\s*$/, '')
    .replace(/\s+[A-Z]{2}\s*$/, '')
    .replace(/\b(?:Truck|Trucks)\s+(?:Centers?|Center|Sales(?:\s*(?:&|and)\s*Service)?|Sales|Service)\b/gi, '')
    .replace(/\b(?:Inc|LLC|Co)\.?\b/g, '')
    .replace(/\b([A-Z])\s*&\s*([A-Z])\b/g, '$1&$2')
    .replace(/\s*[\u2013\u2014-]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s || _one(name);
}

function _contains(a, b) {
  if (!a || !b) return false;
  const s = a.length <= b.length ? a : b;
  const l = a.length <= b.length ? b : a;
  return s.length >= 24 && l.includes(s);
}
function _ref(prefix, parts) { return prefix + sha1(parts.join('|')).slice(0, 12); }
function _cand(kind, at, precision, source, sourceRef, verification, owner, actorSide, slots, evidence, extra) {
  return Object.assign({ kind, at, atPrecision: precision, source, sourceRef, verification, owner: owner || '', actorSide, slots: slots || {}, evidence: evidence || {} }, extra || {});
}
function _yearFor(m, d, refMs) {
  const ref = new Date(refMs);
  let y = ref.getFullYear();
  if (new Date(y, m - 1, d).getTime() < refMs - 60 * DAY) y += 1;
  else if (new Date(y, m - 1, d).getTime() > refMs + 300 * DAY) y -= 1;
  return y;
}

/**
 * d24Commitment(text, atMs) -> { dueAt, ymd } | null. §28.3: our call-log wording where the dealer asked
 * us to check back, with a date resolvable from the same sentence (MM/DD, else a weekday forward
 * from the comment date). dueAt = that date 17:00 local. No resolvable date -> null.
 */
function d24Commitment(text, atMs) {
  if (!Number.isFinite(atMs)) return null;
  for (const sentence of _s(text).split(/(?<=[.!?])\s+|\n+/)) {
    const m = D24_RE.exec(sentence) || D24_CALL_RE.exec(sentence);
    if (!m) continue;
    const tail = sentence.slice(m.index);
    const md = /(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])/.exec(tail);
    let day = null;
    if (md) {
      const mo = +md[1];
      const dd = +md[2];
      if (mo >= 1 && mo <= 12 && dd >= 1 && dd <= 31) day = new Date(_yearFor(mo, dd, atMs), mo - 1, dd);
    } else {
      const wd = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.exec(tail);
      if (wd) {
        const want = WEEKDAYS[wd[1].toLowerCase()];
        const base = new Date(atMs);
        for (let i = 1; i <= 7; i++) {
          const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i);
          if (d.getDay() === want) { day = d; break; }
        }
      }
    }
    if (!day) continue;
    const dueAt = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 17, 0, 0).getTime();
    return { dueAt, ymd: localYmd(dueAt) };
  }
  return null;
}

// ── Email-intel sender (§7.3, D26) ─────────────────────────────────────────
function _markerHex(m) { const x = EM_RE.exec(_s(m)) || /^([0-9a-f]{8})$/i.exec(_s(m)); return x ? x[1].toLowerCase() : null; }
/** emailCache({ ledger, loadMessages, dealerName, vendor, decisivCase }) -> cache used by emailSenderOf. */
function emailCache(opts) {
  const o = opts || {};
  const map = new Map();
  const entries = o.ledger && _isObj(o.ledger.entries) ? Object.values(o.ledger.entries) : (o.ledger && Array.isArray(o.ledger.entries) ? o.ledger.entries : []);
  for (const e of entries) {
    const hex = _isObj(e) ? _markerHex(e.marker) : null;
    if (hex && e.messageKey) map.set(hex, e.messageKey);
  }
  return { map, loadMessages: o.loadMessages || null, messages: null, loads: 0, dealerName: o.dealerName || '', vendor: o.vendor || '', decisivCase: o.decisivCase || null };
}
function _title(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : s; }
/** emailSenderOf(marker, cache) -> { org, external: true } | { internal: true } | { unresolved: true } (no names). */
function emailSenderOf(marker, cache) {
  const c = cache || {};
  const hex = _markerHex(marker);
  const key = hex && c.map ? c.map.get(hex) : null;
  if (!key) return { unresolved: true };
  if (c.messages == null && typeof c.loadMessages === 'function') {
    c.loads += 1;
    try { c.messages = c.loadMessages() || {}; } catch (_) { c.messages = {}; }
  }
  const msgs = c.messages && _isObj(c.messages.messages) ? c.messages.messages : (c.messages || {});
  const rec = msgs[key];
  const addr = rec && rec.from && rec.from.address ? _s(rec.from.address).trim().toLowerCase() : '';
  const at = addr.lastIndexOf('@');
  if (!addr || at < 0) return { unresolved: true };
  const host = addr.slice(at + 1);
  if (/(^|\.)amazon\.[a-z.]+$/.test(host) || /(^|\.)a2z\.com$/.test(host)) return { internal: true };
  const parts = host.split('.').filter(Boolean);
  const label = parts.length >= 2 ? parts[parts.length - 2] : parts[0] || '';
  if (!label) return { unresolved: true };
  if (FREE_MAIL.has(label)) return { org: 'Outside sender', external: true };
  for (const n of [c.dealerName, c.decisivCase && c.decisivCase.dealerName, c.vendor]) {
    if (n && _s(n).toLowerCase().replace(/[^a-z0-9]/g, '').includes(label.replace(/[^a-z0-9]/g, ''))) return { org: shortParty(n), external: true };
  }
  return { org: _title(label), external: true };
}

// ── Notes ──────────────────────────────────────────────────────────────────
/** rawNotesText(rawNotes) -> formatActivityLogs-shaped text ("YYYY-MM-DD HH:MM who (where): text"), system notes dropped. */
function rawNotesText(rawNotes) {
  const lines = [];
  for (const n of Array.isArray(rawNotes) ? rawNotes : []) {
    if (!_isObj(n) || n.system_generated || n.platform_generated) continue;
    const t = _ms(n.created_at || n.createdAt || n.date || n.at);
    if (t == null) continue;
    const iso = new Date(t).toISOString();
    const who = (n.from && (n.from.name || n.from.email)) || 'Unknown';
    const where = n.from && n.from.location ? ' (' + n.from.location + ')' : '';
    const body = [n.subject, n.body || n.message || n.text].map((x) => _one(_s(x).replace(/<[^>]+>/g, ' '))).filter(Boolean).join(' \u2014 ');
    if (!body) continue;
    lines.push(iso.slice(0, 10) + ' ' + iso.slice(11, 16) + ' ' + who + where + ': ' + body);
  }
  return lines.join('\n');
}
// Meaningful Decisiv system notes (design §7.1, brief decision 5: "meaningful ones"). Everything that does
// not match one of these is dropped (Follow-Up Time, viewed, assigned, attachment-only, One-click Connect,
// VRE override, URL-only and any other automatic ping).
const SYS_NOISE_RE = /follow-?up time has been set|one-click connect|^\s*vre override|^\s*(?:https?:\/\/\S+\s*)+$/i;
const SYS_STATUS_RE = /\b(case|repair)\s+status\s+(?:has\s+been\s+|was\s+)?(?:set|changed|updated)\s+to\s*:?\s*([^\n.;]{1,60})/i;
const SYS_SUBMIT_RE = /approval requested for the estimate(?:\s+version\s*(\d+))?|\bestimate\b[^\n.]{0,30}\bsubmitted\b/i;
const SYS_APPROVE_RE = /\best(?:imate)?\.?\s+(?:v(?:ersion)?\s*\d+\s+)?(?:has been\s+|is\s+|was\s+)?approved\b/i;
const SYS_REJECT_RE = /\best(?:imate)?\.?\s+(?:v(?:ersion)?\s*\d+\s+)?(?:has been\s+|is\s+|was\s+)?(?:rejected|declined|returned)\b/i;
const SYS_READY_RE = /\basset\s+(?:is\s+)?ready\b/i;
function _sysText(n) {
  return [n.subject, n.body || n.message || n.text].map((x) => _one(_s(x).replace(/<[^>]+>/g, ' '))).filter(Boolean).join(' \u2014 ');
}
/** systemStatusOf(rawNote) -> { text, owner } for a meaningful system note, else null. Pure. */
function systemStatusOf(n) {
  if (!_isObj(n) || !(n.system_generated || n.platform_generated)) return null;
  const text = _sysText(n);
  if (!text || SYS_NOISE_RE.test(text)) return null;
  const ctx = _s(n.context).toLowerCase();
  const ver = Number.isFinite(Number(n.version)) && n.version != null ? ' V' + Number(n.version) : '';
  const st = SYS_STATUS_RE.exec(text);
  if (st) {
    const value = _one(st[2]).replace(/[\s\u2014-]+$/, '');
    if (!value) return null;
    return { text: (st[1].toLowerCase() === 'case' ? 'Case' : 'Repair') + ' status set to ' + value, owner: /approval/i.test(value) && !/approved/i.test(value) ? 'amazon' : 'dealer' };
  }
  if (ctx === 'estimate_rejected' || SYS_REJECT_RE.test(text)) return { text: 'Estimate' + ver + ' returned', owner: 'dealer' };
  if (ctx === 'estimate_approved' || SYS_APPROVE_RE.test(text)) return { text: 'Estimate' + ver + ' approved', owner: 'dealer' };
  const sub = SYS_SUBMIT_RE.exec(text);
  if (ctx === 'estimate_submitted' || sub) return { text: 'Estimate' + (sub && sub[1] ? ' V' + sub[1] : ver) + ' submitted for approval', owner: 'amazon' };
  if (SYS_READY_RE.test(text)) return { text: 'Asset ready', owner: 'dealer' };
  return null;
}

function _noteRef(n) {
  if (n.id != null) return 'dn:' + n.id;
  const stamp = new Date(n.at).toISOString().slice(0, 16);
  return 'dn:' + sha1(stamp + '|' + n.location + '|' + n.text).slice(0, 12);
}
function _noteSide(n) {
  if (CE.isTowRequestTemplate(n.text)) return 'amazon';
  return n.side || FL.sideOfLocation(n.location);
}
function _isUptime(n) { return /uptime/i.test(_s(n.location)) || n.side === 'oem'; }

/** collect(input) -> { candidates, claims, oursByChannel, correctionAt, notes, dealerShort, vendorShort, towPending } */
function collect(input) {
  const x = input || {};
  const row = _isObj(x.row) ? x.row : {};
  const now = x.now;
  const ep = x.episode;
  const start = ep.openedAt;
  const dc = _isObj(x.decisivCase) ? x.decisivCase : null;
  const unitId = _s(x.unitId || row.equipmentId);
  const dealerShort = shortParty(servicingDealerName(row, dc), dc) || 'Dealer';
  const vendorShort = shortParty(row.vendor) || 'Vendor';
  const cands = [];
  const claims = [];
  const ours = { decisiv: [], dtna: [], relay: [] };
  let correctionAt = null;
  const inEpisodeMinute = (t) => Number.isFinite(t) && t >= start - HOUR && t <= now + DAY;
  const inEpisodeDate = (t) => Number.isFinite(t) && localYmd(t) >= localYmd(start) && t <= now + DAY;
  const partyOfNote = (n) => (_isUptime(n) ? 'Uptime Center' : (shortParty(n.location) || dealerShort));
  const ownerOfNote = () => 'dealer';

  // ── AAP row ──
  const created = _ms(row.created);
  if (row.workRequestId && created != null && inEpisodeMinute(created)) {
    const towTo = towPlanned(row) && dealerShort !== 'Dealer' && !/uptime/i.test(dealerShort) ? dealerShort : '';
    const complaint = _one(_s(row.issueDetails).replace(/https?:\/\/\S+/g, ' '));
    cands.push(_cand('wr_opened', created, 'minute', 'aap', 'wr:' + row.workRequestId, 'Completed action',
      CE.offsiteDealer(row) ? 'dealer' : 'vendor', 'ours',
      { vendor: vendorShort, complaint: complaint.split(' ').length >= 3 && complaint.length >= 8 ? _clip(complaint, 20) : '', towTo }, { channel: 'aap' }));
  }
  for (const w of Array.isArray(row._secondaryWRs) ? row._secondaryWRs : []) {
    if (!_isObj(w) || _s(w.completed).trim()) continue;
    const t = _ms(w.created);
    const id = w.workRequestId || w.id;
    if (!id || t == null || t < start - HOUR || t > now) continue;
    cands.push(_cand('wr_opened', t, 'minute', 'aap', 'wr:' + id, 'Completed action', 'vendor', 'ours',
      { vendor: shortParty(w.vendor) || 'Vendor', complaint: _clip(w.issueDetails, 20) }, { channel: 'aap' }));
  }

  // ── Decisiv notes ──
  let notes;
  if (Array.isArray(x.rawNotes) && x.rawNotes.length) notes = FL.parseNotes({ asistNotes: rawNotesText(x.rawNotes), offsiteFacts: row.offsiteFacts });
  else notes = FL.parseNotes(row);
  const ledger = Array.isArray(x.ledger) ? x.ledger : [];
  const threadRows = ledger.filter((r) => r.source === 'thread' && (r.channel === 'decisiv' || r.channel === 'dtna'));
  const gateRows = ledger.filter((r) => r.source === 'write_gate' && r.status === 'sent' && r.what === 'asks');
  const usedGate = new Set();
  const dealerNames = [row.dealerName, dc && dc.dealerName, dc && dc.dealerShortName].filter(Boolean);
  const ofacts = _facts(row.offsiteFacts);
  const usedFacts = new Set();
  const oursNorms = [];
  const factsOfNote = (n) => ofacts.filter((f) => {
    const t = _ms(f.at);
    return t != null && Math.abs(t - n.at) <= MIN && _s(f.author).trim().toLowerCase() === _s(n.author).trim().toLowerCase();
  });
  for (const n of notes) {
    if (!inEpisodeMinute(n.at)) continue;
    const side = _noteSide(n);
    const ref = _noteRef(n);
    // asistNotes sections ("--- Service Request responses ---") follow the last note; they are not its text.
    const text = _s(n.text).split(/\n---\s[^\n]*---/)[0];
    const nf = factsOfNote(n);
    for (const f of nf) usedFacts.add(f);
    const storedText = redact(_one(text)).slice(0, 600);
    if (side === 'amazon') {
      ours.decisiv.push(n.at);
      oursNorms.push({ at: n.at, norm: norm(text) });
      const d24 = d24Commitment(text, n.at);
      if (d24) cands.push(_d24Cand(d24, n.at, 'minute', 'decisiv', 'cm:rr:' + ref, dealerShort));
      if (CE.isTowRequestTemplate(text)) {
        const yard = (/Location\s*:\s*([A-Z]{3}\d{1,2})\b/.exec(text) || [])[1] || row.domicileSite || '';
        const towCo = _one((/Please\s+assign\s+to\s+([^.@\n]{2,60})/i.exec(text) || [])[1] || '');
        cands.push(_cand('tow_requested', n.at, 'minute', 'decisiv', ref, 'Completed action', 'oem_uptime', 'ours',
          { yard, notDrivable: /Unit\s+Drive-?able\s*:\s*NO/i.test(text), towCo, uptimeParty: 'Uptime Center', ownerSub: 'tow assignment' },
          { channel: 'decisiv', text: storedText }, { norm: norm(text), authorKey: sha1(n.author).slice(0, 8) }));
        continue;
      }
      if (APPROVED_RE.test(text) || nf.some((f) => f.kind === 'estimate' && f.amountStatus === 'approved')) {
        cands.push(_cand('estimate_approved', n.at, 'minute', 'decisiv', ref, 'Completed action', 'dealer', 'ours', {},
          { channel: 'decisiv', text: storedText }, { chain: 'estimate_approved', value: localYmd(n.at) }));
        continue;
      }
      const sha8 = sha1(text).slice(0, 8);
      const tr = threadRows.find((r) => Math.abs(r.at - n.at) <= MIN && _s(r.source_ref).endsWith(':' + sha8));
      let keys = tr ? _keys(tr) : FL.parseOurText(text, { at: n.at }).asks;
      const gate = gateRows.find((r) => !usedGate.has(r.ledger_id) && (r.channel === 'decisiv' || r.channel === 'dtna') && Math.abs(r.at - n.at) <= MIN);
      if (gate) {
        usedGate.add(gate.ledger_id);
        const gk = _keys(gate);
        if (gk.length) keys = gk;
        // §8 rule 9: the write-gate send owns the event; the thread note read back is a confirmation of it.
        cands.push(_cand('followup_sent', gate.at, 'minute', 'ledger', 'fl:' + gate.ledger_id, 'Completed action', 'dealer', 'ours',
          { asks: keys, channel: 'Decisiv' }, { channel: 'decisiv', text: storedText }));
        cands.push(_cand('followup_sent', Math.max(n.at, gate.at + 1), 'minute', 'ledger', 'fl:' + gate.ledger_id, 'Completed action', 'dealer', 'ours',
          { asks: keys, channel: 'Decisiv' }, { channel: 'decisiv' }, { confirmSource: 'decisiv' }));
        continue;
      }
      if (keys.length) {
        cands.push(_cand('followup_sent', n.at, 'minute', 'decisiv', ref, 'Completed action', 'dealer', 'ours',
          { asks: keys, channel: 'Decisiv' }, { channel: 'decisiv', text: storedText }));
      } else {
        cands.push(_cand('our_note', n.at, 'minute', 'decisiv', ref, 'Completed action', 'dealer', 'ours',
          { channel: 'Decisiv', ask: _clip(text, 20) }, { channel: 'decisiv', text: storedText }));
      }
      continue;
    }
    // Theirs: dealer / Uptime (oem) / vendor.
    if (URL_ONLY_RE.test(text) || NOISE_RE.test(_stripLead(text))) continue;
    // §8 rule 8: an Uptime repost of one of our notes is never dealer evidence.
    const nn = norm(text);
    if (oursNorms.some((o) => n.at >= o.at && n.at - o.at <= 72 * HOUR && _contains(o.norm, nn))) continue;
    const party = partyOfNote(n);
    const est = /approval requested for the estimate version\s*(\d+)/i.exec(text);
    if (est) {
      cands.push(_cand('estimate_submitted', n.at, 'minute', 'decisiv', ref + ':estimate', 'Reported', 'amazon', 'theirs',
        { version: 'V' + est[1], party }, { channel: 'decisiv', text: storedText, reply: true }, { norm: nn, authorKey: sha1(n.author).slice(0, 8) }));
      continue;
    }
    const isQ = FL.isQuestionToUs({ side: side === 'amazon' ? 'amazon' : (side === 'unknown' ? 'dealer' : side), text, location: n.location }, dealerNames);
    const base = { at: n.at, precision: 'minute', source: 'decisiv', ref, party, text, storedText };
    const fc = [];
    for (const f of nf) {
      if (f.side === 'amazon') continue;
      const fcand = _factCand(f, base);
      if (fcand) fc.push(fcand);
      if (f.kind === 'etcMention' && f.marker === 'met' && (f.chain === 'repairCompletion' || f.etcKind === 'repairCompletion')) {
        claims.push({ at: n.at, side: n.side, text, source: 'decisiv', party, ref: ref + ':done' });
      }
    }
    if (!nf.some((f) => f.marker === 'met' && (f.chain === 'repairCompletion' || f.etcKind === 'repairCompletion'))
      && CE.STAGE_TEXT_RE.test(text) && /asset is ready|asset ready/i.test(text) && CE.dealerAuthored(Object.assign({}, n, { side: n.side }))) {
      claims.push({ at: n.at, side: n.side, text, source: 'decisiv', party, ref: ref + ':done' });
    }
    for (const c of fc) { c.norm = norm(text); c.authorKey = sha1(n.author).slice(0, 8); cands.push(c); }
    if (isQ || !fc.length) {
      const ev = { channel: 'decisiv', text: storedText, reply: true };
      if (isQ) ev.question = { text: _clip(_stripLead(text), 16), channel: 'decisiv' };
      cands.push(_cand('dealer_replied', n.at, 'minute', 'decisiv', ref + (fc.length ? ':reply' : ''), 'Reported', isQ ? 'amazon' : ownerOfNote(n), 'theirs',
        { party, text: _clip(_stripLead(text), 40) }, ev, { norm: norm(text), authorKey: sha1(n.author).slice(0, 8), contextMethod: 'clip' }));
    } else if (fc.length) {
      fc[0].evidence.reply = true;
    }
  }
  // Facts whose note is not in the parsed text (older than page 1, §21) -> their own clip events.
  for (const f of ofacts) {
    if (usedFacts.has(f) || f.side === 'amazon' || ROUTINE_KINDS.has(f.kind)) continue;
    const t = _ms(f.at);
    if (t == null || !inEpisodeMinute(t)) continue;
    const ref = 'df:' + sha1(_s(f.at) + '|' + _s(f.side) + '|' + _s(f.snippet)).slice(0, 12);
    const party = f.side === 'oem' ? 'Uptime Center' : dealerShort;
    const base = { at: t, precision: 'minute', source: 'decisiv', ref, party, text: f.snippet, storedText: redact(_one(f.snippet)).slice(0, 300) };
    const c = _factCand(f, base);
    if (c) { c.contextMethod = 'clip'; c.norm = norm(f.snippet); c.authorKey = sha1(f.author || '').slice(0, 8); c.evidence.reply = true; cands.push(c); }
    if (f.kind === 'etcMention' && f.marker === 'met' && (f.chain === 'repairCompletion' || f.etcKind === 'repairCompletion') && !CE.isTowRequestTemplate(f.snippet)) {
      claims.push({ at: t, side: f.side, text: f.snippet, source: 'decisiv', party, ref: ref + ':done' });
    }
  }
  for (const gate of gateRows) {
    if (usedGate.has(gate.ledger_id) || gate.at < start - HOUR) continue;
    ours[gate.channel === 'dtna' ? 'dtna' : 'decisiv'].push(gate.at);
    cands.push(_cand('followup_sent', gate.at, 'minute', 'ledger', 'fl:' + gate.ledger_id, 'Completed action', 'dealer', 'ours',
      { asks: _keys(gate), channel: gate.channel === 'dtna' ? 'DTNA' : 'Decisiv' }, { channel: gate.channel }));
  }

  // ── Relay comments ──
  const msgs = FL.relayMessages(row, { now, episode: { startMs: start } });
  const returnTowRule = msgs.some((m) => RETURN_TOW_RULE_RE.test(m.text));
  const desc = _one(row.issueDetails).toLowerCase();
  const descHead = desc.length >= 20 ? desc.slice(0, 40) : '';
  for (const m of msgs) {
    const precision = m.atFallback ? 'date' : 'minute';
    if (precision === 'date' ? !inEpisodeDate(m.at) : !inEpisodeMinute(m.at)) continue;
    const text = _s(m.text);
    if (m.side === 'system' || URL_ONLY_RE.test(text) || NOISE_RE.test(text)) continue;
    // The WR description posted as the first comment is the wr_opened event itself.
    if (descHead && _one(text).toLowerCase().startsWith(descHead)) continue;
    const ref = _ref('rc:', [localYmd(m.at), m.author, text]);
    const storedText = redact(_one(text)).slice(0, 600);
    if (TOW_IN_PROCESS_RE.test(text)) {
      cands.push(_cand('tow_in_progress', m.at, precision, 'relay', ref, 'Reported', 'oem_uptime', 'theirs',
        { returnTowRule, ownerSub: 'tow assignment' }, { channel: 'relay', text: storedText }));
      continue;
    }
    if (TOW_DONE_RE.test(text)) {
      cands.push(_cand('tow_completed', m.at, precision, 'relay', ref, 'Reported', 'dealer', 'theirs', { dealer: dealerShort }, { channel: 'relay', text: storedText }));
      continue;
    }
    if (m.side === 'amazon') {
      if (CORRECTION_RE.test(text)) correctionAt = Math.max(correctionAt || 0, m.at);
      if (!m.echo) ours.relay.push(m.at);
      const claimSentence = text.split(/(?<=[.!?])\s+|\n+/).find((s) => CLAIM_RE.test(s) && !NOT_CLAIM_RE.test(s) && !CE.isAskSentence(s));
      if (claimSentence && !CE.isTowRequestTemplate(text)) {
        claims.push({ at: m.at, precision, side: 'amazon', text, source: 'relay', claimSource: 'relay', party: 'AAP internal note', ref: ref + ':done' });
      }
      const d24 = d24Commitment(text, m.at);
      if (d24) cands.push(_d24Cand(d24, m.at, precision, 'relay_reported', 'cm:rr:' + ref, dealerShort));
      if (APPROVED_RE.test(text)) {
        ours.decisiv.push(m.at);   // the approval itself is made in the dealer portal and answers a pending approval question
        cands.push(_cand('estimate_approved', m.at, precision, 'relay', ref, 'Completed action', 'dealer', 'ours', {},
          { channel: 'relay', text: storedText }, { chain: 'estimate_approved', value: localYmd(m.at) }));
        continue;
      }
      cands.push(_cand('relay_update_posted', m.at, precision, 'relay', ref, 'Completed action', '', 'ours', {}, { channel: 'relay' }));
      continue;
    }
    if (m.side === 'vendor' || m.side === 'unknown') {
      const outside = m.side === 'unknown';
      const party = outside ? 'Outside party' : vendorShort;
      const isQ = !outside && (text.includes('?') || FL.TO_US_RE.test(text));
      const ev = { channel: 'relay', text: storedText, reply: true };
      if (isQ) ev.question = { text: _clip(text, 16), channel: 'relay' };
      cands.push(_cand('dealer_replied', m.at, precision, 'relay', ref, 'Reported', isQ ? 'amazon' : (outside ? '' : 'vendor'), 'theirs',
        { party, text: _clip(text, 40) }, ev, { contextMethod: 'clip' }));
      if (CLAIM_RE.test(text) && !NOT_CLAIM_RE.test(text)) claims.push({ at: m.at, precision, side: 'vendor', text, source: 'relay', claimSource: 'relay', party, ref: ref + ':done' });
    }
  }
  // Relay facts (exact times): call attempts and the facts our call logs / vendor comments carry.
  for (const f of _facts(row.relayFacts)) {
    const t = _ms(f.at);
    if (t == null || !inEpisodeMinute(t)) continue;
    const ref = 'rf:' + (f.id || sha1(_s(f.at) + '|' + _s(f.kind) + '|' + _s(f.snippet)).slice(0, 12));
    if (f.kind === 'callAttempt') {
      cands.push(_cand('call_attempt', t, 'minute', 'relay', ref, 'Completed action', 'dealer', 'ours', { outcome: f.value || f.outcome }, { channel: 'relay' }));
      continue;
    }
    if (f.side !== 'amazon' && f.side !== 'vendor') continue;
    const c = _factCand(f, { at: t, precision: 'minute', source: 'relay', ref, party: dealerShort, text: f.snippet, storedText: redact(_one(f.snippet)).slice(0, 300) });
    if (c) { c.actorSide = 'theirs'; c.evidence.relayed = f.side === 'amazon'; if (f.side === 'vendor') c.evidence.reply = true; cands.push(c); }
  }

  // ── Decisiv stage history (API-confirmed), flaps under 60 min dropped ──
  const hist = (Array.isArray(row.offsiteStageHistory) ? row.offsiteStageHistory : []).filter(_isObj)
    .map((h) => ({ stage: _s(h.stage), status: _s(h.status), at: _ms(h.at) })).filter((h) => h.at != null).sort((a, b) => a.at - b.at);
  if (!hist.length && row.offsiteStage && _ms(row.offsiteStageSince) != null) hist.push({ stage: _s(row.offsiteStage), status: _s(row.offsiteStageDetail), at: _ms(row.offsiteStageSince) });
  for (let i = 0; i < hist.length; i++) {
    const h = hist[i];
    const next = hist[i + 1];
    if (next && next.at - h.at < HOUR) continue;
    if (h.at < start - HOUR) continue;
    const approvalOpen = h.stage.toLowerCase() === 'approval' && !/approved/i.test(h.status);
    const atMin = new Date(h.at).toISOString().slice(0, 16);
    cands.push(_cand('stage_changed', h.at, 'minute', 'decisiv', 'st:' + h.stage + '|' + h.status + '|' + atMin, 'Confirmed',
      approvalOpen ? 'amazon' : 'dealer', 'theirs', { stage: h.stage, detail: h.status }, { channel: 'decisiv' },
      { chain: 'stage', value: h.stage.toLowerCase() + '|' + h.status.toLowerCase() }));
    if (h.stage.toLowerCase() === 'ready') claims.push({ at: h.at, side: 'dealer', text: 'Asset Ready', source: 'decisiv', party: dealerShort, ref: 'st:ready:' + atMin, apiStage: true });
  }

  // ── Meaningful Decisiv system notes (note-watch raw JSON only; stored events persist after this build) ──
  const stages = cands.filter((c) => c.kind === 'stage_changed');
  for (const n of Array.isArray(x.rawNotes) ? x.rawNotes : []) {
    const ss = systemStatusOf(n);
    if (!ss) continue;
    const t = _ms(n.created_at || n.createdAt || n.date || n.at);
    if (t == null || !inEpisodeMinute(t)) continue;
    const text = redact(ss.text);
    // A status change the API stage history already shows within the hour is that stage event.
    const val = (/status set to (.+)$/i.exec(text) || [])[1];
    if (val && stages.some((c) => Math.abs(c.at - t) <= HOUR
      && [c.slots.detail, c.slots.stage].some((s) => _s(s).trim().toLowerCase() === val.trim().toLowerCase()))) continue;
    const ref = n.id != null ? 'sys:' + n.id : 'sys:' + sha1(new Date(t).toISOString().slice(0, 16) + '|' + text).slice(0, 12);
    cands.push(_cand('system_status', t, 'minute', 'decisiv', ref, 'Confirmed', ss.owner, 'system', { text }, { channel: 'decisiv' }));
  }

  // ── DTNA case thread ──
  if (_isObj(x.dtnaCase)) {
    for (const m of FL.dtnaMessages(x.dtnaCase, { now, episode: { startMs: start } })) {
      if (!inEpisodeMinute(m.at) || m.side === 'system') continue;
      const ref = 'dtna:' + (m.id || m.at);
      const storedText = redact(_one(m.text)).slice(0, 600);
      if (m.side === 'amazon') {
        ours.dtna.push(m.at);
        const keys = FL.parseOurText(m.text, { at: m.at }).asks;
        if (keys.length) cands.push(_cand('followup_sent', m.at, 'minute', 'dtna', ref, 'Completed action', 'dealer', 'ours', { asks: keys, channel: 'DTNA' }, { channel: 'dtna', text: storedText }));
        else cands.push(_cand('our_note', m.at, 'minute', 'dtna', ref, 'Completed action', 'dealer', 'ours', { channel: 'DTNA', ask: _clip(m.text, 20) }, { channel: 'dtna', text: storedText }));
        continue;
      }
      const party = m.side === 'oem' ? 'Uptime Center' : dealerShort;
      const isQ = FL.isQuestionToUs({ side: m.side, text: m.text, location: '' }, dealerNames);
      const ev = { channel: 'dtna', text: storedText, reply: true };
      if (isQ) ev.question = { text: _clip(m.text, 16), channel: 'dtna' };
      cands.push(_cand('dealer_replied', m.at, 'minute', 'dtna', ref, 'Reported', isQ ? 'amazon' : 'dealer', 'theirs', { party, text: _clip(m.text, 40) }, ev, { contextMethod: 'clip' }));
    }
  }

  // ── Commitments (read-only ap_fu_commitment rows; parser fallback when the table is missing) ──
  let commitRows = x.commitments;
  if (!Array.isArray(commitRows)) {
    const msgsIn = notes.filter((n) => n.side === 'dealer' || n.side === 'oem').map((n) => ({ at: n.at, side: n.side, source: 'decisiv', text: n.text }));
    commitRows = FC.parseCommitments(msgsIn, { now, unit: unitId }).commitments.map((c) => ({ msg_key: c.msgKey, side: c.side, source: c.source, at: c.at, due_at: c.dueAt }));
  }
  for (const c of commitRows) {
    if (!_isObj(c) || !Number.isFinite(c.due_at) || !Number.isFinite(c.at) || c.at < start - HOUR) continue;
    if (c.side !== 'dealer' && c.side !== 'oem' && c.side !== 'vendor') continue;
    const party = c.side === 'oem' ? 'Uptime Center' : (c.side === 'vendor' ? vendorShort : dealerShort);
    cands.push(_cand('dealer_commitment', c.at, 'minute', c.source === 'relay' ? 'relay' : 'decisiv', 'cm:' + c.msg_key, 'Reported', 'dealer', 'theirs',
      { party, due: c.due_at }, { due: c.due_at, party }));
  }

  // ── Manual / email entries ──
  const man = manualCandidates({ unitId, episode: ep, notesEntry: x.notesEntry, manualMeta: x.manualMeta, now, existing: x.existing, email: x.email });
  for (const c of man) cands.push(c);

  const towPend = CE.towPending({ row, dcEntry: dc, notes, now });
  return { candidates: cands, claims, oursByChannel: ours, correctionAt, notes, dealerShort, vendorShort, towPending: towPend };
}

/**
 * servicingDealerName(row, dc) -> the servicing dealer's full name. The row / Decisiv dealer is often
 * the Uptime Center desk (MF-1: it coordinates, it does not service), so fall back to the newest
 * dealer-side note location or offsiteFacts dealer fact that is not Uptime / Amazon.
 */
function servicingDealerName(row, dc) {
  const bad = (n) => !n || /uptime|^amazon/i.test(_s(n).trim());
  for (const n of [row && row.dealerName, dc && dc.dealerName]) if (!bad(n)) return _s(n);
  const facts = _facts(row && row.offsiteFacts).filter((f) => f.kind === 'dealer' && f.side === 'dealer' && !bad(f.value) && _ms(f.at) != null)
    .sort((a, b) => _ms(a.at) - _ms(b.at));
  if (facts.length) return _s(facts[facts.length - 1].value);
  return _s((row && row.dealerName) || (dc && dc.dealerName));
}

function towPlanned(row) {
  return /\btow\b/i.test(_s(row.fullConversation)) || /\btow\b/i.test(_s(row.towRefs));
}
function _keys(r) {
  try { const k = typeof r.keys_json === 'string' ? JSON.parse(r.keys_json) : r.keys_json; return Array.isArray(k) ? k.map(String) : []; } catch (_) { return []; }
}
function _d24Cand(d24, at, precision, source, ref, dealerShort) {
  return _cand('dealer_commitment', at, precision, source, ref, 'Reported', 'dealer', 'theirs',
    { party: dealerShort, due: d24.dueAt, reported: true }, { due: d24.dueAt, party: dealerShort, reported: true });
}

/** One fact -> one candidate (or null for facts that are not timeline milestones). */
function _factCand(f, b) {
  const ctx = b.storedText ? T.clampWords(b.storedText, 40) : '';
  const common = (kind, owner, slots, extra) => Object.assign(_cand(kind, b.at, b.precision, b.source, b.ref + ':' + kind + ':' + _s(f.value || f.etcKind || ''), 'Reported',
    owner, 'theirs', Object.assign({ party: b.party }, slots), { channel: b.source, text: b.storedText }), { context: ctx, contextMethod: 'clip' }, extra || {});
  if (f.kind === 'etcMention') {
    const ek = f.etcKind || f.chain;
    if (f.marker || f.negated || !f.value || !/^\d{4}-\d{2}-\d{2}$/.test(_s(f.value))) return null;
    if (ek === 'repairCompletion') return common('etr_provided', 'dealer', { etr: f.value }, { chain: 'etr', value: f.value });
    if (ek === 'partsArrival' || ek === 'partsShip') return common('parts_eta', 'parts_supplier', { eta: f.value }, { chain: 'parts_eta', value: f.value });
    return null;
  }
  if (f.kind === 'partStatus') {
    const v = _s(f.value).toLowerCase();
    if (v === 'backorder') return common('parts_backorder', 'parts_supplier', { noEta: true });
    // Repeated "parts ordered / arrived" reports of the same state are confirmations (chain 'parts_status').
    if (v === 'ordered') return common('parts_ordered', 'parts_supplier', {}, { chain: 'parts_status', value: v });
    if (v === 'shipped') return common('parts_shipped', 'parts_supplier', {}, { chain: 'parts_status', value: v });
    if (v === 'arrived') return common('parts_arrived', 'dealer', {}, { chain: 'parts_status', value: v });
    return null;
  }
  return null;
}

/** sigOf(entry) -> the notes.js signature (MM/DD-stripped, lower-case). */
function sigOf(entry) { return _s(entry).replace(/^\d{2}\/\d{2}\s*[-\u2013]\s*/, '').trim().toLowerCase(); }
function _mmdd(entry) { const m = /^(\d{2})\/(\d{2})/.exec(_s(entry).trim()); return m ? { mm: +m[1], dd: +m[2], mmdd: m[1] + '/' + m[2] } : null; }
function manualRefOf(episodeId, entry) {
  const d = _mmdd(entry);
  return 'man:' + episodeId + ':' + (d ? d.mmdd.replace('/', '') : '0000') + ':' + sha1(sigOf(entry)).slice(0, 12);
}

/** manualCandidates({ unitId, episode, notesEntry, manualMeta, now, existing, email }) -> manual / email candidates. */
function manualCandidates(x) {
  const ep = x.episode;
  const entries = x.notesEntry && Array.isArray(x.notesEntry.manualEntries) ? x.notesEntry.manualEntries : [];
  const meta = Array.isArray(x.manualMeta) ? x.manualMeta : [];
  const out = [];
  for (const entry of entries) {
    const raw = _s(entry).trim();
    if (!raw) continue;
    const d = _mmdd(raw);
    const sig = sigOf(raw);
    const ref = manualRefOf(ep.episodeId, raw);
    const m = d ? (meta.find((r) => r.episodeId === ep.episodeId && r.mmdd === d.mmdd && r.sig === sig)
      || meta.find((r) => r.episodeId === '' && r.mmdd === d.mmdd && r.sig === sig)) : null;
    let at;
    let precision;
    if (m) { at = m.at; precision = 'minute'; } else if (d) {
      const y = _yearFor(d.mm, d.dd, x.now);
      at = new Date(y, d.mm - 1, d.dd, 12, 0, 0).getTime();
      precision = 'date';
    } else { at = ep.openedAt; precision = 'date'; }
    const em = EM_RE.exec(raw);
    let body = raw.replace(/^\d{2}\/\d{2}\s*[-\u2013]?\s*/, '').replace(/\s*\[em:[0-9a-f]{8}\]\s*$/i, '');
    const imported = /\(AI unavailable\)|\bNext\s*:/i.test(body);
    const evidence = { sig, mmdd: d ? d.mmdd : '', imported, channel: em ? 'email' : 'manual' };
    if (!em) {
      out.push(Object.assign(_cand('manual', at, precision, 'manual', ref, 'Manual', '', 'ours', { text: redact(_one(body)) }, evidence), { metaTime: !!m }));
      continue;
    }
    body = body.replace(/\s*\(per [^)]*\)\s*/gi, ' ');
    const prev = x.existing && x.existing.get ? x.existing.get('email|' + ref) : null;
    let sender = prev && prev.evidence && prev.evidence.sender ? prev.evidence.sender : null;
    const today = localYmd(x.now);
    if (!sender || (sender.unresolved && sender.day !== today)) {
      sender = emailSenderOf(em[0], x.email);
      if (sender.unresolved) sender = { unresolved: true, day: today };
    }
    evidence.sender = sender;
    const text = redact(_one(body));
    if (sender.external) {
      // D26: an outside sender is an outside reply ("<Org> replied"), Reported; it moves Waiting on.
      evidence.reply = true;
      out.push(Object.assign(_cand('dealer_replied', at, precision, 'email', ref, 'Reported', 'dealer', 'theirs',
        { party: sender.org, text: T.clampWords(text, 40) }, evidence), { contextMethod: 'clip', metaTime: !!m }));
    } else {
      out.push(Object.assign(_cand('email', at, precision, 'email', ref, sender.internal ? 'Manual' : 'Reported', '', 'ours', { text }, evidence), { metaTime: !!m }));
    }
  }
  return out;
}

module.exports = {
  COMMIT_GRACE_MS, D24_RE, D24_CALL_RE, CLAIM_RE,
  collect, systemStatusOf, shortParty, emailSenderOf, emailCache, d24Commitment, rawNotesText, manualCandidates, manualRefOf, sigOf, norm, redact, localYmd,
  _ymdEnd,
};
