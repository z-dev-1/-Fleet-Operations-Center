'use strict';
/**
 * autopilot/fu-commitments.js — dealer / vendor commitments ("will update tomorrow",
 * "follow up Thursday") parsed from cached message text (off-site follow-up design §B7.3).
 * Pure: no I/O. Relative dates resolve against the message time, never today. A commitment
 * is accepted only when its due time is at most 5 business days after the message; a later
 * parts-arrival date becomes a parts ETA instead.
 */

const crypto = require('crypto');
const T = require('./fu-timing');

const BOUND_BUSINESS_DAYS = 5;
const WINDOW = 60;
const SNIPPET_MAX = 160;
const LEAD = String.raw`(?:will|we'?ll|i'?ll|to|should|going to|plan(?:ning)? to|expect(?:ing)? to)`;
const TRIGGERS = [
  { re: new RegExp(String.raw`\b${LEAD}\s+(update|advise|follow[\s-]?up|call(?: you)?(?: back)?|let you know|get back(?: to you)?|have (?:an )?update|send)\b`, 'gi'), kind: 'verb' },
  { re: new RegExp(String.raw`\b${LEAD}\s+(look at|work on|diagnose|start|get to it)\b`, 'gi'), kind: 'work' },
  { re: /\b(parts?|it|they)\s+(will\s+)?(arrive|arriving|arrives)\b/gi, kind: 'work', arrive: true },
  { re: /\b(check(ing)?\s+back|follow[\s-]?up|call\s+back)\s+(in\s+)?on\s+/gi, kind: 'call' },
  // A follow-up / check-back stated directly with a day ("follow up Thursday").
  { re: /\b(check(ing)?\s+back|follow[\s-]?up|call\s+back)\s+(?=(?:mon|tues|wednes|thurs|fri|satur|sun)day\b|tomorrow\b|today\b)/gi, kind: 'call' },
  { re: /\bcall\s+(you\s+)?back\s+(after|before|at|by)\s+/gi, kind: 'call' },
  { re: /\badvised\s+(checking|to check)\s+back\b/gi, kind: 'call' },
  { re: /\b(update|eta|etr)\s+by\s+/gi, kind: 'update' },
];
const VAGUE_RE = /\bwhen(ever)? possible\b|\bas soon as (?:we|i|they|it) can\b|\bonce (?:i|we) (?:get|hear|receive)\b|\bwhen (?:i|we) (?:get|hear|receive)\b/i;
const WEEKDAYS = { sun: 0, mon: 1, tues: 2, wednes: 3, thurs: 4, fri: 5, satur: 6 };
const PHRASE_RE = /\b(today)\b|\b(eod|end of (?:the )?day)\b|\b(tomorrow)\b|\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b(next week)\b|\bin (\d) (business )?days?\b|(?<![\d/])(\d{1,2})\/(\d{1,2})(?![\d/])|\bafter (\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/gi;

function _num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : null; }
function _sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function _dayAt(ms, h, m) { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m || 0).getTime(); }
function _redact(s) {
  return String(s == null ? '' : s)
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '')
    .replace(/\(?\b\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g, '')
    .replace(/\$\s?[\d,]+(?:\.\d{1,2})?/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ').trim();
}
function _kindOf(trig, m) {
  if (trig.kind !== 'verb') return trig.kind;
  const v = String(m[1] || '').toLowerCase();
  if (/^follow/.test(v)) return 'follow_up';
  if (/^call/.test(v)) return 'call';
  return 'update';
}

/** Due time (ms) for one matched phrase at message time atMs, or null. */
function _resolveMatch(m, atMs, cfg) {
  const opts = { businessDays: !(cfg && cfg.businessDays === false) };
  if (m[1] || m[2]) return _dayAt(atMs, 17);
  if (m[3]) return _dayAt(T.addBusinessDays(atMs, 1, opts), 17);
  if (m[4]) {
    const want = WEEKDAYS[m[4].toLowerCase()];
    let d = _dayAt(atMs, 0);
    for (let i = 0; i < 7; i++) { d = _dayAt(d + 36 * 3600e3, 0); if (new Date(d).getDay() === want) break; }
    return _dayAt(d, 17);
  }
  if (m[5]) {
    let d = _dayAt(atMs, 0);
    for (let i = 0; i < 7; i++) { d = _dayAt(d + 36 * 3600e3, 0); if (new Date(d).getDay() === 1) break; }
    return _dayAt(d, 17);
  }
  if (m[6]) {
    const n = +m[6];
    if (m[7]) return _dayAt(T.addBusinessDays(atMs, n, opts), 17);
    const d = new Date(atMs);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 17).getTime();
  }
  if (m[8]) {
    const mo = +m[8] - 1;
    const day = +m[9];
    if (mo < 0 || mo > 11 || day < 1 || day > 31) return null;
    const y = new Date(atMs).getFullYear();
    let t = new Date(y, mo, day, 17).getTime();
    if (t < atMs - 30 * T.DAY) t = new Date(y + 1, mo, day, 17).getTime();
    return t;
  }
  if (m[10]) {
    let h = +m[10] % 12;
    if (m[12].toLowerCase() === 'pm') h += 12;
    return _dayAt(atMs, h, m[11] ? +m[11] : 0);
  }
  return null;
}

