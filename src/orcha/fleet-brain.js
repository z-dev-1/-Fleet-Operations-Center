'use strict';
/**
 * fleet-brain.js — Persistent Orcha Brain for Fleet Operations
 *
 * Maintains ONE long-running AI session with full fleet context.
 * All AI calls from the app route through here.
 *
 * Two modes:
 *   WS mode   — Orcha server is running at ws://localhost:4799.
 *               Uses a real server-side session with streaming.
 *   Local mode — Orcha server is absent. Simulates persistence by
 *               injecting the fleet system context + rolling conversation
 *               history into every prompt, then routing through whatever
 *               AI provider relay.js has working (Claude Code, Bedrock…).
 *               Set via setLocalAskFn() — called by relay.js at init.
 *
 * The caller (relay.js) checks getStatus().ready — true in both modes.
 */

const WebSocket = require('ws');
const fs        = require('fs');
const path      = require('path');
const crypto    = require('crypto');
const { P }     = require('../config/paths');
const store     = require('../store');
const logger    = require('../utils/logger')('fleet-brain');

// ─── CONFIG ─────────────────────────────────────────────────────────────────
// Was 10000ms — far shorter than real Orcha response latency (90-180s+).
// That mismatch meant almost every request fell through fleet-brain into
// relay.js's slower fallback cascade, AND on internal timeout the WS was
// left open with no per-request correlation, so a late text_delta /
// message_complete for the timed-out request would get silently
// misattributed to whatever request became _activeReq next (root cause
// of 'first Just Me question works, second hangs/corrupts').
// Was 200000ms; a request that never got a reply held the single queue for
// over 3 min. 90s stays well below the 240s outer safety boundary.
const TIMEOUT_MS        = 90000;
// After a caller gives up on the ACTIVE request (detach), keep the socket this
// long for a late reply; then retire the socket so the queue moves on.
const DETACH_GRACE_MS   = 15000;
const SESSION_FILE      = P.chatSessionId;
const SESSION_MAX_AGE   = 8 * 60 * 60 * 1000;
const AGENT_ID          = 'orcha_default'; // fallback default (Opus 4.6)
const RECONNECT_DELAY   = 3000;

// Resolve the Orcha agent at session-create time from orcha_config.json
// (Settings → AI → Orcha Agent). The agent determines the server-side model
// (orcha_default = Opus 4.6, others = Sonnet 4.6). Read fresh so a Settings
// change applies on the next new session; never crash on missing/bad config.
function _resolveAgentId() {
  try {
    if (fs.existsSync(P.orchaConfig)) {
      const cfg = JSON.parse(fs.readFileSync(P.orchaConfig, 'utf8'));
      if (cfg && typeof cfg.orchaAgentId === 'string' && cfg.orchaAgentId.trim()) return cfg.orchaAgentId.trim();
    }
  } catch (_) {}
  return AGENT_ID;
}
const MAX_QUEUE         = 50;
// After this many consecutive WS failures, stop trying Orcha and switch to
// local mode. A background WS-handshake probe (PROBE_BASE_MS, x PROBE_BACKOFF,
// capped at PROBE_MAX_MS) then switches back to Orcha once it answers.
const WS_GIVE_UP_AFTER  = 6;
const PROBE_BASE_MS     = 60000;
const PROBE_MAX_MS      = 120000;
const PROBE_BACKOFF     = 1.5;

// ─── RE-QUEUE ON ORCHA FAILURE ───────────────────────────────────────────────
// When the Orcha socket drops mid-request, the request is put back at the
// FRONT of the queue and resent once Orcha reconnects (fresh socket, so a
// late reply to the dead socket can never be attributed to another request).
// If Orcha isn't ready again within HANDOFF_MS, or the request has been
// re-queued MAX_REQUEUES times, or too little of its time budget is left,
// it is handed off explicitly to the local AI (Claude) — never dropped.
const MAX_REQUEUES          = 2;
const HANDOFF_MS            = 20000;
const REQUEUE_MIN_BUDGET_MS = 60000;

// ─── LOCAL AI FALLBACK ───────────────────────────────────────────────────────
// relay.js calls setLocalAskFn(fn) at startup so fleet-brain can route through
// claude-code (or Bedrock) when Orcha WS isn't available. The fn receives a
// fully-formed prompt string and returns a Promise<string>.
let _localAskFn   = null;
let _wsGaveUp     = false;        // true after WS_GIVE_UP_AFTER failures
let _localHistory = [];           // rolling conversation history
const MAX_HISTORY_TURNS  = 12;    // 6 exchanges
const MAX_HISTORY_CHARS  = 8000;  // trim oldest turns if total chars exceeds this

