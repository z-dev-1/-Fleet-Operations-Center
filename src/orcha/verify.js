/**
 * orcha/verify.js -- Quick verify mode.
 *
 * When Quick is the lane that produced an answer, extra Quick passes critique
 * the answer against the original prompt, correct it when needed, and code
 * checks (unit IDs, amounts, dates, carrier redaction) override the AI.
 *
 * Everything here is pure except createVerifier(), which takes all I/O through
 * injected deps. This module never requires relay.js (relay injects `ask`).
 * Quick never sends or acts: critique calls are text-only and carry the relay's
 * no-send guard because they are answered by the Quick lane only.
 */

const logger = require('../utils/logger')('ai-verify');
const { redactForSharing } = require('./redact_sharing');

// ── constants ────────────────────────────────────────────────────────────────
const VERIFY_MODES = Object.freeze(['off', 'important', 'everything']);
const CRITIQUE_MARKER = '[[FLEET-VERIFY-CRITIQUE v1]]';
const MAX_EXTRA_PASSES = 2;
const PASS_TIMEOUT_MS = 60000;
const MIN_REMAINING_MS = 10000;
const TOTAL_BUDGET_MS = 150000;
const LOG_CAP = 300;
const TEXT_CAP = 600;
const MAX_CRITIQUE_CHARS = 90000;
const QUEUE_CAP_PER_SOURCE = 3;
const MAX_RUNNING = 2;
const VERIFY_EXTRA_MS = 60000;          // reason() only
const OUTBOUND_VERIFY_EXTRA_MS = 45000; // carrier briefing, ready-pickup (30000 + 45000 = 75000)
const HANDLER_VERIFY_BUDGET_MS = 85000; // PM alert handler, shared by its two sequential AI calls
const BUDGET_MARGIN_MS = 2000;
const SOURCE_TABLE_ENABLED = true;
const USER_FACING_SOURCES = Object.freeze(['fleet_chat', 'internal_qa', 'ui_ai_ask']);

// kind -> { outbound, carrier, failClosed, important }
function _k(outbound, carrier, failClosed, important) {
  return Object.freeze({ outbound: !!outbound, carrier: !!carrier, failClosed: !!failClosed, important: important !== false });
}
const KINDS = Object.freeze({
  'autopilot-planner': _k(false, false, false),
  'followup-suggest': _k(true, false, true),
  'repair-timeline': _k(false, true, false),
  'dbr-cells': _k(false, false, false),
  'dbr-lookup': _k(false, false, false),
  'longdwell-fill': _k(false, false, true),
  'ui-draft': _k(false, false, false),
  'ui-generic': _k(false, false, false, false),
  'fleet-chat': _k(false, false, false),
  'justme-envelope': _k(false, false, false),
  'internal-qa': _k(false, false, false),
  'carrier-answer': _k(false, true, false),
  'carrier-briefing': _k(true, true, true),
  'briefing': _k(false, false, false),
  'timeline-digest': _k(false, false, false),
  'deep-scan': _k(false, false, true),
  'wr-comment-draft': _k(true, false, false),
  'wr-action-draft': _k(true, false, false),
  'dtna-comment': _k(true, false, false),
  'email-reply': _k(true, false, false),
  'slack-draft': _k(true, false, false),
  'slack-auto': _k(true, true, true),
  'escalation-suggest': _k(false, false, false),
  'repair-intel': _k(false, false, false),
  'daily-tasks': _k(false, false, false),
  'breakdown': _k(false, false, false),
  'vendor-write': _k(false, false, true),
  'rca-autofill': _k(false, false, true),
  'aperia-share': _k(true, true, false),
  'zoom-summary': _k(false, false, false),
  'heartbeat-auto': _k(false, false, true),
  'reconcile': _k(false, false, true),
  'generic': _k(false, false, false, false),
});

// relay source -> kind. email_intel and email_actions are NOT here: email-reply
// verification is deferred until ai.quick.allowUntrusted is deliberately enabled
// (those calls never reach Quick today). autopilot-followup is tagged explicitly.
const SOURCE_KINDS = Object.freeze({
  autopilot: 'autopilot-planner',
  repair_timeline: 'repair-timeline',
  fleet_dbr: 'dbr-cells',
  dbr_lookup: 'dbr-lookup',
  fleet_chat: 'fleet-chat',
  internal_qa: 'internal-qa',
  carrier_intel: 'carrier-answer',
  carrier_briefing: 'carrier-briefing',
  briefing: 'briefing',
  timeline_digest: 'timeline-digest',
  deep_scan: 'deep-scan',
  deep_scan_unit: 'deep-scan',
  relay_comment_draft: 'wr-comment-draft',
  relay_action_draft: 'wr-action-draft',
  dtna_comment_draft: 'dtna-comment',
  slack_dm_legacy: 'slack-draft',
  slack_channel_draft: 'slack-draft',
  ready_pickup_notice: 'slack-auto',
  ready_pickup_reply: 'slack-auto',
  pm_alert_fanout: 'slack-auto',
  pm_alert_reply: 'slack-auto',
  escalation_suggest: 'escalation-suggest',
  repair_intel_analysis: 'repair-intel',
  repair_intel_unit: 'repair-intel',
  'reason:tasks': 'daily-tasks',
  breakdown_analysis: 'breakdown',
  breakdown_summary: 'breakdown',
  volvo_ck82: 'vendor-write',
  rca_autofill: 'rca-autofill',
  aperia_share: 'aperia-share',
  zoom_transcript_summary: 'zoom-summary',
  'reason:relay-reconcile': 'reconcile',
});

const SKIP_SOURCES = Object.freeze(['slack_chime_in_gate', 'slack_directed_gate', 'reason:email-triage', 'fas_agent', 'fas_shadow',
  'dev_quick_smoke', 'offline_rewrite', 'fleet-brain', 'orcha_ws', 'canonical_runner', 'sync']);
const SKIP_SOURCE_PREFIXES = Object.freeze([]);

const RENDERER_VERIFY_KINDS = Object.freeze(['longdwell-fill', 'ui-draft']);

// ── small pure helpers ───────────────────────────────────────────────────────
function clip(text, n) {
  const s = typeof text === 'string' ? text : (text == null ? '' : String(text));
  return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s;
}

