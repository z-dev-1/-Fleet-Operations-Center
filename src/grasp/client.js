'use strict';
/**
 * src/grasp/client.js - minimal MCP (newline-delimited JSON-RPC 2.0) client for `grasp-mcp serve`.
 *
 * One long-lived child, calls serialized, per-call timeouts, restart on crash.
 * Logging rule: op name, duration, counts and codes only. Never arguments, replies, file
 * names, URLs or stderr text. stderr is drained; it is inspected in memory only to classify
 * an early exit as an auth problem.
 */
const fs = require('fs');
const path = require('path');

const GRASP_CODES = Object.freeze({
  BINARY_MISSING: 'GRASP_BINARY_MISSING',
  SPAWN_FAILED: 'GRASP_SPAWN_FAILED',
  INIT_FAILED: 'GRASP_INIT_FAILED',
  TIMEOUT: 'GRASP_TIMEOUT',
  CRASH: 'GRASP_CRASH',
  AUTH: 'GRASP_AUTH',
  RATE_LIMIT: 'GRASP_RATE_LIMIT',
  TOOL_ERROR: 'GRASP_TOOL_ERROR',
  PROTOCOL: 'GRASP_PROTOCOL',
});

const PROTOCOL_VERSION = '2024-11-05';
const INIT_TIMEOUT_MS = 30000;
const CALL_TIMEOUT_MS = 30000;
const MAX_LINE_BYTES = 20 * 1024 * 1024;
const CIRCUIT_STARTS = 3;
const CIRCUIT_WINDOW_MS = 60000;

class GraspError extends Error {
  constructor(code, op, http) {
    super('grasp ' + (op || 'op') + ': ' + code);   // generic message: never carries reply text
    this.name = 'GraspError';
    this.code = code;
    this.op = op || '';
    if (http != null) this.http = http;
  }
}

// One place for the auth wording. "midway" counts only together with sign/expired/required.
const AUTH_RE = /\b40[13]\b|unauthori[sz]ed|forbidden|sign[\s-]?in|token\s+(has\s+)?expired|midway[^]{0,60}(sign|expired|required)|(sign|expired|required)[^]{0,60}midway/i;
const RATE_RE = /\b429\b|too many requests|rate[\s-]?limit|throttl/i;

/** Map an error-ish value (string, Error, {message,text,status}) to a GRASP_* code. Text is only inspected. */
function classifyGraspError(x) {
  if (x && x.code && typeof x.code === 'string' && x.code.indexOf('GRASP_') === 0) return x.code;
  let text = '';
  let status = null;
  if (typeof x === 'string') text = x;
  else if (x && typeof x === 'object') {
    text = String(x.message || x.text || '');
    status = x.status != null ? x.status : (x.http != null ? x.http : null);
  }
  if (status === 429 || RATE_RE.test(text)) return GRASP_CODES.RATE_LIMIT;
  if (status === 401 || status === 403 || AUTH_RE.test(text)) return GRASP_CODES.AUTH;
  return GRASP_CODES.TOOL_ERROR;
}

const _FALLBACK = new Set([
  GRASP_CODES.BINARY_MISSING, GRASP_CODES.SPAWN_FAILED, GRASP_CODES.INIT_FAILED,
  GRASP_CODES.TIMEOUT, GRASP_CODES.CRASH, GRASP_CODES.AUTH,
]);
/** Browser fallback is allowed only for transport/auth failures, and never once an upload started. */
function isFallbackEligible(code, uploadStarted) {
  if (uploadStarted) return false;
  return _FALLBACK.has(code);
}

function _defaultLogger() {
  try { return require('../utils/logger').createLogger('grasp'); }
  catch (_) { return { info() {}, warn() {}, error() {}, debug() {} }; }
}

function defaultBinPath() {
  const base = process.env.LOCALAPPDATA || '';
  return path.join(base, 'Toolbox', 'bin', 'grasp-mcp.exe');
}

/**
 * createGraspClient({binPath, spawn, fsExists, now, logger, downloadDir, timeouts})
 */