/**
 * Wire in the fallback AI function. Called by relay.js once _tryClaudeCode
 * is defined there, so fleet-brain doesn't need to require relay itself.
 */
function setLocalAskFn(fn) {
  _localAskFn = fn;
  logger.info('Local AI fallback registered — fleet-brain ready in local mode');
}

function _trimHistory() {
  // Keep at most MAX_HISTORY_TURNS entries
  while (_localHistory.length > MAX_HISTORY_TURNS) _localHistory.shift();
  // Keep total history under MAX_HISTORY_CHARS by dropping oldest exchanges
  while (_localHistory.length >= 2) {
    const total = _localHistory.reduce((s, m) => s + m.content.length, 0);
    if (total <= MAX_HISTORY_CHARS) break;
    _localHistory.splice(0, 2); // drop oldest user+assistant pair
  }
}

function _buildLocalPrompt(userPrompt) {
  const sys = _buildSystemContext();
  let hist = '';
  if (_localHistory.length > 0) {
    hist = '\n\n[CONVERSATION HISTORY \u2014 use for context only]\n' +
      _localHistory
        .map(m => (m.role === 'user' ? 'User: ' : 'Assistant: ') + m.content)
        .join('\n');
  }
  return sys + hist + '\n\n[CURRENT MESSAGE]\n' + userPrompt;
}

// signal / priority are forwarded to the registered local fn (relay maps them
// onto the Claude pool only when its gateway flags are on). With neither, the
// fn is called with a single argument exactly as before.
async function _localAsk(prompt, signal, priority) {
  if (!_localAskFn) throw new Error('fleet-brain: no local AI function — call setLocalAskFn() first');
  const fullPrompt = _buildLocalPrompt(prompt);
  const o = {};
  if (signal) o.signal = signal;
  if (typeof priority === 'string') o.priority = priority;
  const response   = await ((o.signal || o.priority) ? _localAskFn(fullPrompt, o) : _localAskFn(fullPrompt));
  // Accumulate history for next call
  _localHistory.push({ role: 'user',      content: prompt   });
  _localHistory.push({ role: 'assistant', content: response });
  _trimHistory();
  return response;
}

// ─── STATE ──────────────────────────────────────────────────────────────────
let _sessionId    = null;
let _sessionTs    = 0;
let _ws           = null;
let _connected    = false;
let _ready        = false;
let _queue        = [];
let _activeReq    = null;
let _requestCount = 0;
let _lastActivity = null;
let _failCount    = 0;
let _reqSeq       = 0;
let _probeTimer   = null;
let _probeDelay   = PROBE_BASE_MS;
let _probeFails   = 0;

// Seams (tests replace these; production uses the defaults).
const _defaultWsFactory = (url) => new WebSocket(url);
let _wsFactory = _defaultWsFactory;
let _probeFn   = _probeOnce;
let _ensureFn  = _ensureLocalOrcha;