const SECRET_RES = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bAKIA[0-9A-Z]{12,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{6,}/g,
  /\b(token|secret|password|api[_-]?key|authorization)\s*[:=]\s*["']?[^\s"',;]{6,}/gi,
];
function scrub(text) {
  let s = typeof text === 'string' ? text : (text == null ? '' : String(text));
  for (const re of SECRET_RES) s = s.replace(re, (m, k) => (k ? k + '=[redacted]' : '[redacted]'));
  return clip(s, TEXT_CAP);
}

function pushEntry(list, entry, cap = LOG_CAP) {
  const arr = Array.isArray(list) ? list : [];
  arr.push(entry);
  while (arr.length > cap) {
    let idx = arr.findIndex((e) => !(e && e.ref));
    if (idx < 0) idx = 0;
    arr.splice(idx, 1);
  }
  return arr;
}

function _dayKey(now) {
  const d = new Date(typeof now === 'number' ? now : Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function bumpCounter(counter, badge, now) {
  const day = _dayKey(now);
  const c = (counter && typeof counter === 'object') ? counter : {};
  const base = c.day === day
    ? { day, checked: c.checked | 0, corrected: c.corrected | 0, unverified: c.unverified | 0 }
    : { day, checked: 0, corrected: 0, unverified: 0 };
  if (badge === 'checked' || badge === 'corrected' || badge === 'unverified') base[badge] += 1;
  return base;
}

// ai:ask trust boundary: the renderer may only pick an allowlisted kind, as a plain string.
function rendererVerifyKind(askOpts) {
  const v = askOpts && typeof askOpts === 'object' ? askOpts.verify : null;
  return (typeof v === 'string' && RENDERER_VERIFY_KINDS.includes(v)) ? v : null;
}

function holdFromReason(r) { return !!(r && typeof r === 'object' && r.error === 'verify-hold'); }

function verifyOptsFor(relay, kind, verifyOut, extra) {
  try {
    if (!relay || typeof relay.verifyOpts !== 'function') return {};
    const r = relay.verifyOpts(kind, verifyOut, extra);
    return (r && typeof r === 'object' && !Array.isArray(r)) ? r : {};
  } catch (_) { return {}; }
}

// ── format helpers ───────────────────────────────────────────────────────────
function _stripFence(text) {
  const s = String(text == null ? '' : text).trim();
  const m = s.match(/^```[a-zA-Z0-9_-]*\s*\n?([\s\S]*?)\n?```$/);
  return m ? { body: m[1].trim(), fenced: true } : { body: s, fenced: false };
}
function _parseJson(text) {
  const { body } = _stripFence(text);
  if (!body || (body[0] !== '{' && body[0] !== '[')) return { ok: false };
  try {
    const v = JSON.parse(body);
    return (v && typeof v === 'object') ? { ok: true, value: v } : { ok: false };
  } catch (_) { return { ok: false }; }
}
function detectFormat(draft) {
  return _parseJson(draft).ok ? 'json' : 'text';
}
function _refence(candidateBody, draft) {
  const d = _stripFence(draft);
  return d.fenced ? '```json\n' + candidateBody + '\n```' : candidateBody;
}
function _deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) { if (!Object.prototype.hasOwnProperty.call(b, k) || !_deepEqual(a[k], b[k])) return false; }
  return true;
}
function _typeOf(v) { return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v; }

function jsonShapeValidator(draftText) {
  const d = _parseJson(draftText);
  return (candidateText) => {
    if (!d.ok) return { ok: false, text: null };
    const c = _parseJson(candidateText);
    if (!c.ok || _typeOf(c.value) !== _typeOf(d.value)) return { ok: false, text: null };
    if (!Array.isArray(d.value)) {
      const ka = Object.keys(d.value).sort();
      const kc = Object.keys(c.value).sort();
      if (ka.length !== kc.length || ka.some((k, i) => k !== kc[i])) return { ok: false, text: null };
      for (const k of ka) { if (_typeOf(d.value[k]) !== _typeOf(c.value[k])) return { ok: false, text: null }; }
    }
    return { ok: true, text: _refence(_stripFence(candidateText).body, draftText) };
  };
}

function _splitPath(p) { return String(p).replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean); }
function _getPath(obj, parts) {
  let cur = obj;
  for (const k of parts) {
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, k)) return { found: false };
    cur = cur[k];
  }
  return { found: true, value: cur };
}
function _setPath(obj, parts, v) {
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) cur = cur[parts[i]];
  cur[parts[parts.length - 1]] = v;
}
function editableKeysValidator(draftText, editableKeys) {
  const d = _parseJson(draftText);
  const paths = (Array.isArray(editableKeys) ? editableKeys : []).map(_splitPath);
  return (candidateText) => {
    if (!d.ok) return { ok: false, text: null };
    const c = _parseJson(candidateText);
    if (!c.ok || _typeOf(c.value) !== _typeOf(d.value)) return { ok: false, text: null };
    const dm = JSON.parse(JSON.stringify(d.value));
    const cm = JSON.parse(JSON.stringify(c.value));
    for (const parts of paths) {
      const dg = _getPath(dm, parts);
      if (!dg.found) continue;
      const cg = _getPath(cm, parts);
      if (!cg.found) return { ok: false, text: null };
      if (typeof dg.value === 'string') {
        if (typeof cg.value !== 'string' || !cg.value.trim()) return { ok: false, text: null };
        _setPath(dm, parts, '\u0000');
        _setPath(cm, parts, '\u0000');
      }
    }
    if (!_deepEqual(dm, cm)) return { ok: false, text: null };
    return { ok: true, text: _refence(_stripFence(candidateText).body, draftText) };
  };
}
function textShapeValidator(draftText) {
  const draftWasJson = _parseJson(draftText).ok;
  return (candidateText) => {
    if (typeof candidateText !== 'string' || !candidateText.trim()) return { ok: false, text: null };
    if (!draftWasJson && _parseJson(candidateText).ok) return { ok: false, text: null };
    return { ok: true, text: candidateText.trim() };
  };
}
function resolveValidator(target, draft) {
  const t = target || {};
  const fmt = detectFormat(draft);
  const chain = [];
  if (typeof t.validate === 'function') {
    chain.push((cand) => {
      try {
        const r = t.validate(cand);
        if (r && typeof r === 'object') return { ok: r.ok === true, text: typeof r.text === 'string' ? r.text : cand };
        return { ok: r === true, text: cand };
      } catch (_) { return { ok: false, text: null }; }
    });
  }
  if (Array.isArray(t.editableKeys) && t.editableKeys.length) chain.push(editableKeysValidator(draft, t.editableKeys));
  else if (fmt === 'json') chain.push(jsonShapeValidator(draft));
  else chain.push(textShapeValidator(draft));
  return (candidate) => {
    let cur = candidate;
    for (const v of chain) {
      const r = v(cur);
      if (!r || !r.ok) return { ok: false, text: null };
      cur = typeof r.text === 'string' ? r.text : cur;
    }
    return { ok: true, text: cur };
  };
}

