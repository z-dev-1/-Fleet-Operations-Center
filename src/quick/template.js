'use strict';
/**
 * quick/template.js — the Amazon Quick message template (design 2.9).
 *
 * makeTemplateLib() is fully self-contained (it references nothing outside its
 * own body) so its source can be inlined into the Quick page via toString().
 * The page uses presanitize() (Connect seed capture) and buildUserMessage()
 * (every outgoing ask). Main shares the same constants through the module
 * exports, so the page-side and main-side key rules cannot drift.
 *
 * sanitizeTemplate / validateStoredTemplate / safeKeyNames run in main only.
 * None of them ever puts a template value into an error message or rule.
 */

function makeTemplateLib() {
  const TOGGLE_KEYS = {
    privateMode: ['private_mode', 'privateMode', 'enable_private_mode'],
    webSearch: ['web_search', 'webSearch', 'enable_web_search', 'show_web_search'],
    actions: ['enable_actions', 'actions_enabled', 'allow_actions'],
    agentId: ['agent_id', 'agentId', 'fixed_agent_id'],
  };
  const PER_MESSAGE_KEYS = ['text', 'traceId', 'trace_id', 'message_id', 'messageId', 'had_physical_input'];
  const SECRET_KEY_RE = /token|auth|cookie|csrf|signature|secret|password|mbtc|credential|session_?key/i;
  const MAX_DEPTH = 4;

  function isPlain(v) {
    return !!v && typeof v === 'object' && Object.prototype.toString.call(v) === '[object Object]';
  }

  // depth = nesting level of v (top-level payload values are depth 1).
  function copyValue(v, depth, wsid) {
    if (v === null) return { keep: true, value: null };
    const t = typeof v;
    if (t === 'string') return { keep: true, value: (wsid && v === wsid) ? '' : v };
    if (t === 'number') return Number.isFinite(v) ? { keep: true, value: v } : { keep: false };
    if (t === 'boolean') return { keep: true, value: v };
    if (t !== 'object') return { keep: false };
    if (depth >= MAX_DEPTH) return { keep: false };
    if (Array.isArray(v)) {
      const out = [];
      for (let i = 0; i < v.length; i++) {
        const r = copyValue(v[i], depth + 1, wsid);
        if (r.keep) out.push(r.value);
      }
      return { keep: true, value: out };
    }
    if (!isPlain(v)) return { keep: false };
    return { keep: true, value: copyObject(v, depth + 1, wsid, false) };
  }

  function copyObject(obj, depth, wsid, top) {
    const out = {};
    for (const k of Object.keys(obj)) {
      if (top && PER_MESSAGE_KEYS.indexOf(k) !== -1) continue;
      if (SECRET_KEY_RE.test(k)) continue;
      const r = copyValue(obj[k], depth, wsid);
      if (r.keep) out[k] = r.value;
    }
    return out;
  }

  /**
   * Page side (seed bridge captured()): returns {payload, sessionKeys}.
   * Per-message keys are dropped at the top level, secret-named keys at any
   * depth, and every string equal to wsid becomes ''. Never mutates raw.
   */
  function presanitize(raw, wsid) {
    if (!isPlain(raw)) return { payload: {}, sessionKeys: [] };
    const w = (typeof wsid === 'string' && wsid) ? wsid : '';
    const sessionKeys = [];
    if (w) {
      for (const k of Object.keys(raw)) {
        if (sessionKeys.length >= 10) break;
        if (raw[k] === w) sessionKeys.push(k);
      }
    }
    // Top-level values are depth 1, so values nested deeper than 4 are dropped.
    return { payload: copyObject(raw, 1, w, true), sessionKeys };
  }

  /** Builds the outgoing user_message payload. Never mutates tpl. */
  function buildUserMessage(tpl, opts) {
    const o = opts || {};
    const p = Object.assign({}, tpl && tpl.payload);
    const threadKey = tpl && tpl.threadKey;
    if (threadKey) {
      if (tpl.threadMode === 'fresh') p[threadKey] = o.threadId;
      else if (tpl.threadMode === 'omit') delete p[threadKey];
      // 'template' keeps the captured value.
    }
    if (tpl && Array.isArray(tpl.sessionKeys) && typeof o.wsid === 'string' && o.wsid) {
      for (const name of tpl.sessionKeys) p[name] = o.wsid;
    }
    const tg = (tpl && isPlain(tpl.toggles)) ? tpl.toggles : {};
    if (tg.privateMode) p[tg.privateMode] = o.privateMode === true;
    if (tg.webSearch) p[tg.webSearch] = false;
    if (tg.actions) p[tg.actions] = false;
    if (tg.agentId && typeof o.agentId === 'string' && o.agentId) p[tg.agentId] = o.agentId;
    p.text = o.text;
    p.traceId = o.traceId;
    p.message_id = o.message_id;
    p.had_physical_input = false;
    return p;
  }

  return { TOGGLE_KEYS, PER_MESSAGE_KEYS, SECRET_KEY_RE, presanitize, buildUserMessage };
}