// ─── FLEET SYSTEM CONTEXT ───────────────────────────────────────────────────
function _buildSystemContext() {
  let fleetSummary = '';
  // Derive fleet scope DYNAMICALLY from live data instead of hardcoding
  // "~160 CNG units at ABE40/EWR45/PHL40/AVP40". Falls back to a neutral
  // description when no data is loaded yet.
  let roleScope = '- You manage the fleet configured in this app across its current domiciles\n' +
                  '- You track repairs, generate notes, and detect issues for the current unit roster\n';
  try {
    const data = store.load('fleetData', null);
    if (data && data.rows) {
      const total   = data.rows.length;
      const unavail = data.rows.filter(r => /unavailable/i.test(r.atsState || r.lifecycleState || ''));
      const vendors = {};
      unavail.forEach(r => { const v = r.vendor || 'Unknown'; vendors[v] = (vendors[v] || 0) + 1; });
      const vendorStr = Object.entries(vendors).sort((a, b) => b[1] - a[1]).map(([v, c]) => v + '(' + c + ')').join(', ');
      const domiciles = [...new Set(data.rows.map(r => (r.domicileSite || r.site || '').trim().toUpperCase()).filter(Boolean))].sort();
      const operators = [...new Set(data.rows.map(r => (r.operator || '').trim().toUpperCase()).filter(Boolean))].sort();
      fleetSummary = '\nFLEET STATE: ' + total + ' total units | ' + unavail.length + ' unavailable | Vendors: ' + vendorStr;
      fleetSummary += '\nLast sync: ' + (data.syncedAt || 'unknown');
      roleScope =
        '- You manage ' + total + ' units across domiciles: ' + (domiciles.join(', ') || 'unknown') + '\n' +
        (operators.length ? ('- Operators (SCACs): ' + operators.join(', ') + '\n') : '') +
        '- You track repairs, generate notes, and detect issues for this live roster\n';
    }
  } catch (_) {}

  return 'You are Orcha — the AI brain powering Fleet Operations Center v3.\n' +
    'You are INTEGRATED into this fleet management app. You are not a generic assistant.\n\n' +
    'YOUR ROLE:\n' +
    roleScope +
    '- You communicate with the Fleet Asset Specialist who operates this app\n' +
    '- You proactively identify problems and suggest actions\n\n' +
    'YOUR RULES FOR WORK ORDER NOTES:\n' +
    '- Single sentence, 18-40 words preferred, 60 max\n' +
    '- Date format: MM/DD\n' +
    '- Professional fleet terminology\n' +
    '- NO personal names, phone numbers, emails, dollar amounts, VINs, license plates\n' +
    '- Vendor names OK (Amerit, Freightliner, Volvo, PACCAR, Peterbilt, etc.)\n' +
    '- "Tech" allowed instead of real names\n\n' +
    'YOUR RULES FOR CLASSIFICATION:\n' +
    '- Use standard VMRS codes for RCA\n' +
    '- Primary Component, Technician Failure Code, Primary Cause Code, Work Accomplished Code\n' +
    '- Maintenance Code: PM (preventive), UM (unscheduled), MOD (modification)\n' +
    '- Controllable: Y/N\n' +
    fleetSummary +
    _repairIntelContext() + '\n\n' +
    'RESPOND CONCISELY. You are an operational tool, not a chatbot. Facts over filler.';
}

// Compact, deterministic repair-intelligence snapshot (12-month engine). Lazy-
// required and fully guarded so it can NEVER break the Brain's context build;
// returns '' when the engine is empty or unavailable.
function _repairIntelContext() {
  try {
    const { brainContext } = require('../repair-intel/brain-context');
    return brainContext() || '';
  } catch (_) { return ''; }
}

// ─── PORT RESOLUTION ────────────────────────────────────────────────────────
function _getWsUrl() {
  try {
    if (fs.existsSync(P.orchaConfig)) {
      const cfg = JSON.parse(fs.readFileSync(P.orchaConfig, 'utf8'));
      if (cfg.mode === 'remote' && cfg.host) return 'ws://' + cfg.host + ':' + (cfg.port || 4799);
    }
  } catch (_) {}
  try {
    const raw = fs.readFileSync(P.orchaPort, 'utf8').trim();
    const port = parseInt(raw, 10);
    if (!isNaN(port) && port > 0) return 'ws://localhost:' + port;
  } catch (_) {}
  return 'ws://localhost:4799';
}

// ─── SESSION MANAGEMENT ─────────────────────────────────────────────────────
function _loadSession() {
  try {
    const saved = fs.readFileSync(SESSION_FILE, 'utf8').trim();
    if (saved && saved.startsWith('ct_')) {
      const stat = fs.statSync(SESSION_FILE);
      if (Date.now() - stat.mtimeMs > SESSION_MAX_AGE) {
        logger.info('Saved session expired (>8h) — will create new');
        try { fs.unlinkSync(SESSION_FILE); } catch (_) {}
        return null;
      }
      _sessionTs = stat.mtimeMs;
      return saved;
    }
  } catch (_) {}
  return null;
}

function _saveSession(sid) {
  _sessionId = sid;
  _sessionTs = Date.now();
  try {
    fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
    fs.writeFileSync(SESSION_FILE, sid);
  } catch (_) {}
}

// ─── CONNECTION ─────────────────────────────────────────────────────────────
// orcha_config.json mode:"local" means "auto-detect Orcha running on THIS
// machine" (the normal case whenever the user has the Orcha desktop app open)
// -- it is NOT a signal that no server will ever be there. So we always
// attempt the WS connection. The problem this used to cause was purely about
// SPEED of detecting "Orcha isn't open right now": on this machine a refused
// connection can hang at the TCP level for a long time before erroring, so a
// single failed attempt could block real answers for minutes. Fix: give each
// connect() attempt a short explicit timeout (CONNECT_TIMEOUT_MS) and force-fail
// it via ws.terminate() if it hasn't opened by then, instead of waiting on the OS.
const CONNECT_TIMEOUT_MS = 3000;