// Autopilot planner: only `final` turns are verified; only the summary text may change.
function plannerTurnSkip(draftText) {
  const p = _parseJson(draftText);
  return !(p.ok && p.value && p.value.decision === 'final');
}
const PLANNER_EDITABLE_KEYS = Object.freeze(['result.summary']);

const _EDITABLE_PATH_RE = /^[\w.[\]]{1,60}$/;

// ── target resolution ────────────────────────────────────────────────────────
function normalizeVerifyOpts(rawVerify, source, internalFlags) {
  try {
    const flags = internalFlags || {};
    if (rawVerify === false || flags.__verifyInternal === true) return null;
    let raw = {};
    if (typeof rawVerify === 'string') raw = { kind: rawVerify };
    else if (rawVerify && typeof rawVerify === 'object' && !Array.isArray(rawVerify)) raw = rawVerify;
    let kind = typeof raw.kind === 'string' && raw.kind.length <= 40 ? raw.kind : null;
    if (kind && !Object.prototype.hasOwnProperty.call(KINDS, kind)) kind = 'generic';
    if (!kind && flags.sourceTable !== false && Object.prototype.hasOwnProperty.call(SOURCE_KINDS, source)) kind = SOURCE_KINDS[source];
    if (!kind) kind = 'generic';
    const def = KINDS[kind];
    const target = {
      kind,
      outbound: def.outbound || raw.outbound === true,
      carrier: def.carrier || raw.carrier === true,
      failClosed: def.failClosed || raw.failClosed === true,
      important: def.important,
      validate: typeof raw.validate === 'function' ? raw.validate : null,
      editableKeys: null,
      skipIf: null,
      evidence: typeof raw.evidence === 'string' ? clip(raw.evidence, 20000) : '',
      ref: (typeof raw.ref === 'string' && /^[\w:.-]{1,80}$/.test(raw.ref)) ? raw.ref : null,
      budgetMs: (typeof raw.budgetMs === 'number' && raw.budgetMs >= 1000 && raw.budgetMs <= 300000) ? Math.floor(raw.budgetMs) : null,
      skipReason: null,
    };
    if (raw.editableKeys !== undefined) {
      const ek = raw.editableKeys;
      if (Array.isArray(ek) && ek.length <= 20 && ek.every((p) => typeof p === 'string' && _EDITABLE_PATH_RE.test(p))) target.editableKeys = ek.slice();
      else target.skipReason = 'format-fail';
    }
    if (kind === 'autopilot-planner') {
      target.skipIf = plannerTurnSkip;
      if (!target.editableKeys) target.editableKeys = PLANNER_EDITABLE_KEYS.slice();
    }
    return target;
  } catch (_) { return null; }
}

function _skipped(source) {
  if (typeof source !== 'string') return false;
  if (SKIP_SOURCES.includes(source)) return true;
  return SKIP_SOURCE_PREFIXES.some((p) => source.startsWith(p));
}

function resolveVerifyTarget(opts, mode, flags) {
  try {
    if (mode !== 'important' && mode !== 'everything') return null;
    const o = opts || {};
    if (o.verify === false || o.__verifyInternal === true) return null;
    const source = typeof o.source === 'string' ? o.source.trim() : '';
    if (_skipped(source)) return null;
    const sourceTable = (flags && typeof flags.sourceTable === 'boolean') ? flags.sourceTable : SOURCE_TABLE_ENABLED;
    const tagged = o.verify !== undefined && o.verify !== null;
    const t = normalizeVerifyOpts(tagged ? o.verify : null, source, { sourceTable });
    if (!t) return null;
    const hasSourceKind = sourceTable && Object.prototype.hasOwnProperty.call(SOURCE_KINDS, source);
    const taggedKind = typeof o.verify === 'string' || !!(o.verify && typeof o.verify === 'object' && typeof o.verify.kind === 'string');
    const hasKind = hasSourceKind || (tagged && taggedKind);
    if (!hasKind && t.kind === 'generic') {
      // untagged: implicit only in 'everything'
      return mode === 'everything' ? t : null;
    }
    if (mode === 'important' && !t.important) return null;
    return t;
  } catch (_) { return null; }
}

// ── critique prompt and verdict ──────────────────────────────────────────────
function _cutMiddle(s, max) {
  if (s.length <= max) return { text: s, cut: false };
  const head = Math.floor(max * 0.4);
  const tail = max - head - 40;
  return { text: s.slice(0, head) + '\n[...original prompt truncated...]\n' + s.slice(s.length - tail), cut: true };
}

function buildCritiquePrompt(o) {
  const x = o || {};
  const draft = String(x.draft == null ? '' : x.draft);
  const room = Math.max(2000, MAX_CRITIQUE_CHARS - draft.length - 4000);
  const orig = _cutMiddle(String(x.originalPrompt == null ? '' : x.originalPrompt), room);
  const lines = [
    CRITIQUE_MARKER,
    'You are the independent checker for an answer written by another assistant. Reply with TEXT ONLY. Do not send anything, do not take any action, do not call any tool.',
    'Check the ANSWER against the ORIGINAL REQUEST (which includes all the evidence). Checklist:',
    '1. Every claim is supported by the evidence in the request. Remove or fix anything unsupported.',
    '2. Numbers, dates, dollar amounts and unit IDs match the evidence. Do not add any that are not in the evidence.',
    '3. Every rule and instruction in the request is followed.',
    '4. The output format is preserved EXACTLY (' + (x.format === 'json' ? 'valid JSON with the same keys and value types' : 'plain text in the same style') + ').',
    '5. Nothing is invented. Do not add URLs, RO numbers, part numbers or dates that are not in the evidence.',
  ];
  if (x.carrier) lines.push('6. This text goes to a carrier: it must contain no personal names and no dollar amounts. Keep vendor, company, location, case numbers, parts and dates.');
  if (x.outbound) lines.push('This text is sent to other people. Be strict.');
  if (Array.isArray(x.hits) && x.hits.length) {
    lines.push('A code check found these problems that MUST be fixed: ' + x.hits.slice(0, 10).map((h) => h.check + ' "' + clip(h.value, 60) + '"').join('; ') + '.');
  }
  if (x.evidenceTruncated || orig.cut) lines.push('Note: the original request was shortened for length.');
  lines.push(
    'Respond in exactly this form:',
    'VERDICT: OK | CORRECTED | UNCERTAIN',
    'ISSUES:',
    '- one short line per problem (omit when OK)',
    'CORRECTED ANSWER:',
    '(only when CORRECTED: the full corrected answer in the exact original format, nothing else)',
    '',
    '===== ORIGINAL REQUEST =====',
    orig.text,
    '===== ANSWER TO CHECK =====',
    draft,
    '===== END =====',
  );
  return lines.join('\n');
}