// ── main-only helpers ─────────────────────────────────────────────────────

const _lib = makeTemplateLib();
const SAFE_NAME_RE = /^[A-Za-z0-9_]{1,40}$/;
const MAX_TOP_KEYS = 50;
const MAX_BYTES = 16 * 1024;
const MAX_STRING = 2000;
const MAX_DEPTH = 4;
const MAX_SESSION_KEYS = 10;
const STORED_KEYS = ['v', 'capturedAt', 'threadKey', 'threadMode', 'probedWith', 'sessionKeys', 'toggles', 'keys', 'payload', 'demux'];

function _isPlain(v) {
  return !!v && typeof v === 'object' && Object.prototype.toString.call(v) === '[object Object]';
}

function _invalid() {
  const e = new Error('QUICK_TEMPLATE_INVALID');
  e.code = 'QUICK_TEMPLATE_INVALID';
  return e;
}

function _clean(v, depth) {
  if (v === null) return { keep: true, value: null };
  const t = typeof v;
  if (t === 'string') return v.length <= MAX_STRING ? { keep: true, value: v } : { keep: false };
  if (t === 'number') return Number.isFinite(v) ? { keep: true, value: v } : { keep: false };
  if (t === 'boolean') return { keep: true, value: v };
  if (t !== 'object' || depth >= MAX_DEPTH) return { keep: false };
  if (Array.isArray(v)) {
    const out = [];
    for (const x of v) { const r = _clean(x, depth + 1); if (r.keep) out.push(r.value); }
    return { keep: true, value: out };
  }
  if (!_isPlain(v)) return { keep: false };
  return { keep: true, value: _cleanObject(v, depth + 1, false) };
}

function _cleanObject(obj, depth, top) {
  const out = {};
  for (const k of Object.keys(obj)) {
    if (top && _lib.PER_MESSAGE_KEYS.includes(k)) continue;
    if (_lib.SECRET_KEY_RE.test(k)) continue;
    const r = _clean(obj[k], depth);
    if (r.keep) out[k] = r.value;
  }
  return out;
}

/** Top-level key names matching /^[A-Za-z0-9_]{1,40}$/, capped at 50. Never values. */
function safeKeyNames(obj) {
  if (!_isPlain(obj)) return [];
  return Object.keys(obj).filter((k) => SAFE_NAME_RE.test(k)).slice(0, MAX_TOP_KEYS);
}

function _detectToggles(payload) {
  const toggles = {};
  for (const group of Object.keys(_lib.TOGGLE_KEYS)) {
    const name = _lib.TOGGLE_KEYS[group].find((n) => Object.prototype.hasOwnProperty.call(payload, n));
    toggles[group] = name || null;
  }
  return toggles;
}

/**
 * Main-side sanitizer for a captured user_message payload (second check after
 * the page's presanitize). Throws an Error with code QUICK_TEMPLATE_INVALID.
 */