function connect() {
  // Don't attempt WS if we already gave up — local mode handles calls until retry window
  if (_wsGaveUp) return;
  if (_ws && (_ws.readyState === WebSocket.OPEN || _ws.readyState === WebSocket.CONNECTING)) return;

  const url = _getWsUrl();
  logger.info('Connecting to Orcha at ' + url + '...');

  // A new socket is not ready until its session loads (a retired socket's
  // close no longer resets this once it has been replaced).
  _connected = false;
  _ready     = false;
  try { _ws = _wsFactory(url); }
  catch (e) { logger.warn('WS constructor error: ' + e.message); _scheduleReconnect(); return; }
  // Orcha frames carry no request id, so the socket is the correlation
  // boundary: frames from a retired socket are never processed.
  const sock = _ws;

  const connectTimer = setTimeout(() => {
    if (_ws && _ws.readyState === WebSocket.CONNECTING) {
      logger.info('WS connect attempt timed out after ' + CONNECT_TIMEOUT_MS + 'ms (Orcha likely not open) — forcing fast failure');
      _ws.terminate();
    }
  }, CONNECT_TIMEOUT_MS);

  _ws.on('open', () => {
    clearTimeout(connectTimer);
    _failCount = 0;
    logger.info('WS open — waiting for connected signal');
  });

  _ws.on('error', (err) => {
    clearTimeout(connectTimer);
    if (sock !== _ws) return; // retired socket: a newer one owns the state
    _failCount++;
    _ensureFn();
    const logFn = _failCount <= 5 ? 'warn' : 'info';
    logger[logFn]('WS error (attempt ' + _failCount + '): ' + (err.message || 'unknown'));
    _connected = false;
    _ready     = false;

    if (_failCount >= WS_GIVE_UP_AFTER && !_wsGaveUp) {
      _wsGaveUp = true;
      logger.info('[fleet-brain] Orcha WS unreachable after ' + _failCount + ' attempts — switching to local AI mode');
      // Flush any queued items through local fallback so callers are not stranded
      if (_localAskFn && _queue.length) {
        logger.info('[fleet-brain] Flushing ' + _queue.length + ' queued request(s) through local AI');
        const queued = _queue.splice(0);
        queued.forEach(req => _handoffLocal(req, 'Orcha unreachable — gave up on WS'));
      }
      _startRecoveryProbe();
    }
  });

  _ws.on('close', () => {
    clearTimeout(connectTimer);
    if (sock !== _ws) { logger.info('WS closed (retired socket — ignored)'); return; }
    logger.info('WS closed');
    _connected = false;
    _ready     = false;
    _ws        = null;
    if (_activeReq) {
      const r = _activeReq;
      _activeReq = null;
      // Socket is gone, so any late reply for r is unreachable — safe to resend.
      if (!_requeue(r, 'WS closed mid-request')) _handoffOrReject(r, new Error('WS closed'));
    }
    // Anything still waiting gets a bounded wait for Orcha to come back.
    _queue.forEach(_armHandoff);
    _scheduleReconnect();
  });

  _ws.on('message', (raw) => {
    if (sock !== _ws) return; // late frame from a retired socket
    let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
    _handleMessage(msg);
  });
}

// ─── RECOVERY PROBE (after WS give-up) ──────────────────────────────────────
// One WS handshake (open -> close) on its own socket. Never touches _ws or
// _failCount. Resolves true when Orcha accepts the WS upgrade.
function _probeOnce(url) {
  return new Promise((resolve) => {
    let s = null;
    let settled = false;
    let t = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (t) clearTimeout(t);
      try { if (s) { if (ok) s.close(); else s.terminate(); } } catch (_) {}
      resolve(ok);
    };
    try { s = _wsFactory(url); } catch (_) { resolve(false); return; }
    t = setTimeout(() => finish(false), CONNECT_TIMEOUT_MS);
    s.on('open',  () => finish(true));
    s.on('error', () => finish(false));
    s.on('close', () => finish(false));
  });
}

function _startRecoveryProbe() {
  if (_probeTimer) return;
  logger.info('[fleet-brain] Orcha WS gave up — probing Orcha in the background every 60-120s; will switch back automatically');
  _probeDelay = PROBE_BASE_MS;
  _probeTimer = setTimeout(_probeTick, _probeDelay);
}

