'use strict';
/**
 * quick/transport.js — main-process transport for the Amazon Quick lane (design 2.7).
 *
 * Owns the hidden, signed-in BrowserWindow that loads the Quick chat page, injects
 * the page bridge (src/quick/bridge.js) through CDP before any page script runs,
 * and talks to it with webContents.executeJavaScript. Also runs "Connect Quick":
 * a visible seed window captures one real user_message, main sanitizes it, probes
 * the thread strategy on a hidden window, and stores the template in credentials.
 *
 * Never logs prompt text, reply text, template values or URLs: codes, counts,
 * host names, key names and frame type names only.
 *
 *   createQuickTransport({ electron, credentials, injectCookies, logger, now,
 *                          setTimeout, clearTimeout, keepWarm })
 *
 * Outside Electron (electron.BrowserWindow is not a function) the transport is
 * inert: state().env === 'node', hasTemplate() is false without touching
 * credentials, and every async call rejects QUICK_NO_ELECTRON.
 */
const crypto = require('crypto');
const { bridgeSource } = require('./bridge');
const { sanitizeTemplate, validateStoredTemplate } = require('./template');

const DEFAULT_CHAT_URL = 'https://us-east-1.quicksight.aws.amazon.com/sn/account/amazonbi/start/chat?sso_login=true';
const QUICK_HOST_RE = /^[a-z0-9-]+\.quicksight\.aws\.amazon\.com$/i;
const SSO_HOST_RE = /midway|login\.amazon|signin|sso\.amazon|oidc|oauth|\/auth\//i;
const NAV_ALLOW_HOSTS = Object.freeze([
  QUICK_HOST_RE,
  /^quicksight\.aws\.amazon\.com$/i,
  'midway-auth.amazon.com',
  'idp.federate.amazon.com',
  /^([a-z0-9-]+\.)*signin\.aws\.amazon\.com$/i,
]);

const TEMPLATE_KEY = 'quickChatTemplate';
const READY_POLL_MS = 500;
const READY_TIMEOUT_MS = 45000;
const AUTH_WALL_MS = 20000;
const INJECT_TIMEOUT_MS = 10000;
const ATTACH_TIMEOUT_MS = 10000;
const BRIDGE_CHECK_MS = 5000;
const SOCKET_WAIT_MS = 15000;
const IDLE_CLOSE_MS = 900000;
const CONNECT_TIMEOUT_MS = 300000;
const CONNECT_POLL_MS = 1000;
const PROBE_TIMEOUT_MS = 60000;
const PROBE_TEXT = 'Reply with exactly PONG';
const MAX_TEXT = 200000;
const CODE_RE = /^[A-Z_]{1,40}$/;
const TYPE_RE = /^[A-Za-z0-9_]{1,40}$/;
const THREAD_MODES = ['fresh', 'omit', 'template'];
const PROBE_STOP_CODES = new Set(['QUICK_AUTH', 'QUICK_THROTTLED', 'QUICK_SOCKET_DOWN', 'QUICK_WINDOW_GONE', 'QUICK_LOAD_FAILED']);
const CONNECT_TITLE = 'Connect Amazon Quick — send any one message';

