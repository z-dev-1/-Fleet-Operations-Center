'use strict';
/**
 * orcha-supervisor.js — keep exactly ONE background Orcha agent alive.
 *
 * Why: the old headless CLI fallback (`orcha.cmd --headless`) launched a full
 * extra Orcha (Orcha.exe + its own orcha-daemon) on every failed request, and
 * on timeout only the cmd.exe wrapper was killed. The extra copies' daemons
 * then fought over port 4799, each "reclaiming" (killing) the other's agent —
 * which is what kept dropping the fleet-brain WebSocket mid-request.
 *
 * What this does instead:
 *   - If something already answers on the Orcha port → do nothing.
 *   - If ANY Orcha process (agent / daemon / Orcha.exe) is alive → do nothing;
 *     it is booting or being supervised already (boot can take 1–2 min).
 *   - Otherwise start ONE hidden, detached `orcha-agent.exe --no-auth --port N`
 *     (the same command Orcha's own daemon uses), at most once per cooldown.
 *   - Hung: if Orcha processes are alive but the port has not answered for
 *     hungAfterMs (default 5 min) across checks no more than 4 min apart
 *     (a longer gap means Orcha answered in between: clock restarts), kill ONLY Orcha.exe, orcha-agent.exe,
 *     orcha-daemon.exe, orcha-web-daemon.exe by exact image name (no /T),
 *     confirm none remain, then relaunch via orcha-launch.cmd (fallback: the
 *     agent spawn above). At most one restart per restartCooldownMs (10 min).
 *     Never launches while any Orcha process survives (no duplicates).
 * Kills nothing else, ever.
 */

const fs     = require('fs');
const os     = require('os');
const path   = require('path');
const net    = require('net');
const { spawn, execFile } = require('child_process');
const logger = require('../utils/logger')('orcha-supervisor');

const ORCHA_TOOLS_DIR   = path.join(os.homedir(), 'AppData', 'Local', 'Toolbox', 'tools', 'orcha');
const CHECK_THROTTLE_MS = 60 * 1000;      // don't re-check more than once a minute
const SPAWN_COOLDOWN_MS = 5 * 60 * 1000;  // never spawn more than once per 5 min
const PORT_PROBE_MS     = 1500;
const PROC_RE           = /^(orcha-agent|orcha-daemon|orcha-web-daemon|orcha)\.exe$/i;
const HUNG_AFTER_MS       = 5 * 60 * 1000;   // port unanswered this long with procs alive → hung
const RESTART_COOLDOWN_MS = 10 * 60 * 1000;  // max one hung restart per 10 min
// While Orcha is down, callers check at most ~2 min apart (fleet-brain probe
// cap 120 s, 60 s throttle). A longer gap between unanswered observations
// means Orcha answered in between (fleet-brain connected), so the clock restarts.
const UNANSWERED_GAP_MS   = 4 * 60 * 1000;
const KILL_POLLS          = 5;
const KILL_POLL_MS        = 2000;
const ORCHA_IMAGE_NAMES   = Object.freeze(['Orcha.exe', 'orcha-agent.exe', 'orcha-daemon.exe', 'orcha-web-daemon.exe']);
const LAUNCHER            = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Toolbox', 'bin', 'orcha-launch.cmd');

let _lastCheck = 0;
let _lastSpawn = 0;
let _checking  = null;
let _unansweredSince = null; // first time the port was seen closed while Orcha procs were alive
let _lastUnansweredAt = null; // latest such observation
let _lastRestart     = null;

/** taskkill args: exact image names only, force, NO /T (children with other names are never touched). */
function _killArgs(names) {
  return ['/F', ...names.flatMap(n => ['/IM', n])];
}

function _killProcs(names) {
  return new Promise((resolve) => {
    execFile('taskkill', _killArgs(names), { windowsHide: true }, () => resolve());
  });
}

function _findLauncher() {
  try { return fs.existsSync(LAUNCHER) ? LAUNCHER : null; } catch (_) { return null; }
}

function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function _cmpVer(a, b) {
  const pa = a.split('.').map(n => parseInt(n, 10) || 0);
  const pb = b.split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Newest installed orcha-agent.exe, or null. */
function findAgentExe(toolsDir = ORCHA_TOOLS_DIR) {
  try {
    const vers = fs.readdirSync(toolsDir).filter(v => /^\d+(\.\d+)*$/.test(v)).sort(_cmpVer).reverse();
    for (const v of vers) {
      const exe = path.join(toolsDir, v, 'resources', 'agent', 'orcha-agent.exe');
      if (fs.existsSync(exe)) return exe;
    }
  } catch (_) {}
  return null;
}

function _portOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { try { sock.destroy(); } catch (_) {} resolve(ok); };
    sock.setTimeout(PORT_PROBE_MS, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

function _orchaProcs() {
  return new Promise((resolve) => {
    execFile('tasklist', ['/fo', 'csv', '/nh'], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve(null); // unknown → caller must NOT spawn
      const names = [];
      String(out).split(/\r?\n/).forEach((l) => {
        const m = l.match(/^"([^"]+)"/);
        if (m && PROC_RE.test(m[1])) names.push(m[1]);
      });
      resolve(names);
    });
  });
}