async function _probeTick() {
  _probeTimer = null;
  if (!_wsGaveUp) return;
  let ok = false;
  try { ok = await _probeFn(_getWsUrl()); } catch (_) { ok = false; }
  if (!_wsGaveUp) return;
  if (ok) {
    logger.info('[fleet-brain] Orcha answering again after ' + _probeFails + ' failed probe(s) — leaving local AI mode');
    _wsGaveUp   = false;
    _failCount  = 0;
    _probeFails = 0;
    connect();
    return;
  }
  _probeFails++;
  _ensureFn();
  if (_probeFails % 10 === 0) logger.info('[fleet-brain] Orcha still not answering after ' + _probeFails + ' probe(s) — staying in local AI mode');
  _probeDelay = Math.min(_probeDelay * PROBE_BACKOFF, PROBE_MAX_MS);
  _probeTimer = setTimeout(_probeTick, _probeDelay);
}

function _scheduleReconnect() {
  if (_wsGaveUp) return; // don't schedule if we gave up — the recovery probe handles retry
  const delay = Math.min(RECONNECT_DELAY * Math.pow(2, Math.max(0, _failCount - 1)), 5 * 60 * 1000);
  setTimeout(() => {
    if (!_wsGaveUp && (!_ws || _ws.readyState === WebSocket.CLOSED)) connect();
  }, delay);
}

function _handleMessage(msg) {
  switch (msg.type) {
    case 'connected':
      _connected = true;
      logger.info('Orcha server connected');
      _sessionId = _loadSession();
      if (_sessionId) {
        _ws.send(JSON.stringify({ type: 'load_session', session_id: _sessionId }));
      } else {
        _ws.send(JSON.stringify({ type: 'create_session', title: 'Fleet Operations Brain', agent_id: _resolveAgentId(), system_prompt: _buildSystemContext() }));
      }
      break;
    case 'session_loaded':
      _sessionId = msg.session_id || _sessionId;
      _ready     = true;
      logger.info('Session restored: ' + _sessionId);
      _drainQueue();
      break;
    case 'session_created':
      _saveSession(msg.session_id || msg.sessionId);
      _ready = true;
      logger.info('New session created: ' + _sessionId);
      if (_ws && _ws.readyState === WebSocket.OPEN) {
        _ws.send(JSON.stringify({ type: 'send_message', session_id: _sessionId, message: '[SYSTEM CONTEXT - DO NOT RESPOND TO THIS, JUST ABSORB]\n\n' + _buildSystemContext(), images: [] }));
      }
      _drainQueue();
      break;
    case 'error':
      if (msg.request_type === 'load_session') {
        logger.info('Session not found — creating new');
        _sessionId = null;
        _ws.send(JSON.stringify({ type: 'create_session', title: 'Fleet Operations Brain', agent_id: _resolveAgentId() }));
      } else if (_activeReq) {
        // Orcha answered with an error. Don't resend on this same socket (a
        // stray late delta could mix into the retry) — hand it to local AI.
        const r = _activeReq;
        _activeReq = null;
        logger.warn('[' + r.id + '] Orcha error: ' + (msg.error || 'unknown'));
        _handoffOrReject(r, new Error(msg.error || 'Orcha error'));
        _processNext();
      }
      break;
    case 'text_delta':
      if (_activeReq) _activeReq.text += (msg.delta || msg.content || msg.text || '');
      break;
    case 'message_complete':
      if (_activeReq) {
        const req = _activeReq;
        const text = req.text;
        _activeReq = null;
        _lastActivity = Date.now();
        logger.info('[' + req.id + '] response completed (' + text.length + ' chars, ' + (Date.now() - req.createdAt) + 'ms total)' + (req.detached ? ' (detached — discarded)' : ''));
        req.resolve(text);
        logger.info('[' + req.id + '] cleanup completed — queue advanced');
        _processNext();
      }
      break;
  }
}

// ─── REQUEST QUEUE (WS mode) ─────────────────────────────────────────────────
function _drainQueue() {
  if (_queue.length > 0 && !_activeReq) _processNext();
}

function _wsUsable() {
  return _ready && !!_ws && _ws.readyState === WebSocket.OPEN;
}

// Put a failed in-flight request back at the front of the queue.
// Returns false when it should NOT be retried on Orcha.
function _requeue(req, why) {
  if (req.done) return true;
  if (req.detached) return false; // caller gave up: never resend abandoned work
  const age = Date.now() - req.createdAt;
  if (req.requeues >= MAX_REQUEUES || (TIMEOUT_MS - age) < REQUEUE_MIN_BUDGET_MS) return false;
  req.requeues++;
  if (req.timer) { clearTimeout(req.timer); req.timer = null; }
  req.text = '';
  _queue.unshift(req);
  logger.warn('[' + req.id + '] ' + why + ' — re-queued for Orcha (re-queue ' + req.requeues + '/' + MAX_REQUEUES + ', age=' + age + 'ms)');
  _armHandoff(req);
  return true;
}