function sanitizeTemplate(raw, ctx) {
  if (!_isPlain(raw)) throw _invalid();
  if (Object.keys(raw).length > MAX_TOP_KEYS) throw _invalid();
  let json;
  try { json = JSON.stringify(raw); } catch { throw _invalid(); }
  if (typeof json !== 'string' || Buffer.byteLength(json, 'utf8') > MAX_BYTES) throw _invalid();

  const payload = _cleanObject(raw, 1, true);
  if (Object.keys(payload).length === 0) throw _invalid();

  const has = (k) => Object.prototype.hasOwnProperty.call(payload, k);
  const threadKey = ['thread_id', 'threadId'].find(has) || null;
  const capturedThread = threadKey ? payload[threadKey] : null;
  const toggles = _detectToggles(payload);
  const toggleNames = Object.values(toggles).filter(Boolean);

  const input = ctx && Array.isArray(ctx.sessionKeys) ? ctx.sessionKeys : [];
  const sessionKeys = [];
  for (const name of input) {
    if (sessionKeys.length >= MAX_SESSION_KEYS) break;
    if (typeof name !== 'string' || !SAFE_NAME_RE.test(name) || !has(name)) continue;
    if (name === threadKey || toggleNames.includes(name) || sessionKeys.includes(name)) continue;
    sessionKeys.push(name);
  }
  for (const name of sessionKeys) payload[name] = '';

  return {
    v: 1,
    capturedAt: new Date().toISOString(),
    threadKey,
    threadMode: null,
    probedWith: null,
    capturedThread,
    sessionKeys,
    toggles,
    keys: safeKeyNames(payload),
    payload,
  };
}

function _deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!_deepEqual(a[i], b[i])) return false;
    return true;
  }
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || !_deepEqual(a[k], b[k])) return false;
  }
  return true;
}

function _validate(obj) {
  if (!_isPlain(obj)) return 'not_object';
  for (const k of Object.keys(obj)) {
    if (k === 'capturedThread') return 'captured_thread';
    if (!STORED_KEYS.includes(k)) return 'extra_key';
  }
  if ('demux' in obj && typeof obj.demux !== 'boolean') return 'demux';
  const payload = obj.payload;
  if (!_isPlain(payload)) return 'payload_type';
  const has = (k) => Object.prototype.hasOwnProperty.call(payload, k);

  if (typeof obj.capturedAt !== 'string' || obj.capturedAt.length > 40 || Number.isNaN(Date.parse(obj.capturedAt))) {
    return 'captured_at';
  }

  const tk = obj.threadKey;
  if (!(tk === null || tk === 'thread_id' || tk === 'threadId')) return 'thread_key';
  if (tk !== null && !has(tk)) return 'thread_key_missing';

  const tg = obj.toggles;
  const groups = Object.keys(_lib.TOGGLE_KEYS);
  if (!_isPlain(tg)) return 'toggles';
  const tgKeys = Object.keys(tg);
  if (tgKeys.length !== groups.length || !groups.every((g) => tgKeys.includes(g))) return 'toggles';
  for (const g of groups) {
    const name = tg[g];
    if (name === null) continue;
    if (typeof name !== 'string' || !_lib.TOGGLE_KEYS[g].includes(name)) return 'toggle_name';
    if (!has(name)) return 'toggle_missing';
  }
  const toggleNames = groups.map((g) => tg[g]).filter(Boolean);

  const sk = obj.sessionKeys;
  if (!Array.isArray(sk) || sk.length > MAX_SESSION_KEYS) return 'session_keys';
  const seen = new Set();
  for (const name of sk) {
    if (typeof name !== 'string' || !SAFE_NAME_RE.test(name) || seen.has(name)) return 'session_keys';
    seen.add(name);
    if (!has(name)) return 'session_key_missing';
    if (payload[name] !== '') return 'session_key_value';
    if (name === tk || toggleNames.includes(name)) return 'session_key_conflict';
  }

  for (const k of Object.keys(payload)) {
    if (_lib.PER_MESSAGE_KEYS.includes(k)) return 'per_message_key';
  }

  let c;
  try { c = sanitizeTemplate(payload, { sessionKeys: sk }); } catch { return 'sanitize'; }
  if (!_deepEqual(c.payload, payload)) return 'payload';
  if (!_deepEqual(c.sessionKeys, sk)) return 'session_keys_changed';
  if (c.threadKey !== tk) return 'thread_key_changed';
  if (!_deepEqual(c.toggles, tg)) return 'toggles_changed';
  if (!_deepEqual(c.keys, obj.keys)) return 'keys';
  return null;
}

/**
 * Checks a decrypted stored template. Returns {ok:true} or {ok:false, rule}.
 * Never throws and never puts a value in `rule`.
 */
function validateStoredTemplate(obj) {
  let rule;
  try { rule = _validate(obj); } catch { rule = 'exception'; }
  return rule ? { ok: false, rule } : { ok: true };
}

module.exports = { ...makeTemplateLib(), makeTemplateLib, sanitizeTemplate, validateStoredTemplate, safeKeyNames };