async function _check(port, deps, cfg) {
  if (await deps.portOpen(port)) { _unansweredSince = null; _lastUnansweredAt = null; return 'running'; }
  const procs = await deps.orchaProcs();
  if (procs === null) return 'unknown-procs';
  const now = deps.now();
  if (procs.length) {
    if (_unansweredSince === null || _lastUnansweredAt === null || now - _lastUnansweredAt > UNANSWERED_GAP_MS) _unansweredSince = now;
    _lastUnansweredAt = now;
    const waited = now - _unansweredSince;
    const secs = Math.round(waited / 1000);
    if (!(cfg.hungAfterMs > 0) || waited < cfg.hungAfterMs) {
      logger.info('Orcha port ' + port + ' not answering yet but ' + procs.length + ' Orcha process(es) alive (' + [...new Set(procs)].join(', ') + ') — waiting, not spawning (unanswered ' + secs + 's)');
      return 'booting';
    }
    if (_lastRestart !== null && now - _lastRestart < cfg.restartCooldownMs) {
      logger.info('Orcha looks hung (port ' + port + ' unanswered ' + secs + 's) but last restart was ' + Math.round((now - _lastRestart) / 1000) + 's ago — rate-limited, waiting');
      return 'hung-cooldown';
    }
    return _restartHung(port, deps, procs, secs, now);
  }
  _unansweredSince = null;
  _lastUnansweredAt = null;
  if (_lastSpawn && now - _lastSpawn < SPAWN_COOLDOWN_MS) return 'cooldown';
  return _spawnAgent(port, deps);
}

async function _restartHung(port, deps, procs, secs, now) {
  logger.warn('Orcha port ' + port + ' unanswered for ' + secs + 's with ' + procs.length + ' Orcha process(es) alive — treating as hung: killing Orcha processes only (' + ORCHA_IMAGE_NAMES.join(', ') + ') and relaunching');
  _lastRestart = now;
  _lastSpawn = now;
  await deps.killProcs(ORCHA_IMAGE_NAMES);
  let left = null;
  for (let i = 0; i < KILL_POLLS; i++) {
    left = await deps.orchaProcs();
    if (left && !left.length) break;
    if (i < KILL_POLLS - 1) await deps.sleep(KILL_POLL_MS);
  }
  if (left === null || left.length) {
    logger.warn((left ? left.length + ' Orcha process(es) (' + [...new Set(left)].join(', ') + ')' : 'Unknown number of Orcha process(es)') + ' still alive after kill — NOT relaunching (avoid duplicates)');
    return 'kill-failed';
  }
  _unansweredSince = null;
  _lastUnansweredAt = null;
  const launcher = deps.findLauncher();
  if (launcher) {
    try {
      const child = deps.spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', launcher], {
        detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir(),
      });
      if (child && child.unref) child.unref();
      logger.info('Relaunched Orcha via orcha-launch.cmd (' + launcher + ')');
      return 'restarted';
    } catch (e) {
      logger.warn('Failed to run orcha-launch.cmd: ' + e.message + ' — falling back to agent spawn');
    }
  } else {
    logger.warn('orcha-launch.cmd not found — falling back to agent spawn');
  }
  const st = _spawnAgent(port, deps);
  return st === 'spawned' ? 'restarted' : st;
}

function _spawnAgent(port, deps) {
  const exe = deps.findAgentExe();
  if (!exe) { logger.warn('Orcha not installed (no orcha-agent.exe under ' + ORCHA_TOOLS_DIR + ')'); return 'not-installed'; }
  _lastSpawn = deps.now();
  try {
    const child = deps.spawn(exe, ['--no-auth', '--port', String(port)], {
      detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir(),
    });
    if (child && child.unref) child.unref();
    logger.info('No Orcha running — started one background agent (pid ' + (child && child.pid) + ') on port ' + port);
    return 'spawned';
  } catch (e) {
    logger.warn('Failed to start Orcha agent: ' + e.message);
    return 'spawn-failed';
  }
}

/**
 * ensureRunning(port) — throttled, single-flight. Safe to call often
 * (e.g. on every WS connect failure). Resolves to a status string.
 */
function ensureRunning(port = 4799, opts = {}) {
  if (process.platform !== 'win32' && !opts.deps) return Promise.resolve('unsupported-platform');
  if (_checking) return _checking;
  if (!opts.force && Date.now() - _lastCheck < CHECK_THROTTLE_MS) return Promise.resolve('throttled');
  _lastCheck = Date.now();
  const deps = Object.assign({
    portOpen: _portOpen, orchaProcs: _orchaProcs, findAgentExe, spawn,
    killProcs: _killProcs, findLauncher: _findLauncher, sleep: _sleep, now: Date.now,
  }, opts.deps || {});
  const cfg = {
    hungAfterMs: _cfgMs(opts.hungAfterMs, process.env.FLEET_ORCHA_HUNG_MS, HUNG_AFTER_MS),
    restartCooldownMs: _cfgMs(opts.restartCooldownMs, process.env.FLEET_ORCHA_RESTART_COOLDOWN_MS, RESTART_COOLDOWN_MS),
  };
  _checking = _check(port, deps, cfg)
    .catch((e) => { logger.warn('ensureRunning error: ' + e.message); return 'error'; })
    .finally(() => { _checking = null; });
  return _checking;
}

/** opts value → env value → default; non-negative integers only (0 disables hung restart). */
function _cfgMs(optVal, envVal, def) {
  if (Number.isInteger(optVal) && optVal >= 0) return optVal;
  if (envVal !== undefined && envVal !== '' && /^\d+$/.test(String(envVal).trim())) return parseInt(envVal, 10);
  return def;
}

function _resetForTests() { _lastCheck = 0; _lastSpawn = 0; _checking = null; _unansweredSince = null; _lastUnansweredAt = null; _lastRestart = null; }

module.exports = { ensureRunning, findAgentExe, ORCHA_IMAGE_NAMES, _killArgs, _resetForTests };