// Bounded wait: if Orcha isn't usable within HANDOFF_MS, move the request to
// local AI. If Orcha is up but simply busy, leave it queued.
function _armHandoff(req) {
  if (!_localAskFn || req.done || req.handoffTimer) return;
  req.handoffTimer = setTimeout(() => {
    req.handoffTimer = null;
    if (req.done || _activeReq === req) return;
    const qi = _queue.indexOf(req);
    if (qi === -1) return;
    if (_wsUsable()) return; // Orcha is back, just busy — keep FIFO order
    _queue.splice(qi, 1);
    _handoffLocal(req, 'Orcha not ready after ' + HANDOFF_MS + 'ms');
  }, HANDOFF_MS);
}

function _handoffLocal(req, reason) {
  if (req.done) return;
  if (req.handoffTimer) { clearTimeout(req.handoffTimer); req.handoffTimer = null; }
  if (req.timer) { clearTimeout(req.timer); req.timer = null; }
  logger.info('[' + req.id + '] handing off to local AI (' + reason + ')');
  _localAsk(req.prompt, req.signal, req.priority)
    .then((text) => { logger.info('[' + req.id + '] local AI resolved after handoff'); req.resolve(text); })
    .catch((err) => { logger.info('[' + req.id + '] local AI rejected after handoff: ' + err.message); req.reject(err); });
}

function _handoffOrReject(req, err) {
  if (req.done) return;
  // A detached request (caller already gave up) is never moved onto the single
  // local Claude worker.
  if (req.detached) { req.reject(err); return; }
  if (_localAskFn) _handoffLocal(req, err.message);
  else req.reject(err);
}

function _cleanupReq(req) {
  if (req.timer) { clearTimeout(req.timer); req.timer = null; }
  if (req.handoffTimer) { clearTimeout(req.handoffTimer); req.handoffTimer = null; }
  if (req.detachTimer) { clearTimeout(req.detachTimer); req.detachTimer = null; }
  if (req.signal && req.onAbort) {
    try { req.signal.removeEventListener('abort', req.onAbort); } catch (_) {}
  }
}

// Shared abort path used by: internal response timeout, caller-supplied
// AbortSignal firing, and (indirectly) WS error/close while a request is
// active. Guarantees: request always settles exactly once, timer + abort
// listener are always removed, and — critically — if the request had
// already been sent over the WS we terminate the socket so any late
// response from Orcha can never leak into a subsequent request. The queue
// is always advanced afterward so the next request runs immediately.
function _abortRequest(req, err, opts) {
  if (req.done) return;
  const wasActive = (_activeReq === req);
  // Detach (relay passes detachActiveOnAbort only with ai.gateway.abortOnTimeout):
  // the caller is unblocked now, but the shared Orcha session is kept. The
  // request stays _activeReq so late deltas can never be misattributed; its
  // reply is discarded on message_complete. If no reply arrives within
  // DETACH_GRACE_MS, _releaseDetached retires the socket and frees the queue.
  if (wasActive && opts && opts.detach) {
    if (req.detached) return;
    req.detached = true;
    if (req.signal && req.onAbort) { try { req.signal.removeEventListener('abort', req.onAbort); } catch (_) {} }
    if (req.handoffTimer) { clearTimeout(req.handoffTimer); req.handoffTimer = null; }
    logger.info('[' + req.id + '] caller gave up on active WS request — detached (socket kept for ' + DETACH_GRACE_MS + 'ms grace; late reply will be discarded)');
    req.rejectCaller(err);
    req.detachTimer = setTimeout(() => _releaseDetached(req), DETACH_GRACE_MS);
    return;
  }
  const qi = _queue.indexOf(req);
  if (qi !== -1) _queue.splice(qi, 1);
  if (wasActive) {
    _activeReq = null;
    if (!(opts && opts.skipSocketClose) && _ws) {
      logger.warn('[' + req.id + '] aborting active WS request (' + err.message + ') — terminating socket to prevent stale-response misattribution');
      try { _ws.terminate(); } catch (_) {}
    }
  }
  req.reject(err);
  _processNext();
}

