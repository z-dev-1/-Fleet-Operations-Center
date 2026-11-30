'use strict';
/**
 * orcha/quick-lane.js — Amazon Quick as an AI lane (design 2.6), modeled on aki-lane.js.
 *
 * Queue, rank ordering, thread pool (concurrency 1..2, 1 after demux loss),
 * availability, warm, stats and the per-call log line. The hidden window and
 * the page protocol live in src/quick/transport.js; this module never touches
 * Electron itself.
 *
 * The transport is created lazily by transportFactory, at most once, on the
 * first method that needs it. idleCheck() never creates it.
 *
 * Never logs prompt or response content: one line per call with outcome code,
 * latency, lengths and segment count only.
 *
 *   createQuickLane({ transportFactory, keepWarm, now, logger, setTimeout, clearTimeout })
 */

const DEFAULTS = Object.freeze({ concurrency: 2, timeoutMs: 120000, agentId: '', privateMode: true, chatUrl: '' });
const MAX_PROMPT_CHARS = 100000;
const WARM_RETRY_MS = 60000;
const BUSY_RETRY_MS = 250;
const STALE_LIMIT = 3;
const AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const QUICK_HOST_RE = /^[a-z0-9-]+\.quicksight\.aws\.amazon\.com$/i;

function _err(code, extra) {
  const e = new Error(code);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

function _intIn(v, lo, hi, dflt) { return (Number.isInteger(v) && v >= lo && v <= hi) ? v : dflt; }

function _validChatUrl(v) {
  if (typeof v !== 'string' || v === '' || v.length > 500) return '';
  try {
    const u = new URL(v);
    return u.protocol === 'https:' && QUICK_HOST_RE.test(u.hostname) ? v : '';
  } catch { return ''; }
}

function createQuickLane(deps = {}) {
  const keepWarm = deps.keepWarm || (() => false);
  const d = {
    transportFactory: deps.transportFactory || (() => require('../quick/transport').createQuickTransport({ keepWarm })),
    now: deps.now || (() => Date.now()),
    logger: deps.logger || require('../utils/logger')('quick-lane'),
    setTimeout: deps.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: deps.clearTimeout || ((t) => clearTimeout(t)),
  };

  let transport = null;
  let cfg;
  let queue;
  let active;
  let seq;
  let counters;
  let explicit;      // null | 'needs-connect' | 'auth'
  let health;        // null | 'up' | 'down'
  let lastWarmAt;
  let warmFlight;
  let warmFailed;
  let armed;
  let stale;
  let demuxSeen;
  let agentWarned;

  function reset() {
    cfg = { ...DEFAULTS };
    queue = [];
    active = 0;
    seq = 0;
    counters = {
      calls: 0, ok: 0, failed: 0, timeouts: 0, aborted: 0, tooLong: 0, incomplete: 0,
      demuxLost: 0, unattributed: 0, lastLatencyMs: null, lastErrorCode: null,
    };
    explicit = null;
    health = null;
    lastWarmAt = null;
    warmFlight = null;
    warmFailed = false;
    armed = false;
    stale = 0;
    demuxSeen = true;
    agentWarned = false;
  }
  reset();

  const _log = (lvl, m) => { try { d.logger[lvl](m); } catch { /* ignore */ } };
  const info = (m) => _log('info', m);
  const warn = (m) => _log('warn', m);

  function _t() {
    if (!transport) {
      transport = d.transportFactory();
      _push();
    }
    return transport;
  }

  function _push() {
    if (transport && typeof transport.configure === 'function') {
      try { transport.configure({ agentId: cfg.agentId, privateMode: cfg.privateMode, chatUrl: cfg.chatUrl }); } catch { /* ignore */ }
    }
  }

  function _tstate() {
    try { return _t().state() || {}; } catch { return {}; }
  }

  function _env() { return _tstate().env === 'electron'; }
  function _hasTpl() { try { return _t().hasTemplate() === true; } catch { return false; } }
  function _ready() { try { return _t().ready() === true; } catch { return false; } }

  function configure(o = {}) {
    if (o.concurrency !== undefined) cfg.concurrency = _intIn(o.concurrency, 1, 2, DEFAULTS.concurrency);
    if (o.timeoutMs !== undefined) cfg.timeoutMs = _intIn(o.timeoutMs, 10000, 600000, DEFAULTS.timeoutMs);
    if (o.agentId !== undefined) {
      const v = typeof o.agentId === 'string' && AGENT_RE.test(o.agentId) ? o.agentId : '';
      if (o.agentId && !v) warn('[quick] invalid agentId (not logged)');
      cfg.agentId = v;
    }
    if (o.privateMode !== undefined) cfg.privateMode = o.privateMode !== false;
    if (o.chatUrl !== undefined) cfg.chatUrl = _validChatUrl(o.chatUrl);
    _push();
    _pump();
    return { ...cfg };
  }

  // ── availability / warm ───────────────────────────────────────────────────

  function _syncReady() {
    if (_ready()) {
      if (explicit === 'auth') explicit = null;
      warmFailed = false;
      return true;
    }
    return false;
  }

  function available() {
    if (!_env()) return false;
    if (!_hasTpl()) return false;
    if (explicit === 'needs-connect') return false;
    if (_tstate().connecting === true) return false;
    if (_syncReady()) return true;
    if (armed) _warm();
    return false;
  }

  function availabilityCode() {
    if (!_env()) return 'QUICK_NO_ELECTRON';
    if (!_hasTpl()) return 'QUICK_NOT_CONFIGURED';
    if (_tstate().connecting === true) return 'QUICK_CONNECTING';
    if (explicit === 'needs-connect') return 'QUICK_NEEDS_CONNECT';
    if (_syncReady()) return null;
    if (explicit === 'auth') return 'QUICK_AUTH';
    return 'QUICK_WARMING';
  }

  function _warm() {
    if (warmFlight) return warmFlight;
    if (!_env() || !_hasTpl() || _tstate().connecting === true) return Promise.resolve(false);
    if (_syncReady()) return Promise.resolve(true);
    const t0 = d.now();
    if (lastWarmAt !== null && t0 - lastWarmAt < WARM_RETRY_MS) return Promise.resolve(false);
    const prevAt = lastWarmAt;
    lastWarmAt = t0;
    warmFlight = Promise.resolve()
      .then(() => _t().warm())
      .then(() => { _syncReady(); return true; }, (e) => {
        const code = (e && e.code) || 'QUICK_LOAD_FAILED';
        if (code === 'QUICK_CONNECTING') { lastWarmAt = prevAt; return false; }
        if (code === 'QUICK_AUTH') explicit = 'auth';
        else if (code === 'QUICK_NEEDS_CONNECT') explicit = 'needs-connect';
        else warmFailed = true;
        warn(`[quick] warm failed code=${code}`);
        return false;
      })
      .finally(() => { warmFlight = null; });
    return warmFlight;
  }

  /** External warm (relay warmQuick / app.js startup): arms the lane, then a rate-limited single-flight warm. */
  function warm() {
    armed = true;
    return _warm();
  }

  function idleCheck() {
    if (!transport) return;
    try { transport.idleCheck(); } catch { /* ignore */ }
  }

  // ── queue ─────────────────────────────────────────────────────────────────

  function _effectiveConcurrency() {
    return _tstate().demux === false ? 1 : cfg.concurrency;
  }

  function _enqueue(job) {
    if (job.rank != null) {
      let at = -1;
      for (let i = 0; i < queue.length; i++) {
        const r = queue[i].rank != null ? queue[i].rank : 2;
        if (r > job.rank) { at = i; break; }
      }
      queue.splice(at === -1 ? queue.length : at, 0, job);
    } else {
      queue.push(job);
    }
  }

  function _fail(reject, code, counter) {
    counters.calls++;
    if (counter) counters[counter]++;
    else counters.failed++;
    counters.lastErrorCode = code;
    reject(_err(code));
  }

  function _submit(prompt, opts, test) {
    return new Promise((resolve, reject) => {
      const signal = opts.signal || null;
      if (signal && signal.aborted) { _fail(reject, 'ABORTED', 'aborted'); return; }
      const text = String(prompt == null ? '' : prompt);
      if (text.trim() === '') { warn('[quick] empty prompt not sent (QUICK_EMPTY_PROMPT)'); _fail(reject, 'QUICK_EMPTY_PROMPT'); return; }
      if (text.length > MAX_PROMPT_CHARS) {
        warn(`[quick] prompt too long in=${text.length}ch max=${MAX_PROMPT_CHARS} (QUICK_PROMPT_TOO_LONG)`);
        _fail(reject, 'QUICK_PROMPT_TOO_LONG', 'tooLong');
        return;
      }
      if (test) {
        let code = null;
        if (!_env()) code = 'QUICK_NO_ELECTRON';
        else if (!_hasTpl()) code = 'QUICK_NOT_CONFIGURED';
        else if (explicit === 'needs-connect') code = 'QUICK_NEEDS_CONNECT';
        else if (_tstate().connecting === true) code = 'QUICK_CONNECTING';
        if (code) { _fail(reject, code); return; }
      } else if (!available()) {
        _fail(reject, availabilityCode() || 'QUICK_WARMING');
        return;
      }
      counters.calls++;
      seq++;
      const requestId = opts.requestId || `quick-${seq}`;
      const job = {
        id: `${requestId}#${seq}`, requestId, text, isolated: opts.isolated === true,
        rank: (opts.rank != null && Number.isFinite(Number(opts.rank))) ? Number(opts.rank) : null,
        coldOk: test === true,
        timeoutMs: test && Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : null,
        signal, resolve, reject, busyRetried: false, settle: null, onAbort: null, t0: d.now(),
      };
      if (signal) {
        job.onAbort = () => {
          const qi = queue.indexOf(job);
          if (qi !== -1) {
            queue.splice(qi, 1);
            _complete(job, _err('ABORTED'), null, 0);
          } else if (job.settle) {
            job.settle('abort');
          }
        };
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      _enqueue(job);
      _pump();
    });
  }

  function ask(prompt, opts = {}) { return _submit(prompt, opts || {}, false); }

  /** Health check: arms the lane, waits for a cold window (coldOk), bypasses the warming check. */
  function test(prompt, opts = {}) {
    armed = true;
    return _submit(prompt, opts || {}, true);
  }

  function _pump() {
    while (active < _effectiveConcurrency() && queue.length) {
      const job = queue.shift();
      active++;
      _run(job);
    }
  }

  /** Counters, state, log line, settle. Does not touch `active`. */
  function _complete(job, err, text, segments) {
    if (job.done) return;
    job.done = true;
    job.settle = null;
    if (job.signal && job.onAbort) {
      try { job.signal.removeEventListener('abort', job.onAbort); } catch { /* ignore */ }
    }
    const ms = d.now() - job.t0;
    counters.lastLatencyMs = ms;
    const code = err ? (err.code || 'QUICK_BRIDGE_ERROR') : null;
    if (err) {
      counters.lastErrorCode = code;
      if (code === 'ABORTED') counters.aborted++;
      else {
        counters.failed++;
        if (code === 'QUICK_TIMEOUT') counters.timeouts++;
        if (code === 'QUICK_INCOMPLETE') counters.incomplete++;
        if (code === 'QUICK_DEMUX_LOST') {
          counters.demuxLost++;
          if (demuxSeen) { demuxSeen = false; counters.unattributed++; warn('[quick] demux lost, running one conversation at a time'); }
        }
      }
      _onErrorState(code, err);
    } else {
      counters.ok++;
      counters.lastErrorCode = null;
      stale = 0;
      if (explicit === 'auth') explicit = null;
    }
    if (_tstate().demux !== false) demuxSeen = true;
    info(`[quick] ${job.requestId} outcome=${err ? code : 'ok'} ${ms}ms text=${text ? text.length : 0}ch in=${job.text.length}ch `
      + `segments=${Number.isInteger(segments) ? segments : 0}${job.isolated ? ' [isolated]' : ''}`);
    if (err) job.reject(_err(code, { started: err.started === true }));
    else job.resolve(text);
  }

  function _onErrorState(code, err) {
    if (code === 'ABORTED') return;
    if ((code === 'QUICK_SERVER_ERROR' || code === 'QUICK_NO_RESPONSE') && err.started !== true) {
      stale++;
      if (stale >= STALE_LIMIT && explicit !== 'needs-connect') {
        explicit = 'needs-connect';
        warn(`[quick] ${STALE_LIMIT} failures with no reply started, template looks stale (QUICK_NEEDS_CONNECT)`);
      }
    } else {
      stale = 0;
    }
    if (code === 'QUICK_AUTH') explicit = 'auth';
    if (code === 'QUICK_NEEDS_CONNECT') explicit = 'needs-connect';
  }

  function _agentCheck() {
    if (!cfg.agentId || agentWarned) return;
    let ti = null;
    try { ti = _t().templateInfo(); } catch { ti = null; }
    if (ti && ti.toggles && !ti.toggles.agentId) {
      agentWarned = true;
      info('[quick] agentId set but the template has no agent switch (ignored)');
    }
  }

  function _run(job) {
    const t = _t();
    let settled = false;
    let timer = null;
    const timeoutMs = job.timeoutMs || cfg.timeoutMs;
    const end = (err, value, segments) => {
      if (settled) return;
      settled = true;
      if (timer) { d.clearTimeout(timer); timer = null; }
      active--;
      _complete(job, err, value, segments);
      _pump();
    };
    job.settle = (kind) => {
      if (kind !== 'abort') return;
      try { t.cancel(job.id); } catch { /* ignore */ }
      end(_err('ABORTED'), null, 0);
    };
    timer = d.setTimeout(() => {
      timer = null;
      try { t.cancel(job.id); } catch { /* ignore */ }
      end(_err('QUICK_TIMEOUT'), null, 0);
    }, timeoutMs);
    _agentCheck();
    Promise.resolve()
      .then(() => t.ask({ id: job.id, text: job.text, agentId: cfg.agentId, privateMode: cfg.privateMode, coldOk: job.coldOk }, { timeoutMs }))
      .then((r) => {
        if (settled) return;
        const text = r && typeof r.text === 'string' ? r.text : null;
        if (text === null) { end(_err('QUICK_BRIDGE_ERROR'), null, 0); return; }
        end(null, text, r.segments);
      }, (e) => {
        if (settled) return;
        const code = (e && e.code) || 'QUICK_BRIDGE_ERROR';
        if (code === 'QUICK_BUSY' && !job.busyRetried) {
          job.busyRetried = true;
          settled = true;
          if (timer) { d.clearTimeout(timer); timer = null; }
          active--;
          const wt = d.setTimeout(() => {
            job.settle = null;
            queue.unshift(job);
            _pump();
          }, BUSY_RETRY_MS);
          job.settle = (kind) => {
            if (kind !== 'abort') return;
            d.clearTimeout(wt);
            _complete(job, _err('ABORTED'), null, 0);
          };
          _pump();
          return;
        }
        end(_err(code, { started: !!(e && e.started === true) }), null, e && e.segments);
      });
  }

  // ── state / stats ─────────────────────────────────────────────────────────

  function load() { return active + queue.length; }
  function markState(s) { health = (s === 'up' || s === 'down') ? s : null; }

  function _state() {
    if (!_env() || !_hasTpl()) return 'not-configured';
    if (explicit === 'needs-connect') return 'needs-connect';
    if (_syncReady()) return health === 'down' ? 'down' : 'up';
    if (explicit === 'auth') return 'auth';
    if (health === 'down') return 'down';
    const st = _tstate();
    if (warmFlight || warmFailed || st.window === 'loading') return 'warming';
    if (st.window === 'none' || !st.window) {
      let kw = false;
      try { kw = keepWarm() === true; } catch { kw = false; }
      return kw ? 'warming' : 'idle';
    }
    return 'warming';
  }

  function stats() {
    const st = _tstate();
    let ti = null;
    try { ti = _t().templateInfo(); } catch { ti = null; }
    const tg = ti && ti.toggles ? ti.toggles : null;
    return {
      state: _state(),
      configured: _env() && _hasTpl(),
      active, queued: queue.length, max: cfg.concurrency,
      calls: counters.calls, ok: counters.ok, failed: counters.failed, timeouts: counters.timeouts,
      aborted: counters.aborted, tooLong: counters.tooLong, incomplete: counters.incomplete,
      demuxLost: counters.demuxLost, unattributed: counters.unattributed,
      lastLatencyMs: counters.lastLatencyMs, lastErrorCode: counters.lastErrorCode,
      privateMode: tg ? (tg.privateMode ? (cfg.privateMode ? 'on' : 'off') : 'unsupported') : null,
      webSearch: tg ? (tg.webSearch ? 'off' : 'unsupported') : null,
      actions: tg ? (tg.actions ? 'off' : 'unsupported') : null,
      agentId: tg ? (tg.agentId ? (cfg.agentId ? 'set' : 'default') : 'unsupported') : null,
      threadMode: ti && ti.threadMode ? ti.threadMode : null,
      demux: st.demux !== false,
    };
  }

  // ── template / Connect / Forget ───────────────────────────────────────────

  async function reloadTemplate() {
    if (explicit === 'needs-connect') explicit = null;
    stale = 0;
    try { await _t().reloadTemplate(); } catch (e) {
      if (e && e.code === 'QUICK_NEEDS_CONNECT') explicit = 'needs-connect';
    }
  }

  async function connect(o = {}) {
    armed = true;
    const c = {
      privateMode: o.privateMode !== false,
      agentId: typeof o.agentId === 'string' && AGENT_RE.test(o.agentId) ? o.agentId : '',
      chatUrl: _validChatUrl(o.chatUrl),
    };
    const r = await _t().connect(c);
    if (r && r.ok === true) {
      explicit = null;
      warmFailed = false;
      await reloadTemplate();
      _syncReady();
    }
    return r;
  }

  async function forget() {
    const r = await _t().forget();
    if (r && r.ok === true) {
      explicit = null;
      stale = 0;
      warmFailed = false;
    }
    return r;
  }

  function close() {
    if (!transport) return;
    try { transport.close(); } catch { /* ignore */ }
  }

  /** Template metadata for relay.quickStatus(): capturedAt and probedWith only (no values). */
  function templateInfo() {
    let ti = null;
    try { ti = _t().templateInfo(); } catch { ti = null; }
    if (!ti) return null;
    return { capturedAt: typeof ti.capturedAt === 'string' ? ti.capturedAt : null, probedWith: ti.probedWith || null };
  }

  return {
    ask, test, configure, available, availabilityCode, load, stats, markState, reset,
    reloadTemplate, connect, forget, close, warm, idleCheck, templateInfo,
  };
}

module.exports = { createQuickLane, MAX_PROMPT_CHARS, WARM_RETRY_MS, DEFAULTS };