function createGraspClient(opts) {
  const o = opts || {};
  const binPath = o.binPath || defaultBinPath();
  const spawnFn = o.spawn || require('child_process').spawn;
  const exists = o.fsExists || fs.existsSync;
  const now = o.now || Date.now;
  const log = o.logger || _defaultLogger();
  const downloadDir = o.downloadDir || null;
  const initTimeoutMs = (o.timeouts && o.timeouts.init) || INIT_TIMEOUT_MS;
  const defaultCallTimeoutMs = (o.timeouts && o.timeouts.call) || CALL_TIMEOUT_MS;

  let child = null;
  let startPromise = null;
  let initDone = false;
  let buf = '';
  let nextId = 1;
  let stderrTail = '';        // memory only, used for the early-exit auth check, never logged
  let stderrBytes = 0;
  let failedStarts = [];
  let chain = Promise.resolve();
  let closing = false;
  const pending = new Map();  // id -> {resolve, reject, timer, op}

  function _rejectAll(code) {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(new GraspError(code, p.op));
    }
  }

  function _kill(c) {
    if (!c) return;
    try { c.stdin && c.stdin.end && c.stdin.end(); } catch (_) {}
    try { c.kill && c.kill(); } catch (_) {}
  }

  function _recordFailedStart() {
    failedStarts.push(now());
    failedStarts = failedStarts.filter((t) => now() - t < CIRCUIT_WINDOW_MS);
  }

  function _onExit(c) {
    if (child !== c) return;
    child = null;
    const wasInit = initDone;
    initDone = false;
    startPromise = null;
    if (!wasInit) {
      // exited before the handshake finished: auth text on stderr means signed out
      const code = AUTH_RE.test(stderrTail) ? GRASP_CODES.AUTH : GRASP_CODES.SPAWN_FAILED;
      _recordFailedStart();
      _rejectAll(code);
    } else {
      _rejectAll(GRASP_CODES.CRASH);
    }
  }

  function _onData(c, chunk) {
    if (child !== c) return;
    buf += chunk.toString('utf8');
    if (buf.length > MAX_LINE_BYTES && buf.indexOf('\n') < 0) {
      log.warn('[grasp] oversize line, restarting');
      _protocolFail(c);
      return;
    }
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch (_) { _protocolFail(c); return; }
      if (!msg || typeof msg !== 'object') { _protocolFail(c); return; }
      if (msg.id == null) continue;     // notification
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) {
        const code = classifyGraspError({ message: msg.error.message, status: msg.error.code && Math.abs(msg.error.code) < 1000 ? msg.error.code : null });
        p.reject(new GraspError(code, p.op));
      } else p.resolve(msg.result);
    }
  }

  function _protocolFail(c) {
    // reply order is unknowable after a bad line: fail what is pending and restart next call
    const had = child === c;
    if (had) { child = null; initDone = false; startPromise = null; }
    _rejectAll(GRASP_CODES.PROTOCOL);
    _kill(c);
  }

  function _send(obj) {
    child.stdin.write(JSON.stringify(obj) + '\n');
  }

  function _rpc(method, params, timeoutMs, op, timeoutCode) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const c = child;
      const timer = setTimeout(() => {
        pending.delete(id);
        if (child === c) { child = null; initDone = false; startPromise = null; }
        _kill(c);
        reject(new GraspError(timeoutCode || GRASP_CODES.TIMEOUT, op));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      pending.set(id, { resolve, reject, timer, op });
      try { _send({ jsonrpc: '2.0', id, method, params }); }
      catch (_) { pending.delete(id); clearTimeout(timer); reject(new GraspError(GRASP_CODES.CRASH, op)); }
    });
  }

  async function _start() {
    failedStarts = failedStarts.filter((t) => now() - t < CIRCUIT_WINDOW_MS);
    if (failedStarts.length >= CIRCUIT_STARTS) throw new GraspError(GRASP_CODES.SPAWN_FAILED, 'start');
    if (!exists(binPath)) throw new GraspError(GRASP_CODES.BINARY_MISSING, 'start');
    if (downloadDir) { try { fs.mkdirSync(downloadDir, { recursive: true }); } catch (_) {} }
    const args = ['serve', '--quiet'];
    if (downloadDir) args.push('--download-dir', downloadDir);
    let c;
    try {
      c = spawnFn(binPath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (_) {
      _recordFailedStart();
      throw new GraspError(GRASP_CODES.SPAWN_FAILED, 'start');
    }
    child = c; initDone = false; buf = ''; stderrTail = '';
    c.stdout.on('data', (d) => _onData(c, d));
    if (c.stderr) c.stderr.on('data', (d) => { stderrBytes += d.length; if (!initDone) stderrTail = (stderrTail + d.toString('utf8')).slice(-2000); });
    c.on('error', () => _onExit(c));
    c.on('exit', () => _onExit(c));
    c.on('close', () => _onExit(c));
    if (c.stdin && c.stdin.on) c.stdin.on('error', () => {});
    try {
      await _rpc('initialize', {
        protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'fleet-ops', version: '1' },
      }, initTimeoutMs, 'initialize', GRASP_CODES.INIT_FAILED);
      _send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    } catch (e) {
      if (child === c) { child = null; startPromise = null; }
      _kill(c);
      if (e && (e.code === GRASP_CODES.AUTH || e.code === GRASP_CODES.SPAWN_FAILED)) throw e;
      _recordFailedStart();
      throw new GraspError(GRASP_CODES.INIT_FAILED, 'initialize');
    }
    initDone = true;
    stderrTail = '';
    log.info('[grasp] started');
  }

  function ensureStarted() {
    if (closing) return Promise.reject(new GraspError(GRASP_CODES.SPAWN_FAILED, 'start'));
    if (child && initDone) return Promise.resolve();
    if (!startPromise) {
      startPromise = _start().catch((e) => { startPromise = null; throw e; });
    }
    return startPromise;
  }

  async function _doCall(name, args, o2) {
    const t0 = now();
    try {
      await ensureStarted();
      const res = await _rpc('tools/call', { name, arguments: args || {} },
        (o2 && o2.timeoutMs) || defaultCallTimeoutMs, name);
      if (!res || typeof res !== 'object') throw new GraspError(GRASP_CODES.PROTOCOL, name);
      const text = res.content && res.content[0] && typeof res.content[0].text === 'string' ? res.content[0].text : '';
      if (res.isError) throw new GraspError(classifyGraspError(text), name);
      let out = text;
      try { out = JSON.parse(text); } catch (_) { /* raw text */ }
      log.info('[grasp] op=' + name + ' ms=' + (now() - t0) + ' ok');
      return out;
    } catch (e) {
      const err = e instanceof GraspError ? e : new GraspError(classifyGraspError(e), name);
      log.warn('[grasp] op=' + name + ' ms=' + (now() - t0) + ' code=' + err.code);
      throw err;
    }
  }

  /** Serialized: one call at a time. */
  function call(name, args, o2) {
    const p = chain.then(() => _doCall(name, args, o2));
    chain = p.then(() => {}, () => {});
    return p;
  }

  function shutdown() {
    closing = true;
    const c = child;
    child = null; initDone = false; startPromise = null;
    _rejectAll(GRASP_CODES.CRASH);
    _kill(c);
    closing = false;
  }

  return {
    call, ensureStarted, shutdown,
    isRunning: () => !!(child && initDone),
    _stderrBytes: () => stderrBytes,
  };
}

let _singleton = null;
function getGraspClient() {
  if (!_singleton) {
    let dir = null;
    try { dir = path.join(require('../config/paths').P.dataDir, 'sp-dl'); } catch (_) {}
    _singleton = createGraspClient({ downloadDir: dir });
  }
  return _singleton;
}

module.exports = { createGraspClient, getGraspClient, classifyGraspError, isFallbackEligible, GraspError, GRASP_CODES };