// Grace expired on a detached request. Orcha has no cancel message and its
// frames carry no request id, so retire the socket: the close handler
// reconnects and load_session restores the same session for the next request.
function _releaseDetached(req) {
  req.detachTimer = null;
  if (req.done || _activeReq !== req) return;
  logger.warn('[' + req.id + '] detached request still unanswered ' + DETACH_GRACE_MS + 'ms after caller gave up — releasing queue slot (retiring socket so its late reply cannot reach another request)');
  _activeReq = null;
  _ready = false;
  try { if (_ws) _ws.terminate(); } catch (_) {}
  req.reject(new Error('Detached request released'));
  _processNext();
}

function _onRequestTimeout(req) {
  if (_activeReq !== req || req.done) return; // already resolved/aborted
  logger.warn('[' + req.id + '] response timeout after ' + TIMEOUT_MS + 'ms');
  _abortRequest(req, new Error('Response timeout'));
}

function _processNext() {
  if (_queue.length === 0 || _activeReq) return;
  if (!_ready || !_ws || _ws.readyState !== WebSocket.OPEN) return;
  const req = _queue.shift();
  if (req.done) { _processNext(); return; }
  if (req.handoffTimer) { clearTimeout(req.handoffTimer); req.handoffTimer = null; }
  const age = Date.now() - req.createdAt;
  if (age > TIMEOUT_MS) {
    logger.info('[' + req.id + '] timed out while queued — discarding');
    req.reject(new Error('Request timed out in queue'));
    _processNext();
    return;
  }
  _activeReq = req;
  logger.info('[' + req.id + '] WS attempt — sending (queueWait=' + age + 'ms' + (req.requeues ? ', resend #' + req.requeues : '') + ')');
  _ws.send(JSON.stringify({ type: 'send_message', session_id: _sessionId, message: req.prompt, images: [] }));
  // A resent request only gets what's left of its original budget.
  const budget = req.requeues ? Math.max(30000, TIMEOUT_MS - age) : TIMEOUT_MS;
  req.timer = setTimeout(() => _onRequestTimeout(req), budget);
}

// ─── PUBLIC API ─────────────────────────────────────────────────────────────

/**
 * ask(prompt, opts) — Send a prompt to the fleet brain, get text response.
 *
 * opts.signal     — optional AbortSignal; aborting cancels the request,
 *                    terminates the WS if it was already in flight, and
 *                    immediately frees the queue for the next request.
 * opts.requestId  — optional caller-supplied id for correlated logging
 *                    across relay.js / slack_channel_watch.js / here.
 */
function ask(prompt, opts) {
  opts = opts || {};
  const signal = opts.signal;
  const requestId = opts.requestId || ('fb' + (++_reqSeq));
  _requestCount++;
  logger.info('[' + requestId + '] fleet-brain.ask received');
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new Error('Aborted before start'));
    if (_queue.length >= MAX_QUEUE) return reject(new Error('Fleet brain queue full'));

    // Local mode: WS gave up (Orcha unreachable). If Orcha is just reconnecting,
    // the request is queued below with a bounded HANDOFF_MS wait instead.
    if (_wsGaveUp && _localAskFn) {
      logger.info('[' + requestId + '] routing via local AI fallback (Orcha WS gave up)');
      let settled = false;
      const onAbort = () => { if (settled) return; settled = true; reject(new Error('Aborted by caller')); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      _localAsk(prompt, signal, opts.priority)
        .then((text) => { if (settled) return; settled = true; if (signal) signal.removeEventListener('abort', onAbort); logger.info('[' + requestId + '] local AI resolved'); resolve(text); })
        .catch((err) => { if (settled) return; settled = true; if (signal) signal.removeEventListener('abort', onAbort); logger.info('[' + requestId + '] local AI rejected: ' + err.message); reject(err); });
      return;
    }

    const req = {
      id:        requestId,
      prompt,
      text:      '',
      timer:     null,
      createdAt: Date.now(),
      signal,
      onAbort:   null,
      done:      false,
      requeues:  0,
      handoffTimer: null,
      priority:  opts.priority,                    // forwarded on local handoff
      detachOnAbort: opts.detachActiveOnAbort === true,
      detached:  false,
      rejectCaller: reject,                        // raw outer reject (detach path)
      resolve:   (text) => { if (req.done) return; req.done = true; _cleanupReq(req); resolve(text); },
      reject:    (err)  => { if (req.done) return; req.done = true; _cleanupReq(req); reject(err);   },
    };
    if (signal) {
      req.onAbort = () => _abortRequest(req, new Error('Aborted by caller'), req.detachOnAbort ? { detach: true } : undefined);
      signal.addEventListener('abort', req.onAbort, { once: true });
    }
    // priority 'high' (interactive, e.g. WR AI Fill) goes ahead of queued
    // background requests, behind other high ones. Never preempts the active one.
    req.high = opts.priority === 'high';
    if (req.high) {
      const at = _queue.findIndex((q) => !q.high);
      _queue.splice(at === -1 ? _queue.length : at, 0, req);
    } else {
      _queue.push(req);
    }
    logger.info('[' + requestId + '] queued' + (req.high ? ' (priority)' : '') + ' (queueLength=' + _queue.length + ')');
    if (!_wsUsable()) _armHandoff(req);
    if (!_ws || _ws.readyState !== WebSocket.OPEN) {
      connect();
    } else if (_ready) {
      _drainQueue();
    }
  });
}