function _err(code, extra) {
  const e = new Error(code);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

function _isPlain(v) {
  return !!v && typeof v === 'object' && Object.prototype.toString.call(v) === '[object Object]';
}

function _parseUrl(url) {
  try { return new URL(String(url)); } catch { return null; }
}

function _hostOf(url) {
  const u = _parseUrl(url);
  return u && u.hostname ? u.hostname.toLowerCase() : 'invalid';
}

function _hostAllowed(host) {
  return NAV_ALLOW_HOSTS.some((h) => (typeof h === 'string' ? h === host : h.test(host)));
}

/** True when url is https: and its host is in NAV_ALLOW_HOSTS (exact or anchored regex). */
function navAllowed(url) {
  const u = _parseUrl(url);
  if (!u || u.protocol !== 'https:') return false;
  return _hostAllowed(u.hostname.toLowerCase());
}

function _urlOf(win) {
  try { return String(win.webContents.getURL() || ''); } catch { return ''; }
}

/** True when the window's current URL is https: on a regional QuickSight host. */
function isQuickHost(win) {
  const u = _parseUrl(_urlOf(win));
  return !!u && u.protocol === 'https:' && QUICK_HOST_RE.test(u.hostname);
}

/** SSO wall test on host + pathname only (the chat URL's own ?sso_login=true must not count). */
function _isAuthWall(url) {
  const u = _parseUrl(url);
  if (!u) return false;
  return SSO_HOST_RE.test(u.host + u.pathname);
}

function _chatUrl(v) {
  if (typeof v !== 'string' || !v || v.length > 500) return DEFAULT_CHAT_URL;
  const u = _parseUrl(v);
  return u && u.protocol === 'https:' && QUICK_HOST_RE.test(u.hostname) ? v : DEFAULT_CHAT_URL;
}

function _errName(e) {
  return e && typeof e.name === 'string' && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : 'error';
}

function _typeList(v) {
  if (!Array.isArray(v)) return [];
  return v.filter((s) => typeof s === 'string' && TYPE_RE.test(s)).slice(0, 20);
}

function _segments(v) {
  return Number.isInteger(v) && v >= 1 && v <= 20 ? v : 1;
}

function _normProbedWith(p) {
  return _isPlain(p) && typeof p.privateMode === 'boolean' && typeof p.agentSet === 'boolean'
    && Object.keys(p).length === 2
    ? { privateMode: p.privateMode, agentSet: p.agentSet } : null;
}

function _defaultElectron() {
  try { return require('electron'); } catch { return null; }
}

function createQuickTransport(deps = {}) {
  const electron = deps.electron !== undefined ? deps.electron : _defaultElectron();
  const inert = !electron || typeof electron.BrowserWindow !== 'function';
  const d = {
    now: deps.now || (() => Date.now()),
    setTimeout: deps.setTimeout || ((fn, ms) => setTimeout(fn, ms)),
    clearTimeout: deps.clearTimeout || ((t) => clearTimeout(t)),
    keepWarm: deps.keepWarm || (() => false),
    logger: deps.logger || require('../utils/logger')('quick'),
  };
  let _creds = deps.credentials || null;
  const creds = () => (_creds || (_creds = require('../security/credentials')));
  const injectCookies = deps.injectCookies || ((ses) => require('../scrapers/auth').injectCookies(ses));

  let chatUrl = DEFAULT_CHAT_URL;
  let hasTpl = null;          // cached boolean, lazy
  let lastTemplate = null;    // last decrypted / stored template (in main only)
  let lastWarnedRule = null;
  let hidden = null;          // W record of the hidden window
  let seed = null;            // W record of the Connect seed window
  let ready = false;
  let windowState = 'none';   // 'none' | 'loading' | 'ready' | 'auth'
  let socket = 'none';
  let demux = true;
  let connecting = false;
  let readyFlight = null;
  let connectFlight = null;
  let idleTimer = null;
  const activeAsks = new Map(); // id -> { reject }
  let askSeq = 0;

  const _log = (lvl, msg) => { try { d.logger[lvl](msg); } catch { /* ignore */ } };
  const debug = (m) => _log('debug', m);
  const info = (m) => _log('info', m);
  const warn = (m) => _log('warn', m);
  const error = (m) => _log('error', m);
  const delay = (ms) => new Promise((r) => d.setTimeout(r, ms));
  const ses = () => electron.session.defaultSession;
  const expr = (W) => 'window[' + JSON.stringify(W.name) + ']';
  const exec = (W, src) => W.win.webContents.executeJavaScript(src, true);
  const keepWarm = () => { try { return d.keepWarm() === true; } catch { return false; } };

  // ── windows ───────────────────────────────────────────────────────────────

  function _createWindow(kind) {
    const webPreferences = { session: ses(), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false };
    const opts = kind === 'seed'
      ? { show: true, skipTaskbar: false, width: 1100, height: 800, title: CONNECT_TITLE, webPreferences }
      : { show: false, skipTaskbar: true, focusable: false, x: -32000, y: -32000, width: 1280, height: 900,
        paintWhenInitiallyHidden: true, webPreferences };
    const win = new electron.BrowserWindow(opts);
    const W = {
      win, kind, name: '__fleetQuick_' + crypto.randomBytes(8).toString('hex'),
      gone: false, detached: false, attached: false, loadErr: null, bridgeMissing: false,
      bridgeLogged: false, blocked: new Set(), bridgeTimer: null,
    };
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    if (kind !== 'seed') win.on('show', () => { try { win.hide(); } catch { /* ignore */ } });
    const guard = (event, url) => {
      const target = event && typeof event.url === 'string' ? event.url : url;
      if (navAllowed(target)) return;
      try { event.preventDefault(); } catch { /* ignore */ }
      const host = _hostOf(target);
      if (!W.blocked.has(host)) { W.blocked.add(host); warn(`[quick] navigation blocked host=${host}`); }
    };
    wc.on('will-navigate', guard);
    wc.on('will-redirect', guard);
    wc.on('did-fail-load', (_e, code, _desc, url, isMainFrame) => {
      if (code === -3 || isMainFrame === false) return;
      W.loadErr = 'QUICK_LOAD_FAILED';
      warn(`[quick] load failed code=${Number(code) || 0} host=${_hostOf(url)}`);
    });
    wc.on('did-finish-load', () => {
      // about:blank priming loads before the script is registered; only check real pages.
      if (!/^https:/i.test(_urlOf(win))) return;
      if (W.bridgeTimer) d.clearTimeout(W.bridgeTimer);
      W.bridgeTimer = d.setTimeout(async () => {
        W.bridgeTimer = null;
        if (W.gone) return;
        let present = true;
        try { present = (await exec(W, '!!' + expr(W))) === true; } catch { return; }
        if (present || W.gone) return;
        W.bridgeMissing = true;
        if (!W.bridgeLogged) { W.bridgeLogged = true; error('[quick] bridge missing (QUICK_BRIDGE_MISSING)'); }
      }, BRIDGE_CHECK_MS);
    });
    wc.on('render-process-gone', () => _onGone(W, true));
    win.on('closed', () => _onGone(W, false));
    try { wc.debugger.on('detach', () => { W.detached = true; W.attached = false; }); } catch { /* ignore */ }
    return W;
  }

  /** Race p against a d.setTimeout timer that rejects TIMEOUT; the timer is always cleared. */
  async function _capped(p, ms) {
    let timer = null;
    try {
      return await Promise.race([p, new Promise((_res, rej) => { timer = d.setTimeout(() => rej(_err('TIMEOUT')), ms); })]);
    } finally {
      if (timer) d.clearTimeout(timer);
    }
  }

  /**
   * Attach the debugger and register the bridge script for every new document.
   * Primes a never-navigated webContents with about:blank: CDP commands do not settle before a first load (electron#14810).
   * On any failure the window is torn down (debugger detached, window destroyed, hidden/seed cleared)
   * and QUICK_DEBUGGER_ATTACH_FAILED is thrown, so the next attempt starts clean.
   */
  async function _attach(W) {
    const seedMode = W.kind === 'seed';
    let stage = 'attach';
    try {
      const dbg = W.win.webContents.debugger;
      const attached = typeof dbg.isAttached === 'function' ? dbg.isAttached() : W.attached;
      if (!attached) dbg.attach('1.3');
      W.attached = true;
      stage = 'prime';
      if (!_urlOf(W.win)) await _capped(Promise.resolve().then(() => W.win.loadURL('about:blank')), ATTACH_TIMEOUT_MS);
      stage = 'enable';
      await _capped(dbg.sendCommand('Page.enable'), ATTACH_TIMEOUT_MS);
      stage = 'inject';
      await _capped(dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
        source: bridgeSource(seedMode ? { name: W.name, seed: true } : { name: W.name, maxActive: 2, seed: false }),
      }), ATTACH_TIMEOUT_MS);
      W.detached = false;
    } catch (e) {
      const reason = e && e.code === 'TIMEOUT' ? 'timeout' : _errName(e);
      error(`[quick] debugger attach failed stage=${stage} reason=${reason} (QUICK_DEBUGGER_ATTACH_FAILED)`);
      if (W === hidden) _destroyHidden();
      else { _destroyWin(W); if (W === seed) seed = null; }
      throw _err('QUICK_DEBUGGER_ATTACH_FAILED');
    }
  }

  /** Every Quick window load goes through here: cookie inject (capped at 10 s, never fatal), then fn(). */
  async function _seedThenLoad(win, fn) {
    let timer = null;
    try {
      const r = await Promise.race([
        Promise.resolve().then(() => injectCookies(ses())).then(() => 'ok'),
        new Promise((res) => { timer = d.setTimeout(() => res('timeout'), INJECT_TIMEOUT_MS); }),
      ]);
      if (r === 'timeout') debug('[quick] cookie inject skipped reason=timeout');
    } catch (e) {
      debug(`[quick] cookie inject skipped reason=${_errName(e)}`);
    } finally {
      if (timer) d.clearTimeout(timer);
    }
    let p;
    try { p = fn(); } catch { return; }
    // loadURL rejects on redirects/aborts; the ready poll decides the outcome.
    if (p && typeof p.catch === 'function') p.catch(() => {});
  }

  function _destroyWin(W) {
    if (!W) return;
    W.gone = true;
    if (W.bridgeTimer) { d.clearTimeout(W.bridgeTimer); W.bridgeTimer = null; }
    try { const g = W.win.webContents.debugger; if (g && typeof g.isAttached === 'function' && g.isAttached()) g.detach(); } catch { /* ignore */ }
    try { if (!W.win.isDestroyed || !W.win.isDestroyed()) W.win.destroy(); } catch { /* ignore */ }
  }

  function _rejectPending(code) {
    for (const [, a] of activeAsks) { try { a.reject(_err(code)); } catch { /* ignore */ } }
    activeAsks.clear();
  }

  function _dropHidden() {
    const W = hidden;
    hidden = null;
    ready = false;
    windowState = 'none';
    socket = 'none';
    demux = true;
    if (idleTimer) { d.clearTimeout(idleTimer); idleTimer = null; }
    _rejectPending('QUICK_WINDOW_GONE');
    return W;
  }

  function _destroyHidden() { _destroyWin(_dropHidden()); }

  function _onGone(W, crashed) {
    if (W.gone && W !== hidden) return;
    if (W === hidden) {
      _dropHidden();
      if (crashed) warn('[quick] window gone (renderer crashed)');
      if (crashed) _destroyWin(W); else W.gone = true;
      return;
    }
    if (crashed) _destroyWin(W); else W.gone = true;
  }

  // ── idle close ────────────────────────────────────────────────────────────

  function _armIdle() {
    if (!hidden) return;
    if (idleTimer) d.clearTimeout(idleTimer);
    idleTimer = d.setTimeout(_onIdle, IDLE_CLOSE_MS);
    if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function _onIdle() {
    idleTimer = null;
    if (!hidden) return;
    if (activeAsks.size > 0 || keepWarm()) { _armIdle(); return; }
    info('[quick] idle close');
    _destroyHidden();
  }

  // ── template ──────────────────────────────────────────────────────────────

  function hasTemplate() {
    if (inert) return false;
    if (hasTpl === null) {
      try { hasTpl = creds().list().includes(TEMPLATE_KEY); } catch { hasTpl = false; }
    }
    return hasTpl;
  }

  function _refreshHasTemplate() {
    hasTpl = null;
    return hasTemplate();
  }

  /** Decrypt + the 6 ordered load checks; any failure → QUICK_NEEDS_CONNECT (rule name logged once). */
  async function _loadTemplate() {
    const fail = (rule) => {
      if (lastWarnedRule !== rule) { lastWarnedRule = rule; warn(`[quick] stored template unusable rule=${rule} (QUICK_NEEDS_CONNECT)`); }
      return _err('QUICK_NEEDS_CONNECT');
    };
    let raw = null;
    try { raw = await creds().get(TEMPLATE_KEY); } catch { raw = null; }
    if (typeof raw !== 'string') throw fail('unreadable');
    let obj;
    try { obj = JSON.parse(raw); } catch { throw fail('json'); }
    if (!_isPlain(obj)) throw fail('not_object');
    if (obj.v !== 1) throw fail('version');
    if (!THREAD_MODES.includes(obj.threadMode)) throw fail('thread_mode');
    const v = validateStoredTemplate(obj);
    if (!v || v.ok !== true) throw fail((v && typeof v.rule === 'string' && TYPE_RE.test(v.rule)) ? v.rule : 'invalid');
    obj.probedWith = _normProbedWith(obj.probedWith);
    lastWarnedRule = null;
    lastTemplate = obj;
    return obj;
  }

  async function _setTemplate(W, tpl) {
    if (!isQuickHost(W.win)) { _originMismatch(W); throw _err('QUICK_LOAD_FAILED'); }
    let ok;
    try { ok = await exec(W, expr(W) + '.setTemplate(' + JSON.stringify(tpl) + ')'); } catch { ok = false; }
    if (ok !== true) throw _err(W.gone ? 'QUICK_WINDOW_GONE' : 'QUICK_BRIDGE_ERROR');
    if (tpl && tpl.demux === false) demux = false;
  }

  function _originMismatch(W) {
    if (W === hidden) { ready = false; windowState = 'loading'; }
    warn(`[quick] origin guard host=${_hostOf(_urlOf(W.win))}`);
  }

  // ── hidden window load / ready ────────────────────────────────────────────

  /**
   * Stale QuickSight cookies (expired aws-ds-* tokens / JSESSIONID) can park the page on /sn/auth/signin instead of
   * letting the Midway SSO chain run. A clean session with only Midway cookies signs in by itself (verified live
   * 2026-12-05: signin -> federate -> midway -> chat in ~5 s), so drop just the QuickSight cookies and reload once.
   * Returns the number of cookies removed, or -1 when the session API is unavailable (tests / inert electron).
   */
  async function _clearQuickCookies() {
    try {
      const jar = ses() && ses().cookies;
      if (!jar || typeof jar.get !== 'function' || typeof jar.remove !== 'function') return -1;
      const all = await jar.get({});
      let n = 0;
      for (const c of all || []) {
        const dom = String((c && c.domain) || '').replace(/^\./, '');
        if (!/(^|\.)quicksight\.aws\.amazon\.com$/i.test(dom)) continue;
        const url = 'https://' + dom + (c.path || '/');
        try { await jar.remove(url, c.name); n++; } catch { /* keep going */ }
      }
      return n;
    } catch { return -1; }
  }

  async function _pollReady(W) {
    let t0 = d.now();
    let authSince = null;
    let lastBridge = false;
    let lastSocket = 'none';
    let wallRetried = false;
    for (;;) {
      if (W.gone || W !== hidden) throw _err('QUICK_WINDOW_GONE');
      if (W.loadErr) throw _err(W.loadErr);
      if (W.bridgeMissing) throw _err('QUICK_BRIDGE_MISSING');
      const url = _urlOf(W.win);
      if (_isAuthWall(url)) {
        if (authSince === null) authSince = d.now();
        if (d.now() - authSince >= AUTH_WALL_MS) {
          const u = _parseUrl(url);
          const where = u ? (u.host + u.pathname) : _hostOf(url);
          if (!wallRetried) {
            wallRetried = true;
            const removed = await _clearQuickCookies();
            info(`[quick] sign-in wall at ${where}: cleared ${removed} QuickSight cookies, re-seeding Midway and reloading once`);
            await _seedThenLoad(W.win, () => W.win.loadURL(chatUrl));
            authSince = null;
            t0 = d.now();
            await delay(READY_POLL_MS);
            continue;
          }
          windowState = 'auth';
          warn(`[quick] sign-in wall at ${where} after a clean retry (QUICK_AUTH)`);
          throw _err('QUICK_AUTH');
        }
      } else {
        authSince = null;
      }
      if (isQuickHost(W.win)) {
        let st = null;
        try { st = await exec(W, expr(W) + ' && ' + expr(W) + '.state()'); } catch { st = null; }
        lastBridge = _isPlain(st);
        lastSocket = lastBridge && ['open', 'closed', 'none'].includes(st.socket) ? st.socket : 'none';
        if (lastBridge) { socket = lastSocket; demux = st.demux !== false; }
        if (lastSocket === 'open') return;
      }
      if (d.now() - t0 >= READY_TIMEOUT_MS) {
        warn(`[quick] load timeout host=${_hostOf(_urlOf(W.win))} bridge=${lastBridge ? 'yes' : 'no'} socket=${lastSocket}`);
        throw _err('QUICK_LOAD_FAILED');
      }
      await delay(READY_POLL_MS);
    }
  }

  /** Poll until ready, then origin check, template (stored or given), setTemplate, ready + idle timer. */
  async function _readyUp(W, tpl) {
    windowState = 'loading';
    await _pollReady(W);
    if (!isQuickHost(W.win)) { _originMismatch(W); throw _err('QUICK_LOAD_FAILED'); }
    const t = tpl || await _loadTemplate();
    if (W.gone || W !== hidden) throw _err('QUICK_WINDOW_GONE');
    await _setTemplate(W, t);
    ready = true;
    windowState = 'ready';
    _armIdle();
  }

  /** Open (or recover) the hidden window and bring it to ready. No Connect-lock check. */
  async function _openHidden(tpl) {
    if (!electron.app.isReady()) await electron.app.whenReady();
    let W = hidden;
    if (W && ready) return;
    if (!W) {
      W = _createWindow('hidden');
      hidden = W;
      windowState = 'loading';
      await _attach(W);
    } else {
      if (W.detached) await _attach(W);
      W.loadErr = null;
      W.bridgeMissing = false;
      windowState = 'loading';
    }
    await _seedThenLoad(W.win, () => W.win.loadURL(chatUrl));
    try {
      await _readyUp(W, tpl);
    } catch (e) {
      if (e && e.code === 'QUICK_NEEDS_CONNECT' && W === hidden) _destroyHidden();
      else if (W === hidden && windowState !== 'auth') windowState = 'loading';
      throw e;
    }
  }

  function _flight(fn) {
    if (!readyFlight) readyFlight = fn().finally(() => { readyFlight = null; });
    return readyFlight;
  }

  function ensureReady() {
    if (inert) return Promise.reject(_err('QUICK_NO_ELECTRON'));
    if (connecting) return Promise.reject(_err('QUICK_CONNECTING'));
    if (hidden && ready) return Promise.resolve();
    return _flight(() => _openHidden(null));
  }

  function warm() {
    return ensureReady().catch((e) => {
      const code = (e && e.code) || 'QUICK_LOAD_FAILED';
      if (code !== 'QUICK_CONNECTING' && code !== 'QUICK_NO_ELECTRON') debug(`[quick] warm failed code=${code}`);
      throw _err(code);
    });
  }

  async function _waitSocket(W) {
    const t0 = d.now();
    for (;;) {
      if (W.gone || W !== hidden) return false;
      if (isQuickHost(W.win)) {
        let st = null;
        try { st = await exec(W, expr(W) + ' && ' + expr(W) + '.state()'); } catch { st = null; }
        if (_isPlain(st) && st.socket === 'open') { socket = 'open'; demux = st.demux !== false; return true; }
      }
      if (d.now() - t0 >= SOCKET_WAIT_MS) return false;
      await delay(READY_POLL_MS);
    }
  }

  async function _socketReload(W) {
    ready = false;
    windowState = 'loading';
    await _flight(async () => {
      if (W.detached) await _attach(W);
      W.loadErr = null;
      W.bridgeMissing = false;
      await _seedThenLoad(W.win, () => W.win.webContents.reload());
      await _readyUp(W, null);
    });
  }

  // ── ask ───────────────────────────────────────────────────────────────────

  async function ask(req, o) {
    if (inert) throw _err('QUICK_NO_ELECTRON');
    if (connecting) throw _err('QUICK_CONNECTING');
    const r0 = req || {};
    if (!ready || !hidden) {
      if (r0.coldOk === true) await ensureReady();
      else throw _err('QUICK_WARMING');
    }
    if (connecting) throw _err('QUICK_CONNECTING');
    let W = hidden;
    if (!W) throw _err('QUICK_WINDOW_GONE');
    if (socket !== 'open') {
      const up = await _waitSocket(W);
      if (!up) {
        warn('[quick] socket not open after wait, reloading once');
        try { await _socketReload(W); } catch { throw _err('QUICK_SOCKET_DOWN'); }
        W = hidden;
        if (!W || !ready) throw _err('QUICK_SOCKET_DOWN');
      }
    }
    if (!isQuickHost(W.win)) { _originMismatch(W); throw _err('QUICK_LOAD_FAILED'); }
    const id = typeof r0.id === 'string' && r0.id ? r0.id : 'q-' + (++askSeq);
    const timeoutMs = o && Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : 120000;
    const args = {
      id,
      text: String(r0.text == null ? '' : r0.text),
      agentId: typeof r0.agentId === 'string' ? r0.agentId : '',
      privateMode: r0.privateMode !== false,
      timeoutMs,
    };
    let r;
    try {
      r = await new Promise((resolve, reject) => {
        activeAsks.set(id, { reject });
        Promise.resolve()
          .then(() => exec(W, expr(W) + '.ask(' + JSON.stringify(args) + ')'))
          .then(resolve, (e) => reject(_err(W.gone || W !== hidden ? 'QUICK_WINDOW_GONE' : 'QUICK_BRIDGE_ERROR', { cause: _errName(e) })));
      });
    } finally {
      activeAsks.delete(id);
      if (activeAsks.size === 0) _armIdle();
    }
    if (!_isPlain(r)) throw _err('QUICK_BRIDGE_ERROR');
    if ('demux' in r) demux = r.demux === true;
    if (r.ok === true && typeof r.text === 'string' && r.text.length <= MAX_TEXT) {
      return { text: r.text, segments: _segments(r.segments) };
    }
    if (r.ok === false && typeof r.code === 'string' && CODE_RE.test(r.code)) {
      if (r.code === 'QUICK_SOCKET_DOWN') socket = 'closed';
      throw _err(r.code, { started: r.started === true, segments: _segments(r.segments) });
    }
    throw _err('QUICK_BRIDGE_ERROR');
  }

  function cancel(id) {
    if (inert || !hidden) return;
    const W = hidden;
    try {
      const p = exec(W, expr(W) + '.cancel(' + JSON.stringify(String(id)) + ')');
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch { /* ignore */ }
  }

  // ── Connect ───────────────────────────────────────────────────────────────

  async function _askProbe(W, args) {
    if (!isQuickHost(W.win)) { _originMismatch(W); return { ok: false, code: 'QUICK_LOAD_FAILED' }; }
    let timer = null;
    let r;
    try {
      r = await Promise.race([
        exec(W, expr(W) + '.askProbe(' + JSON.stringify(args) + ')'),
        new Promise((res) => { timer = d.setTimeout(() => res({ ok: false, code: 'QUICK_TIMEOUT' }), PROBE_TIMEOUT_MS); }),
      ]);
    } catch {
      return { ok: false, code: W.gone || W !== hidden ? 'QUICK_WINDOW_GONE' : 'QUICK_BRIDGE_ERROR' };
    } finally {
      if (timer) d.clearTimeout(timer);
    }
    if (!_isPlain(r)) return { ok: false, code: 'QUICK_BRIDGE_ERROR' };
    const out = {
      ok: r.ok === true,
      code: r.ok === true ? null : (typeof r.code === 'string' && CODE_RE.test(r.code) ? r.code : 'QUICK_BRIDGE_ERROR'),
      started: r.started === true,
      sawDelta: r.sawDelta === true,
      threadSeen: r.threadSeen === true,
      threadChanged: r.threadChanged === true,
      titleGenerated: r.titleGenerated === true,
      idMatched: r.idMatched === true,
      types: _typeList(r.types),
      otherTypes: _typeList(r.otherTypes),
    };
    if ('demux' in r) demux = r.demux === true;
    return out;
  }

  /**
   * Connect Quick (design 2.7, steps 1–9). Single-flight: a second call focuses the
   * open seed window and returns the same promise.
   *
   * The reply's thread value never leaves the page: main passes capturedThread
   * (already in main from sanitizeTemplate) into askProbe, and only the boolean
   * threadChanged comes back.
   *
   * Pass rule, modes tried fresh → omit → template: a probe is accepted on
   * 'nokey' (no thread key), 'thread' (the reply named a different thread) or
   * 'title' (title_generated arrived for this probe; never for template mode).
   * If nothing signals, the first ok fresh/omit probe is accepted with signal
   * 'none'. The stored demux is true only for a signalled probe whose reply
   * frames matched the ask's own ids; otherwise asks run one at a time.
   * QUICK_THREAD_UNSUPPORTED is raised only when template mode alone was ok.
   *
   * Resolves {ok:true, threadMode} or {ok:false, code}.
   */
  function connect(o) {
    if (inert) return Promise.reject(_err('QUICK_NO_ELECTRON'));
    if (connectFlight) {
      try { if (seed && !seed.gone) seed.win.focus(); } catch { /* ignore */ }
      return connectFlight;
    }
    connectFlight = _connect(o || {}).finally(() => { connectFlight = null; });
    return connectFlight;
  }

  async function _connect(o) {
    const privateMode = o.privateMode !== false;
    const agentId = typeof o.agentId === 'string' ? o.agentId : '';
    if (o.chatUrl !== undefined) chatUrl = _chatUrl(o.chatUrl);
    connecting = true;
    let success = false;
    let cand = null;
    const tried = [];
    const types = new Set();
    const otherTypes = new Set();
    const keyInfo = () => `keys=${cand ? cand.keys.join(',') : ''} threadKey=${cand && cand.threadKey !== null ? 'yes' : 'no'} sessionKeys=${cand ? cand.sessionKeys.length : 0}`;
    const failed = (code) => {
      warn(`[quick] connect failed code=${code} ${keyInfo()} acceptedThreadSignal=none tried=${tried.join(',')} types=${[...types].slice(0, 20).join(',')} otherTypes=${[...otherTypes].slice(0, 20).join(',')}`);
      return { ok: false, code };
    };
    try {
      // 1. Free sessions first.
      _destroyHidden();
      if (!electron.app.isReady()) await electron.app.whenReady();
      // 2. Seed window.
      const S = _createWindow('seed');
      seed = S;
      try { await _attach(S); } catch (e) { return failed((e && e.code) || 'QUICK_DEBUGGER_ATTACH_FAILED'); }
      await _seedThenLoad(S.win, () => S.win.loadURL(chatUrl));
      // 3. Wait for one user message.
      const t0 = d.now();
      let cap = null;
      for (;;) {
        if (S.gone) { info('[quick] connect cancelled (QUICK_CONNECT_CANCELLED)'); return { ok: false, code: 'QUICK_CONNECT_CANCELLED' }; }
        if (isQuickHost(S.win)) {
          let c = null;
          try { c = await exec(S, expr(S) + ' && ' + expr(S) + '.captured()'); } catch { c = null; }
          if (_isPlain(c) && _isPlain(c.payload)) { cap = c; break; }
        }
        if (S.gone) continue;
        if (d.now() - t0 >= CONNECT_TIMEOUT_MS) { info('[quick] connect timed out (QUICK_CONNECT_TIMEOUT)'); return { ok: false, code: 'QUICK_CONNECT_TIMEOUT' }; }
        await delay(CONNECT_POLL_MS);
      }
      // 4. Sanitize (second check).
      try {
        cand = sanitizeTemplate(cap.payload, { sessionKeys: Array.isArray(cap.sessionKeys) ? cap.sessionKeys : [] });
      } catch {
        cand = null;
        return failed('QUICK_TEMPLATE_INVALID');
      }
      // 5. Close the seed window.
      _destroyWin(S);
      seed = null;
      // 6. Measure the thread mode on a probe hidden window.
      const capturedThread = cand.capturedThread;
      const pageTpl = { ...cand };
      delete pageTpl.capturedThread;
      try {
        await _openHidden(pageTpl);
      } catch (e) {
        return failed((e && e.code) || 'QUICK_LOAD_FAILED');
      }
      const P = hidden;
      const modes = cand.threadKey !== null ? ['fresh', 'omit', 'template'] : ['omit'];
      let passed = null;
      let signal = null;
      let passedR = null;
      let fallback = null;
      let anyOk = false;
      let anyStream = false;
      let stopCode = null;
      for (const mode of modes) {
        const r = await _askProbe(P, { text: PROBE_TEXT, capturedThread, threadMode: mode, privateMode, agentId, timeoutMs: PROBE_TIMEOUT_MS });
        r.types.forEach((t) => types.add(t));
        r.otherTypes.forEach((t) => otherTypes.add(t));
        tried.push(`${mode}:${r.ok ? 'ok' : r.code}${r.started ? '+started' : ''}${r.sawDelta ? '+delta' : ''}`
          + `${r.threadChanged ? '+thread' : ''}${r.titleGenerated ? '+title' : ''}${r.idMatched ? '+ids' : ''}`);
        if (r.ok) anyOk = true;
        if (r.started || r.sawDelta) anyStream = true;
        let sig = null;
        if (r.ok && cand.threadKey === null) sig = 'nokey';
        else if (r.ok && r.threadChanged) sig = 'thread';
        else if (r.ok && r.titleGenerated && mode !== 'template') sig = 'title';
        if (sig) { passed = mode; signal = sig; passedR = r; break; }
        if (r.ok && mode !== 'template' && !fallback) fallback = { mode, r };
        if (!r.ok && PROBE_STOP_CODES.has(r.code)) { stopCode = r.code; break; }
      }
      if (!passed && !stopCode && fallback) { passed = fallback.mode; signal = 'none'; passedR = fallback.r; }
      // 7. Store or classify.
      if (!passed) {
        return failed(stopCode || (anyOk ? 'QUICK_THREAD_UNSUPPORTED' : anyStream ? 'QUICK_PROBE_NO_COMPLETION' : 'QUICK_PROBE_NO_REPLY'));
      }
      const tpl = {
        ...pageTpl, threadMode: passed, probedWith: { privateMode: privateMode === true, agentSet: agentId !== '' },
        demux: signal !== 'none' && passedR.idMatched === true,
      };
      if (P !== hidden || P.gone) return failed('QUICK_WINDOW_GONE');
      try { await _setTemplate(P, tpl); } catch (e) { return failed((e && e.code) || 'QUICK_BRIDGE_ERROR'); }
      await creds().set(TEMPLATE_KEY, JSON.stringify(tpl));
      hasTpl = true;
      lastTemplate = tpl;
      lastWarnedRule = null;
      success = true;
      ready = true;
      windowState = 'ready';
      _armIdle();
      // 8. Connect log: names only.
      const toggleNames = Object.values(tpl.toggles || {}).filter(Boolean).join(',');
      info(`[quick] connected ${keyInfo()} threadMode=${passed} acceptedThreadSignal=${signal} demux=${tpl.demux ? 'yes' : 'no'} toggles=${toggleNames} `
        + `probedWith=private:${tpl.probedWith.privateMode ? 'on' : 'off'},agent:${tpl.probedWith.agentSet ? 'set' : 'default'} `
        + `tried=${tried.join(',')} types=${[...types].slice(0, 20).join(',')} otherTypes=${[...otherTypes].slice(0, 20).join(',')}`);
      return { ok: true, threadMode: passed };
    } finally {
      connecting = false;
      if (seed) { _destroyWin(seed); seed = null; }
      if (!success) {
        if (hidden) _destroyHidden();
        _refreshHasTemplate();
      }
    }
  }

  // ── other operations ──────────────────────────────────────────────────────

  async function forget() {
    if (inert) throw _err('QUICK_NO_ELECTRON');
    if (connecting) return { ok: false, code: 'QUICK_CONNECTING' };
    await creds().delete(TEMPLATE_KEY);
    _destroyHidden();
    if (seed) { _destroyWin(seed); seed = null; }
    hasTpl = false;
    lastTemplate = null;
    lastWarnedRule = null;
    return { ok: true };
  }

  function close() {
    if (inert) return;
    _destroyHidden();
    if (seed) { _destroyWin(seed); seed = null; }
  }

  function idleCheck() {
    if (inert) return;
    if (hidden && activeAsks.size === 0) _armIdle();
  }

  async function reloadTemplate() {
    if (inert) throw _err('QUICK_NO_ELECTRON');
    lastWarnedRule = null;
    _refreshHasTemplate();
    if (hidden && ready && !connecting) {
      const W = hidden;
      const tpl = await _loadTemplate();
      await _setTemplate(W, tpl);
    }
  }

  function configure(o) {
    if (o && o.chatUrl !== undefined) chatUrl = _chatUrl(o.chatUrl);
  }

  function templateInfo() {
    const t = lastTemplate;
    if (!t) return null;
    return {
      capturedAt: typeof t.capturedAt === 'string' ? t.capturedAt : null,
      threadMode: THREAD_MODES.includes(t.threadMode) ? t.threadMode : null,
      threadKey: t.threadKey !== null && t.threadKey !== undefined,
      toggles: _isPlain(t.toggles) ? { ...t.toggles } : {},
      probedWith: _normProbedWith(t.probedWith),
    };
  }

  function state() {
    return {
      env: inert ? 'node' : 'electron',
      window: inert ? 'none' : windowState,
      ready: !inert && ready,
      connecting,
      socket: inert ? 'none' : socket,
      demux,
      activeAsks: activeAsks.size,
    };
  }

  return {
    ask, cancel, warm, ready: () => !inert && ready && !!hidden, state, connect, forget, close, idleCheck,
    hasTemplate, reloadTemplate, templateInfo, configure, ensureReady,
  };
}

module.exports = {
  createQuickTransport,
  QUICK_HOST_RE,
  SSO_HOST_RE,
  NAV_ALLOW_HOSTS,
  isQuickHost,
  navAllowed,
  DEFAULT_CHAT_URL,
  READY_TIMEOUT_MS,
  AUTH_WALL_MS,
  INJECT_TIMEOUT_MS,
  ATTACH_TIMEOUT_MS,
  IDLE_CLOSE_MS,
  CONNECT_TIMEOUT_MS,
};