/** resolveDue(phrase, atMs, cfg) -> due ms of the first time phrase in `phrase`, or null. */
function resolveDue(phrase, atMs, cfg) {
  const at = _num(atMs);
  if (at == null) return null;
  const re = new RegExp(PHRASE_RE.source, 'gi');
  const m = re.exec(String(phrase || ''));
  return m ? _resolveMatch(m, at, cfg) : null;
}

/** The latest due time a commitment made at atMs may have (5 business days, 17:00 local). */
function boundOf(atMs, cfg) {
  return _dayAt(T.addBusinessDays(atMs, BOUND_BUSINESS_DAYS, { businessDays: !(cfg && cfg.businessDays === false) }), 17);
}

function _nearestPhrase(text, tStart, tEnd) {
  const lo = Math.max(0, tStart - WINDOW);
  const hi = Math.min(text.length, tEnd + WINDOW);
  const re = new RegExp(PHRASE_RE.source, 'gi');
  let best = null;
  let m;
  while ((m = re.exec(text))) {
    const s = m.index;
    const e = s + m[0].length;
    if (e <= lo) continue;
    if (s >= hi) break;
    const after = s >= tStart;
    const dist = after ? Math.max(0, s - tEnd) : Math.max(0, tStart - e);
    if (!best || dist < best.dist || (dist === best.dist && after && !best.after)) best = { m, dist, after };
  }
  return best ? best.m : null;
}

/**
 * parseCommitments(messages, { now, businessDays, unit }) -> { commitments, pendingAi, partsEtas }
 * messages: [{ at, side, source, text }]; only dealer / oem (Decisiv, DTNA) and vendor (Relay) sides count.
 */