function chat(prompt)     { return ask(prompt); }
function getSessionId()   { return _sessionId; }
function resetSession() {
  _sessionId    = null;
  _ready        = false;
  _localHistory = []; // clear local context too
  try { fs.unlinkSync(SESSION_FILE); } catch (_) {}
  if (_ws && _ws.readyState === WebSocket.OPEN) {
    _ws.send(JSON.stringify({ type: 'create_session', title: 'Fleet Operations Brain', agent_id: _resolveAgentId() }));
  }
  logger.info('Session reset — next call creates fresh context');
}

function getStatus() {
  return {
    connected:    _connected,
    ready:        _ready || (_wsGaveUp && !!_localAskFn) || (!_connected && !!_localAskFn),
    localMode:    _wsGaveUp || (!_connected && !!_localAskFn),
    sessionId:    _sessionId,
    queueLength:  _queue.length,
    requestCount: _requestCount,
    lastActivity: _lastActivity,
    wsState:      _ws ? _ws.readyState : -1,
    wsGaveUp:     _wsGaveUp,
    probing:      !!_probeTimer,
  };
}

// Keep ONE background Orcha alive on this machine (only for a localhost URL;
// remote mode is someone else's server). Throttled + never spawns while any
// Orcha process exists, so it can't create the duplicate-daemon fight.
function _ensureLocalOrcha() {
  try {
    const m = _getWsUrl().match(/^ws:\/\/(localhost|127\.0\.0\.1):(\d+)/);
    if (!m) return;
    require('./orcha-supervisor').ensureRunning(parseInt(m[2], 10))
      .then((st) => { if (st === 'spawned') logger.info('Orcha supervisor started a background agent — will connect when it is up'); })
      .catch(() => {});
  } catch (_) {}
}

function init() { _ensureFn(); connect(); }

// Test seams only (fake socket, local-mode switch). Production never calls them.
const __test__ = {
  localAsk: (p, s, pr) => _localAsk(p, s, pr),
  setWsGaveUp(b) { _wsGaveUp = !!b; },
  handoffLocal: (req, reason) => _handoffLocal(req, reason),
  setSocket(fakeWs) {
    _ws = fakeWs;
    _ready = !!(fakeWs && fakeWs.readyState === WebSocket.OPEN);
    _connected = _ready;
    _wsGaveUp = false;
    _sessionId = 'ct_test_session';
  },
  handleMessage: (msg) => _handleMessage(msg),
  state: () => ({ activeId: _activeReq ? _activeReq.id : null, queueLength: _queue.length, ready: _ready }),
  constants: { TIMEOUT_MS, DETACH_GRACE_MS, PROBE_BASE_MS, PROBE_MAX_MS, PROBE_BACKOFF },
  setWsFactory(fn) { _wsFactory = fn || _defaultWsFactory; },
  setProbe(fn) { _probeFn = fn || _probeOnce; },
  setEnsureLocalOrcha(fn) { _ensureFn = fn || _ensureLocalOrcha; },
  reset() {
    for (const r of _queue) { if (r.timer) clearTimeout(r.timer); if (r.handoffTimer) clearTimeout(r.handoffTimer); if (r.detachTimer) clearTimeout(r.detachTimer); }
    if (_activeReq && _activeReq.timer) clearTimeout(_activeReq.timer);
    if (_activeReq && _activeReq.detachTimer) clearTimeout(_activeReq.detachTimer);
    if (_probeTimer) clearTimeout(_probeTimer);
    _probeTimer = null; _probeDelay = PROBE_BASE_MS; _probeFails = 0; _failCount = 0;
    _wsFactory = _defaultWsFactory; _probeFn = _probeOnce; _ensureFn = _ensureLocalOrcha;
    _queue = []; _activeReq = null; _ws = null; _ready = false; _connected = false; _wsGaveUp = false; _localHistory = [];
  },
};

module.exports = { init, ask, chat, getSessionId, getStatus, resetSession, setLocalAskFn, __test__ };