function parseVerdict(text, o) {
  const none = { verdict: 'uncertain', corrected: null, issues: ['unparseable'] };
  try {
    if (typeof text !== 'string' || !text.trim()) return none;
    const format = o && o.format;
    // JSON form {"verdict":..., "corrected":..., "issues":[...]}
    const j = _parseJson(text);
    if (j.ok && j.value && typeof j.value === 'object' && typeof j.value.verdict === 'string') {
      const v = j.value.verdict.trim().toLowerCase();
      if (v === 'ok' || v === 'corrected' || v === 'uncertain') {
        const issues = Array.isArray(j.value.issues) ? j.value.issues.map((i) => clip(String(i), 120)).slice(0, 5) : [];
        let corrected = j.value.corrected;
        if (corrected && typeof corrected === 'object') corrected = JSON.stringify(corrected);
        corrected = typeof corrected === 'string' && corrected.trim() ? corrected.trim() : null;
        if (v === 'corrected' && !corrected) return { verdict: 'uncertain', corrected: null, issues: issues.concat(['corrected-empty']).slice(0, 5) };
        return { verdict: v, corrected: v === 'corrected' ? corrected : null, issues };
      }
    }
    const m = text.match(/^[ \t>*#`-]*VERDICT[ \t]*[:=][ \t*]*(OK|CORRECTED|UNCERTAIN)\b/im);
    if (!m) return none;
    const verdict = m[1].toLowerCase();
    const after = text.slice(m.index + m[0].length);
    const split = after.search(/^[ \t>*#]*CORRECTED ANSWER[ \t*]*:?/im);
    const issuesPart = split >= 0 ? after.slice(0, split) : after;
    const issues = [];
    const im = issuesPart.match(/ISSUES[ \t*]*:?([\s\S]*)$/i);
    const src = im ? im[1] : issuesPart;
    for (const ln of src.split(/\r?\n/)) {
      const t = ln.replace(/^[ \t]*[-*\d.)]+[ \t]*/, '').trim();
      if (t && !/^\(.*\)$/.test(t)) issues.push(clip(t, 120));
      if (issues.length >= 5) break;
    }
    if (verdict !== 'corrected') return { verdict, corrected: null, issues };
    let body = '';
    if (split >= 0) body = after.slice(split).replace(/^[ \t>*#]*CORRECTED ANSWER[ \t*]*:?[ \t]*\r?\n?/i, '');
    body = body.trim();
    if (format !== 'json') {
      const f = _stripFence(body);
      if (f.fenced) body = f.body;
    }
    if (!body) return { verdict: 'uncertain', corrected: null, issues: issues.concat(['corrected-empty']).slice(0, 5) };
    return { verdict, corrected: body, issues };
  } catch (_) { return none; }
}

// ── deterministic checks ─────────────────────────────────────────────────────
const UNIT_MARKER_RE = /\b(?:unit|eq|equipment|truck|trailer|tractor)\b[ \t]*(?:#|:)?[ \t]*#?[ \t]*((?=[A-Za-z0-9-]*\d)[A-Za-z0-9][A-Za-z0-9-]{2,11})\b/gi;
const UNIT_SHAPE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{2,11}$/;
const UNIT_FIELDS = new Set(['unit', 'unitId', 'equipmentId', 'unit_id']);
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
const DAY_MS = 86400000;

function _leafStrings(value, out, keyPath, unitOut) {
  if (typeof value === 'string') { out.push(value); if (keyPath && UNIT_FIELDS.has(keyPath)) unitOut.push(value); return; }
  if (typeof value === 'number' && keyPath && UNIT_FIELDS.has(keyPath)) { unitOut.push(String(value)); return; }
  if (Array.isArray(value)) { for (const v of value) _leafStrings(v, out, keyPath, unitOut); return; }
  if (value && typeof value === 'object') { for (const k of Object.keys(value)) _leafStrings(value[k], out, k, unitOut); }
}
function _mapJsonStrings(text, fn) {
  const p = _parseJson(text);
  if (!p.ok) return null;
  let changed = false;
  const walk = (v) => {
    if (typeof v === 'string') { const r = fn(v); if (r !== v) changed = true; return r; }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') { const o = {}; for (const k of Object.keys(v)) o[k] = walk(v[k]); return o; }
    return v;
  };
  const out = walk(p.value);
  if (!changed) return text;
  return _refence(JSON.stringify(out, null, 2), text);
}

function _numsIn(text) {
  const out = [];
  const re = /\d[\d,]*(?:\.\d+)?/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const n = parseFloat(m[0].replace(/,/g, ''));
    if (Number.isFinite(n)) out.push(n);
    if (out.length >= 400) break;
  }
  return out;
}
function _amountsIn(text) {
  const out = [];
  const re = /\$\s?(\d[\d,]*(?:\.\d+)?)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const n = parseFloat(m[1].replace(/,/g, ''));
    if (Number.isFinite(n)) out.push({ raw: m[0], n });
  }
  return out;
}
function _near(a, b) { return Math.abs(a - b) < 0.005; }
function _inList(n, list) { return list.some((x) => _near(x, n)); }
function _derived(n, list) {
  const l = list.slice(0, 120);
  for (let i = 0; i < l.length; i++) {
    for (let j = i + 1; j < l.length; j++) {
      if (_near(l[i] + l[j], n) || _near(Math.abs(l[i] - l[j]), n)) return true;
    }
  }
  return false;
}
function _datesIn(text, nowMs) {
  const out = [];
  const yNow = new Date(nowMs).getFullYear();
  const push = (y, m, d, raw) => {
    if (m < 0 || m > 11 || d < 1 || d > 31) return;
    const yy = y < 100 ? 2000 + y : y;
    out.push({ raw, t: Date.UTC(yy, m, d), key: yy + '-' + m + '-' + d, md: m + '-' + d });
  };
  let m;
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  while ((m = iso.exec(text)) !== null) push(+m[1], +m[2] - 1, +m[3], m[0]);
  const us = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g;
  while ((m = us.exec(text)) !== null) push(m[3] ? +m[3] : yNow, +m[1] - 1, +m[2], m[0]);
  const md = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?[ \t]+(\d{1,2})\b(?!:)/gi;
  while ((m = md.exec(text)) !== null) push(yNow, MONTHS[m[1].toLowerCase()], +m[2], m[0]);
  const dm = /\b(\d{1,2})[ \t]+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/gi;
  while ((m = dm.exec(text)) !== null) push(yNow, MONTHS[m[2].toLowerCase()], +m[1], m[0]);
  return out;
}

function runDeterministicChecks(o) {
  const x = o || {};
  const hits = [];
  const checks = [];
  const text = typeof x.text === 'string' ? x.text : '';
  const nowMs = typeof x.now === 'number' ? x.now : Date.now();
  const evidence = String(x.prompt == null ? '' : x.prompt) + '\n' + String(x.evidence == null ? '' : x.evidence);
  const evUpper = evidence.toUpperCase();
  const leaves = [];
  const unitFields = [];
  const asJson = _parseJson(text);
  if (asJson.ok) _leafStrings(asJson.value, leaves, null, unitFields);
  const body = asJson.ok ? leaves.join('\n') : text;

  try {
    const known = x.knownUnitIds instanceof Set ? x.knownUnitIds : null;
    if (!known || known.size === 0) {
      checks.push('unit-ids:skipped');
    } else {
      const cands = new Set();
      UNIT_MARKER_RE.lastIndex = 0;
      let m;
      while ((m = UNIT_MARKER_RE.exec(body)) !== null) {
        if (UNIT_SHAPE_RE.test(m[1]) && /\d/.test(m[1])) cands.add(m[1]);
      }
      for (const u of unitFields) { if (UNIT_SHAPE_RE.test(u) && /\d/.test(u)) cands.add(u); }
      const knownUpper = new Set(Array.from(known).map((k) => String(k).toUpperCase()));
      for (const c of cands) {
        const cu = c.toUpperCase();
        if (!knownUpper.has(cu) && !evUpper.includes(cu)) hits.push({ check: 'unit-id', value: c, severity: 'hard' });
      }
    }
  } catch (_) { checks.push('unit-ids:error'); }

  try {
    const evNums = _numsIn(evidence);
    for (const a of _amountsIn(body)) {
      if (_inList(a.n, evNums)) continue;
      hits.push({ check: 'amount', value: a.raw, severity: _derived(a.n, evNums) ? 'soft' : 'hard' });
    }
    const unitNumRe = /(\d[\d,]*(?:\.\d+)?)[ \t]*(?:days?|hrs?|hours?|miles?|units?|%)/gi;
    let m;
    while ((m = unitNumRe.exec(body)) !== null) {
      const n = parseFloat(m[1].replace(/,/g, ''));
      if (Number.isFinite(n) && !_inList(n, evNums)) hits.push({ check: 'number', value: m[0], severity: 'soft' });
    }
  } catch (_) { checks.push('amounts:error'); }

  try {
    const evDates = _datesIn(evidence, nowMs);
    const evKeys = new Set(evDates.map((d) => d.key));
    const evMd = new Set(evDates.map((d) => d.md));
    const today = new Date(nowMs);
    const todayT = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
    for (const d of _datesIn(body, nowMs)) {
      if (d.t === todayT || evKeys.has(d.key) || evMd.has(d.md)) continue;
      const within = Math.abs(d.t - todayT) <= 60 * DAY_MS;
      hits.push({ check: 'date', value: d.raw, severity: within ? 'soft' : 'hard' });
    }
  } catch (_) { checks.push('dates:error'); }

  // Redaction runs AFTER the checks so the checks see the unredacted answer.
  let outText = text;
  let redacted = false;
  let redactFailed = false;
  if (x.carrier) {
    const r = redactOutput(text, x.redact);
    outText = r.text; redacted = r.redacted; redactFailed = r.failed;
    if (redacted) checks.push('redact');
    if (redactFailed) checks.push('redact:error');
  }
  return { hits, checks, text: outText, redacted, redactFailed };
}

// Output-only carrier redaction (JSON: each string leaf). Never touches stored evidence.
function redactOutput(text, redact) {
  const red = typeof redact === 'function' ? redact : redactForSharing;
  const s = typeof text === 'string' ? text : '';
  try {
    const isJson = _parseJson(s).ok;
    const mapped = isJson ? _mapJsonStrings(s, (v) => String(red(v))) : String(red(s));
    if (mapped != null && mapped !== s) return { text: mapped, redacted: true, failed: false };
    return { text: s, redacted: false, failed: false };
  } catch (_) { return { text: s, redacted: false, failed: true }; }
}

// ── pass decisions ───────────────────────────────────────────────────────────
function decideNextPass(o) {
  const x = o || {};
  const pass = x.pass | 0;
  const hard = x.hardHits | 0;
  if (x.verdict === 'ok' && hard === 0) {
    if (pass === 1 && x.outbound) return { next: true, why: 'outbound' };
    return { next: false, why: 'ok' };
  }
  if (pass >= 1 + MAX_EXTRA_PASSES) return { next: false, why: 'cap' };
  if (hard > 0) return { next: true, why: 'hard-hit' };
  if (x.verdict === 'corrected') return { next: true, why: 'corrected' };
  return { next: true, why: 'uncertain' };
}

function finalizeOutcome(o) {
  const x = o || {};
  const policy = x.policy === 'closed' ? 'closed' : (x.policy === 'user' ? 'user' : 'open');
  const failReason = x.reason && x.reason !== 'ok';
  const resolved = !failReason && x.lastVerdict === 'ok' && !(x.hardHits > 0) && (x.passes | 0) > 0;
  if (resolved) {
    return x.everCorrected
      ? { verdict: 'corrected', badge: 'corrected', hold: false, reason: 'ok', useLastText: true }
      : { verdict: 'ok', badge: 'checked', hold: false, reason: 'ok', useLastText: true };
  }
  let reason = x.reason && x.reason !== 'ok' ? x.reason : ((x.hardHits > 0) ? 'hard-hit' : 'cap');
  if (reason === 'ok') reason = 'cap';
  return { verdict: 'uncertain', badge: 'unverified', hold: policy === 'closed', reason, useLastText: x.lastTextValid !== false };
}

function closedCallerTimer(relay, baseMs, source) {
  try {
    if (relay && typeof relay.verifyMode === 'function' && relay.verifyMode() !== 'off' &&
        typeof relay.quickWinnable === 'function' && relay.quickWinnable({ source })) {
      const timeoutMs = baseMs + OUTBOUND_VERIFY_EXTRA_MS;
      return { timeoutMs, budgetMs: timeoutMs - BUDGET_MARGIN_MS, verified: true };
    }
  } catch (_) { /* fall through */ }
  return { timeoutMs: baseMs, budgetMs: null, verified: false };
}

// PM alert: one handler makes two sequential AI calls (thread reply, then carrier fan-out) under a 90 s poll deadline.
// They share ONE verify budget (HANDLER_VERIFY_BUDGET_MS). Each call is a single attempt with timer = min(capMs, what is
// left) and budgetMs = timer - 2 s, but only when at least 40 s are left; below that the call is not verified (explicit
// verify:false, today's 30 s timer and 2 attempts). With verify off nothing changes (explicitOff stays false).
const PM_MIN_VERIFY_MS = 40000;
function pmAlertPlan(relay, source, elapsedMs, capMs) {
  const plain = { verified: false, timeoutMs: 30000, budgetMs: null, attempts: 2, explicitOff: false };
  try {
    if (!relay || typeof relay.verifyMode !== 'function' || relay.verifyMode() === 'off') return plain;
    const remaining = HANDLER_VERIFY_BUDGET_MS - Math.max(0, elapsedMs | 0);
    const t = Math.min(typeof capMs === 'number' && capMs > 0 ? capMs : remaining, remaining);
    if (t >= PM_MIN_VERIFY_MS && typeof relay.quickWinnable === 'function' && relay.quickWinnable({ source })) {
      return { verified: true, timeoutMs: t, budgetMs: t - BUDGET_MARGIN_MS, attempts: 1, explicitOff: false };
    }
    return { verified: false, timeoutMs: 30000, budgetMs: null, attempts: 2, explicitOff: true };
  } catch (_) { return plain; }
}
// ── orchestrator ─────────────────────────────────────────────────────────────
function _policyOf(target) { return target.failClosed ? 'closed' : (target.outbound ? 'user' : 'open'); }
function _prioRank(p) { return p === 'critical' ? 3 : p === 'high' ? 2 : p === 'low' ? 0 : 1; }

function createVerifier(deps) {
  const d = deps || {};
  const log = d.logger || logger;
  const now = typeof d.now === 'function' ? d.now : Date.now;
  const setT = d.setTimeout || setTimeout;
  const clearT = d.clearTimeout || clearTimeout;
  const newId = typeof d.newId === 'function' ? d.newId : (() => { let n = 0; return () => 'v' + now().toString(36) + (++n).toString(36); })();
  const KEY = 'aiVerifyLog';

  let state = null; // { version, counter, entries }
  let flushTimer = null;
  let lastStoreWarn = 0;
  let running = 0;
  let seq = 0;
  const waiting = new Map(); // source -> [{ resolve, prio, seq, timer }]

  function _warnStore(e) {
    const t = now();
    if (t - lastStoreWarn > 60000) { lastStoreWarn = t; try { log.warn('[ai-verify] log store failed: ' + ((e && e.message) || 'error')); } catch (_) { /* ignore */ } }
  }
  function _load() {
    if (state) return state;
    let s = null;
    try { s = d.store && typeof d.store.load === 'function' ? d.store.load(KEY, null) : null; } catch (e) { _warnStore(e); }
    state = {
      version: 1,
      counter: (s && s.counter && typeof s.counter === 'object') ? s.counter : { day: '', checked: 0, corrected: 0, unverified: 0 },
      entries: (s && Array.isArray(s.entries)) ? s.entries.slice(-LOG_CAP) : [],
    };
    return state;
  }
  function flush() {
    if (flushTimer) { try { clearT(flushTimer); } catch (_) { /* ignore */ } flushTimer = null; }
    if (!state || !d.store || typeof d.store.save !== 'function') return;
    try { d.store.save(KEY, state); } catch (e) { _warnStore(e); }
  }
  function _scheduleFlush() {
    if (flushTimer) return;
    try {
      flushTimer = setT(() => { flushTimer = null; flush(); }, 2000);
      if (flushTimer && typeof flushTimer.unref === 'function') flushTimer.unref();
    } catch (_) { flushTimer = null; }
  }

  function readLog(q) {
    const s = _load();
    const f = q || {};
    let list = s.entries.slice();
    if (f.ref) list = list.filter((e) => e.ref === f.ref);
    if (f.source) list = list.filter((e) => e.source === f.source);
    if (f.kind) list = list.filter((e) => e.kind === f.kind);
    if (typeof f.sinceMs === 'number') list = list.filter((e) => e.at >= f.sinceMs);
    const limit = Math.min(100, Math.max(1, f.limit | 0 || 50));
    const entries = list.reverse().slice(0, limit);
    const c = s.counter && s.counter.day === _dayKey(now()) ? s.counter : { checked: 0, corrected: 0, unverified: 0 };
    return {
      entries,
      counts: { today: { checked: c.checked | 0, corrected: c.corrected | 0, unverified: c.unverified | 0 }, total: s.entries.length },
      total: s.entries.length,
    };
  }

  function _record(target, parent, meta, before, after) {
    const s = _load();
    const entry = {
      id: meta.id, at: now(), source: parent.source || 'unknown', kind: target.kind, ref: target.ref || undefined,
      via: parent.via || null, verdict: meta.verdict, badge: meta.badge, passes: meta.passes, ms: meta.ms, hold: meta.hold,
      reason: meta.reason, outbound: target.outbound, issues: meta.issues, checks: meta.checks,
    };
    if (meta.verdict !== 'ok') { entry.before = scrub(before); entry.after = scrub(after); }
    s.entries = pushEntry(s.entries, entry, LOG_CAP);
    s.counter = bumpCounter(s.counter, meta.badge, now());
    _scheduleFlush();
    const line = [meta.id, entry.source, target.kind, entry.via, meta.verdict, meta.badge, 'p=' + meta.passes, meta.ms + 'ms', 'hold=' + meta.hold,
      'reason=' + meta.reason, 'issues=' + JSON.stringify(meta.issues.slice(0, 3).map((i) => clip(i, 80))), 'checks=' + meta.checks.join(',')].join(' ');
    try { (meta.hold || meta.reason === 'error' || meta.reason === 'timeout' ? log.warn : log.info).call(log, line); } catch (_) { /* ignore */ }
    return entry;
  }

  // ── backpressure ──
  function _bypass(parent) {
    const p = parent.priority;
    if (p === 'high' || p === 'critical') return true;
    return USER_FACING_SOURCES.includes(parent.source) && p !== 'low';
  }
  function _release() {
    running = Math.max(0, running - 1);
    let best = null;
    let bestSrc = null;
    for (const [src, q] of waiting) {
      for (const w of q) {
        if (!best || w.prio > best.prio || (w.prio === best.prio && w.seq < best.seq)) { best = w; bestSrc = src; }
      }
    }
    if (best) {
      const q = waiting.get(bestSrc);
      q.splice(q.indexOf(best), 1);
      if (!q.length) waiting.delete(bestSrc);
      if (best.timer) { try { clearT(best.timer); } catch (_) { /* ignore */ } }
      running++;
      best.resolve('go');
    }
  }
  function _acquire(parent, remainingMs) {
    if (_bypass(parent)) return Promise.resolve('bypass');
    if (running < MAX_RUNNING) { running++; return Promise.resolve('go'); }
    return new Promise((resolve) => {
      const src = parent.source || 'unknown';
      const q = waiting.get(src) || [];
      const w = { resolve, prio: _prioRank(parent.priority), seq: ++seq, timer: null };
      q.push(w);
      waiting.set(src, q);
      while (q.length > QUEUE_CAP_PER_SOURCE) { const old = q.shift(); if (old.timer) { try { clearT(old.timer); } catch (_) { /* ignore */ } } old.resolve('skipped-backpressure'); }
      const ms = remainingMs - MIN_REMAINING_MS;
      if (ms > 0) {
        try {
          w.timer = setT(() => {
            const qq = waiting.get(src);
            const i = qq ? qq.indexOf(w) : -1;
            if (i >= 0) { qq.splice(i, 1); if (!qq.length) waiting.delete(src); resolve('skipped-budget'); }
          }, ms);
          if (w.timer && typeof w.timer.unref === 'function') w.timer.unref();
        } catch (_) { /* ignore */ }
      }
    });
  }

  function _knownIds() { try { return typeof d.knownUnitIds === 'function' ? d.knownUnitIds() : null; } catch (_) { return null; } }

  async function _critique(prompt, parent, pass, ctl) {
    const isolated = parent.isolated === true;
    const laneOut = {};
    const opts = {
      signal: ctl.signal, requestId: String(parent.requestId || 'rv') + '-v' + pass, source: parent.source,
      isolated, verify: false, __verifyInternal: true, __laneOut: laneOut,
    };
    if (parent.priority) opts.priority = parent.priority;
    if (isolated) { if (parent.preferQuick) opts.preferQuick = true; opts.__quickOnly = true; } else { opts.preferQuick = true; }
    const winnable = (() => { try { return typeof d.quickWinnable === 'function' ? d.quickWinnable(opts) === true : false; } catch (_) { return false; } })();
    if (!winnable) return { lane: 'none' };
    const text = await d.ask(prompt, opts);
    return { lane: laneOut.via || null, text };
  }

  async function run(input) {
    const { prompt, draft, target, parent: p0 } = input || {};
    const parent = p0 || {};
    const t0 = typeof parent.t0 === 'number' ? parent.t0 : now();
    const id = newId();
    const policy = _policyOf(target);
    const budgetTotal = (typeof parent.timeoutMs === 'number' && parent.timeoutMs > 0) ? parent.timeoutMs : TOTAL_BUDGET_MS;
    const remaining = () => budgetTotal - (now() - t0);
    const checks = [];
    let issues = [];
    let passes = 0;
    let text = draft;
    let lastValid = true;
    let everCorrected = false;
    let lastVerdict = null;
    let reason = null;
    let hardHits = 0;
    let acquired = null;

    const format = detectFormat(draft);
    const validator = resolveValidator(target, draft);
    const evidenceFull = target.evidence || '';

    const finish = () => {
      const fin = finalizeOutcome({ passes, lastVerdict, everCorrected, hardHits, policy, reason, lastTextValid: lastValid });
      let outText = text;
      let hold = fin.hold;
      let verdict = fin.verdict;
      let badge = fin.badge;
      let finReason = fin.reason;
      if (target.carrier) {
        const r = redactOutput(outText, d.redact);
        if (r.failed) {
          // Carrier text is never returned as "checked" when redaction failed.
          checks.push('redact:error');
          verdict = 'uncertain'; badge = 'unverified'; hold = policy === 'closed'; finReason = 'error';
          outText = draft;
        } else { outText = r.text; if (r.redacted && !checks.includes('redact')) checks.push('redact'); }
      }
      if (passes === 0 && String(finReason).startsWith('skipped')) verdict = 'skipped';
      const meta = {
        v: 1, id, kind: target.kind, verdict, badge, passes, ms: Math.max(0, now() - t0), hold, reason: finReason,
        issues: issues.slice(0, 5).map((i) => clip(i, 120)), checks: checks.slice(0, 12),
      };
      try { _record(target, parent, meta, draft, outText); } catch (e) { _warnStore(e); }
      return { text: outText, meta };
    };

    try {
      if (target.skipReason) { reason = target.skipReason; return finish(); }
      if (typeof target.skipIf === 'function') {
        let skip = false;
        try { skip = target.skipIf(draft) === true; } catch (_) { skip = true; }
        if (skip) return { text: draft, meta: null };
      }
      if (String(draft).length > MAX_CRITIQUE_CHARS) { reason = 'skipped-too-long'; return finish(); }

      const acq = await _acquire(parent, remaining());
      if (acq === 'skipped-backpressure' || acq === 'skipped-budget') { reason = acq; return finish(); }
      acquired = acq === 'go';

      let det = runDeterministicChecks({ text, prompt, evidence: evidenceFull, carrier: false, knownUnitIds: _knownIds(), now: now() });
      for (const c of det.checks) if (!checks.includes(c)) checks.push(c);
      let hits = det.hits;
      hardHits = hits.filter((h) => h.severity === 'hard').length;
      if (hits.length) checks.push('hits:' + hits.map((h) => h.check + (h.severity === 'hard' ? '!' : '')).join(','));
      let pass = 0;
      let lastAcceptedText = draft;
      for (;;) {
        pass++;
        if (remaining() < MIN_REMAINING_MS) { reason = 'skipped-budget'; break; }
        const critPrompt = buildCritiquePrompt({
          originalPrompt: prompt, draft: text, kind: target.kind, format, outbound: target.outbound, carrier: target.carrier,
          hits: hits.filter((h) => h.severity === 'hard'), pass,
        });
        if (String(prompt).length + String(text).length > MAX_CRITIQUE_CHARS && !checks.includes('critique-truncated')) checks.push('critique-truncated');
        const ctl = typeof AbortController === 'function' ? new AbortController() : { signal: undefined, abort() {} };
        let onParentAbort = null;
        if (parent.signal && typeof parent.signal.addEventListener === 'function') {
          if (parent.signal.aborted) { reason = 'aborted'; break; }
          onParentAbort = () => ctl.abort();
          parent.signal.addEventListener('abort', onParentAbort, { once: true });
        }
        let timer = null;
        let resp;
        passes++;
        try {
          const passMs = Math.min(PASS_TIMEOUT_MS, remaining());
          const timeoutP = new Promise((_, rej) => {
            timer = setT(() => { try { ctl.abort(); } catch (_) { /* ignore */ } rej(Object.assign(new Error('verify pass timeout'), { code: 'VERIFY_TIMEOUT' })); }, passMs);
          });
          const abortP = new Promise((_, rej) => {
            if (ctl.signal && typeof ctl.signal.addEventListener === 'function') {
              ctl.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
            }
          });
          const callP = _critique(critPrompt, parent, pass, ctl);
          callP.catch(() => {});
          abortP.catch(() => {});
          timeoutP.catch(() => {});
          resp = await Promise.race([callP, timeoutP, abortP]);
        } catch (e) {
          lastVerdict = 'uncertain';
          if (e && e.code === 'VERIFY_TIMEOUT') reason = 'timeout';
          else if (parent.signal && parent.signal.aborted) reason = 'aborted';
          else reason = 'error';
          if (reason === 'error') issues.push('critique-error:' + clip((e && e.code) || 'error', 40));
          break;
        } finally {
          if (timer) { try { clearT(timer); } catch (_) { /* ignore */ } }
          if (onParentAbort) { try { parent.signal.removeEventListener('abort', onParentAbort); } catch (_) { /* ignore */ } }
        }
        // Lane gate: only Quick may answer a critique; anything else is discarded unread.
        const lane = resp && resp.lane;
        const laneOk = parent.isolated === true ? lane === 'quick/isolated' : (lane === 'quick' || lane === 'quick/isolated');
        if (!laneOk) {
          if (lane === 'none') passes--;
          lastVerdict = 'uncertain';
          reason = 'critique-lane';
          checks.push('critique-via:' + (lane || 'unknown'));
          break;
        }
        const v = parseVerdict(resp.text, { format });
        for (const i of v.issues) if (issues.length < 5 && !issues.includes(i)) issues.push(i);
        let verdict = v.verdict;
        let changed = false;
        if (verdict === 'corrected') {
          const r = validator(v.corrected);
          if (!r.ok) {
            lastVerdict = 'uncertain';
            reason = 'format-fail';
            checks.push('format-fail');
            break;
          }
          if (r.text === text) { verdict = 'ok'; } else {
            lastAcceptedText = text;
            text = r.text;
            changed = true;
            everCorrected = true;
            det = runDeterministicChecks({ text, prompt, evidence: evidenceFull, carrier: false, knownUnitIds: _knownIds(), now: now() });
            hits = det.hits;
            hardHits = hits.filter((h) => h.severity === 'hard').length;
            lastValid = hardHits === 0;
          }
        }
        if (verdict === 'ok' && hardHits > 0) checks.push('hard-hit');
        lastVerdict = hardHits > 0 && verdict === 'ok' ? 'uncertain' : verdict;
        const nx = decideNextPass({ pass, verdict: lastVerdict, changed, outbound: target.outbound, hardHits });
        if (!nx.next) { reason = nx.why === 'cap' ? 'cap' : 'ok'; break; }
      }
      // A corrected candidate that failed the deterministic checks is not returned: keep the last accepted text.
      if (!lastValid) { text = lastAcceptedText; lastValid = true; }
      if (reason === 'cap' && hardHits > 0) reason = 'hard-hit';
      return finish();
    } catch (e) {
      if (!reason) reason = 'error';
      issues.push('internal:' + clip((e && e.message) || 'error', 60));
      return finish();
    } finally {
      if (acquired === true) _release();
    }
  }

  function stats() {
    const w = {};
    for (const [k, q] of waiting) w[k] = q.length;
    return { running, waiting: w, entries: state ? state.entries.length : 0 };
  }

  return { run, readLog, flush, stats };
}

module.exports = {
  VERIFY_MODES, CRITIQUE_MARKER, MAX_EXTRA_PASSES, PASS_TIMEOUT_MS, MIN_REMAINING_MS, TOTAL_BUDGET_MS, LOG_CAP, TEXT_CAP,
  MAX_CRITIQUE_CHARS, QUEUE_CAP_PER_SOURCE, MAX_RUNNING, VERIFY_EXTRA_MS, OUTBOUND_VERIFY_EXTRA_MS, HANDLER_VERIFY_BUDGET_MS,
  BUDGET_MARGIN_MS, SOURCE_TABLE_ENABLED, USER_FACING_SOURCES, RENDERER_VERIFY_KINDS,
  KINDS, SOURCE_KINDS, SKIP_SOURCES, SKIP_SOURCE_PREFIXES,
  verifyOptsFor, rendererVerifyKind, closedCallerTimer, pmAlertPlan, PM_MIN_VERIFY_MS, holdFromReason,
  normalizeVerifyOpts, detectFormat, resolveValidator, editableKeysValidator, jsonShapeValidator, textShapeValidator,
  plannerTurnSkip, resolveVerifyTarget, buildCritiquePrompt, parseVerdict, runDeterministicChecks,
  decideNextPass, finalizeOutcome, scrub, clip, pushEntry, bumpCounter, createVerifier,
};