function parseCommitments(messages, opts) {
  const o = opts || {};
  const cfg = { businessDays: o.businessDays !== false };
  const commitments = [];
  const pendingAi = [];
  const partsEtas = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const side = msg.side;
    if (side !== 'dealer' && side !== 'oem' && side !== 'vendor') continue;
    const at = _num(msg.at);
    const text = String(msg.text || '');
    if (at == null || !text.trim()) continue;
    const source = msg.source === 'relay' || side === 'vendor' ? 'relay' : 'decisiv';
    const msgKey = String(o.unit || '') + '|' + side + '|' + at + '|' + _sha1(text);
    const bound = boundOf(at, cfg);
    let chosen = null;
    let triggered = null;
    let resolvedAny = false;
    const hits = [];
    for (const trig of TRIGGERS) {
      const re = new RegExp(trig.re.source, 'gi');
      let m;
      while ((m = re.exec(text))) hits.push({ trig, m, start: m.index, end: m.index + m[0].length });
    }
    hits.sort((a, b) => a.start - b.start);
    for (const h of hits) {
      if (!triggered) triggered = h;
      const pm = _nearestPhrase(text, h.start, h.end);
      const due = pm ? _resolveMatch(pm, at, cfg) : null;
      if (due == null) continue;
      resolvedAny = true;
      if (h.trig.arrive) partsEtas.push({ ymd: T.localYmd(due), at, side, source });
      if (due > bound || chosen) continue;
      const s0 = Math.max(0, Math.min(h.start, pm.index) - 40);
      chosen = {
        side, source, at, dueAt: due, kind: _kindOf(h.trig, h.m),
        text: _redact(text.slice(s0, s0 + SNIPPET_MAX * 2)).slice(0, SNIPPET_MAX),
        via: 'parser', confidence: 1, msgKey,
      };
    }
    if (chosen) commitments.push(chosen);
    else if (triggered && !resolvedAny && !VAGUE_RE.test(text)) {
      const s0 = Math.max(0, triggered.start - 40);
      pendingAi.push({ msgKey, side, source, at, text: _redact(text.slice(s0, s0 + SNIPPET_MAX * 2)).slice(0, SNIPPET_MAX) });
    }
  }
  return { commitments, pendingAi, partsEtas };
}

/**
 * activeCommitment(list, lastDealerUpdateAt, now, cfg) -> the newest dated commitment that no
 * later update cleared (an update within 60 s of the commitment is the message that carried it).
 */
function activeCommitment(list, lastDealerUpdateAt, now, cfg) {
  const upd = _num(lastDealerUpdateAt);
  const nowMs = _num(now);
  let best = null;
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || _num(c.dueAt) == null || _num(c.at) == null) continue;
    if (nowMs != null && c.at > nowMs) continue;
    if (!best || c.at > best.at) best = c;
  }
  if (!best) return null;
  if (upd != null && upd > best.at + 60e3) return null;
  const grace = ((cfg && Number.isFinite(cfg.commitmentGraceHours)) ? cfg.commitmentGraceHours : 3) * T.HOUR;
  return Object.assign({}, best, { graceUntil: best.dueAt + grace });
}

/**
 * validateAiCommitment(ai, message, cfg) -> commitment | null. The AI fallback result is used
 * only with a parseable dueDate inside [message day, bound], confidence >= the minimum and a
 * snippet that is a substring of the message text.
 */
function validateAiCommitment(ai, message, cfg) {
  const a = ai && typeof ai === 'object' ? ai : null;
  const msg = message && typeof message === 'object' ? message : null;
  if (!a || !msg) return null;
  const at = _num(msg.at);
  const text = String(msg.text || '');
  const min = cfg && Number.isFinite(cfg.aiCommitmentMinConfidence) ? cfg.aiCommitmentMinConfidence : 0.7;
  const day = T.ymdMs(a.dueDate);
  if (at == null || day == null) return null;
  if (!(Number(a.confidence) >= min)) return null;
  const snip = typeof a.snippet === 'string' ? a.snippet.trim() : '';
  if (!snip || !text.toLowerCase().includes(snip.toLowerCase())) return null;
  const due = _dayAt(day, 17);
  if (day < _dayAt(at, 0) || due > boundOf(at, cfg)) return null;
  return {
    side: msg.side, source: msg.source, at, dueAt: due, kind: 'update', text: _redact(snip).slice(0, SNIPPET_MAX),
    via: 'ai', confidence: Number(a.confidence), msgKey: msg.msgKey || null,
  };
}

module.exports = { BOUND_BUSINESS_DAYS, parseCommitments, activeCommitment, resolveDue, boundOf, validateAiCommitment };
