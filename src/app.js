'use strict';
/**
 * src/app.js  [Version C]
 *
 * Application bootstrap — wires every subsystem together.
 *
 * Startup order (mandatory):
 *   1. Global error boundary
 *   2. Logger bootstrap
 *   3. Single-instance lock
 *   4. App lifecycle event handlers
 *   5. app.whenReady():
 *       a. Configure log dir + level
 *       b. Build shared ctx object
 *       c. Init window manager   → createMainWindow / createTray / etc.
 *       d. Build sync engine     → runFullSync / startAutoSync
 *       e. registerAllIPC(ctx)   → every IPC channel live
 *       f. Create main window    → triggers AAP scrape then renders app
 *       g. Create tray
 *       h. Start scheduler       → SP push + email auto-send + catch-up
 *       i. Sleep resume listener → catch-up on wake
 *
 * This file owns NO business logic — it only wires modules together.
 */

const { app, ipcMain, powerMonitor } = require('electron');
const logger    = require('./utils/logger');
const { installGlobalBoundary }      = require('./utils/errors');
const { P }     = require('./config/paths');
const DEFAULTS  = require('./config/defaults');
const store     = require('./store');
const scheduler = require('./scheduler');

// ── 1. Error boundary — must be first ────────────────────────────────────
installGlobalBoundary();

// ── 2. Logger bootstrap (level set again after app.ready) ────────────────
const log = logger('app');

// ── 3. Single-instance lock ───────────────────────────────────────────────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  log.warn('Another instance is already running — quitting.');
  app.quit();
  process.exit(0);
}

// ── 4. App lifecycle events ───────────────────────────────────────────────

// Second instance attempted → bring existing window to front
app.on('second-instance', () => {
  try {
    const win = _ctx && _ctx.getMainWindow && _ctx.getMainWindow();
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  } catch (_) {}
});

// macOS: keep alive until explicit Cmd-Q
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// macOS: re-open when dock icon clicked
app.on('activate', () => {
  try {
    const win = _ctx && _ctx.getMainWindow && _ctx.getMainWindow();
    if (!win || win.isDestroyed()) _ctx.createMainWindow();
  } catch (_) {}
});

// Graceful shutdown — clear all timers
app.on('before-quit', () => {
  log.info('Shutting down...');
  scheduler.stop();
  // Phase 4: clear the main-process Slack poller timers (no-op when off).
  try { require('./slack/poller').stop(); } catch (_) {}
  // Release the cluster leadership lease on a clean quit so a standby can take
  // over immediately (no TTL wait). No-op when the cluster is disabled.
  try { require('./cluster').stop(); } catch (_) {}
  // Phase 5 worker supervisor: non-blocking shutdown + 15 s cancelled-quit
  // resume watchdog (silent no-op when disabled). Neither hook ever calls
  // preventDefault(): tray Quit / app:quit use app.exit(0), and the Ctrl+R
  // restart emits before-quit then calls app.exit(0) right after.
  try { const p = require.resolve('./workers/supervisor'); if (require.cache[p]) require.cache[p].exports.onBeforeQuit(); } catch (_) {}
  // Amazon Quick lane: destroy the hidden Quick window (pending asks reject QUICK_WINDOW_GONE).
  try { require('./orcha/relay').shutdownQuick(); } catch (_) {}
});
app.on('will-quit', () => { try { const p = require.resolve('./workers/supervisor'); if (require.cache[p]) require.cache[p].exports.onWillQuit(); } catch (_) {} });

// ── 5. Ready ──────────────────────────────────────────────────────────────
app.whenReady().then(async () => {

  // ── 5a. Logger now has a data dir ────────────────────────────────────────
  logger.setLogDir(P.logsDir);
  logger.setLevel(DEFAULTS.LOG_LEVEL);
  log.info('Fleet Operations v' + (app.getVersion() || '3.0') + ' starting...');
  log.info('Platform: ' + process.platform + ' ' + process.arch);
  log.info('Data dir: ' + P.dataDir);

  // ── 5a-2. BETA GATE (2026-07-22) ─────────────────────────────────────────
  // v3.1.0-beta.1 is restricted to an explicit allowlist of corp usernames
  // -- see src/config/beta-gate.js for the full design + how to add/remove
  // users or lift the gate entirely. Checked as the very first thing after
  // the logger is ready and BEFORE any window, IPC, or sync subsystem is
  // created, so a non-allowlisted user never sees any part of the app
  // initialize -- just a small "Beta Access Restricted" window.
  {
    const { isBetaUser, isAdminUser, getCurrentUsername, BETA_ALLOWED_USERS } = require('./config/beta-gate');
    const currentUser = getCurrentUsername();
    if (!isBetaUser()) {
      log.warn('Beta gate: blocked launch for user "' + (currentUser || 'unknown') + '" -- not in allowlist: [' + BETA_ALLOWED_USERS.join(', ') + ']');
      const { BrowserWindow } = require('electron');
      const denyWin = new BrowserWindow({
        width: 480, height: 280, resizable: false, center: true, show: false,
        title: 'Fleet Operations \u2014 Beta Access Restricted',
        icon: require('./config/app-icon').getAppIconPath(),
        webPreferences: { contextIsolation: true, nodeIntegration: false },
      });
      const safeUser = String(currentUser || 'unknown').replace(/[<>&"]/g, '');
      denyWin.loadURL('data:text/html,' + encodeURIComponent(
        '<html><body style="font-family:-apple-system,Segoe UI,sans-serif;background:#0d1117;color:#e6edf3;' +
        'padding:28px;margin:0;box-sizing:border-box;">' +
        '<div style="font-size:28px;margin-bottom:10px;">\u{1F512}</div>' +
        '<h2 style="margin:0 0 12px;font-size:16px;">Beta Access Restricted</h2>' +
        '<p style="font-size:13px;line-height:1.6;color:#8b949e;margin:0 0 10px;">' +
        'This beta build of Fleet Operations is currently limited to a specific set of users. ' +
        'Your account (<strong style="color:#e6edf3;">' + safeUser + '</strong>) is not on that list yet.</p>' +
        '<p style="font-size:12px;color:#6e7681;margin:0;">Contact the app owner if you believe this is a mistake.</p>' +
        '</body></html>'
      ));
      denyWin.once('ready-to-show', () => denyWin.show());
      denyWin.on('closed', () => app.quit());
      return; // stop bootstrap here -- no window manager, no sync, no IPC registered
    }
    log.info('Beta gate: launch allowed for user "' + currentUser + '" (' + (isAdminUser() ? 'admin' : 'beta tester') + ')');
  }

  // ── 5a-3. VPN — NON-BLOCKING auto-connect ─────────────────────────────────
  // Internal resources (AAP, SharePoint, Relay) live behind corp DNS and need
  // the Amazon (Cisco) VPN. But the VPN must NEVER prevent the app from
  // opening. So: do one FAST state check, and if the tunnel is down, kick off
  // ensureVpn() in the BACKGROUND (silent vpncli connect, then open the Cisco
  // UI for the 2FA tap if still down) — do NOT await it. The app boots
  // immediately either way and just works better once the tunnel comes up.
  // The 5-min heartbeat re-checks and re-triggers this if VPN ever drops.
  try {
    const { checkVpnState, ensureVpn } = require('./utils/vpn');
    const _vpnInitial = await checkVpnState();
    log.info('[vpn] Initial state: ' + _vpnInitial.status);
    if (!_vpnInitial.connected) {
      log.warn('[vpn] Not connected at launch — auto-triggering connect in background (app opening anyway)');
      ensureVpn(log.info).catch((e) => log.warn('[vpn] background ensureVpn failed: ' + e.message));
    }
  } catch (e) {
    // Never let a VPN error block startup.
    log.warn('[vpn] gate skipped (non-fatal): ' + e.message);
  }

  // ── 5b. Shared ctx — one object, passed to every subsystem ───────────────
  // Mutable cells — updated by sync engine via setters, read by everyone.
  let _isSyncing = false;
  let _lastData  = null;
  // AI-FILL GATE (2026): set true by the renderer (Long Dwell single AI Fill /
  // Fill All) while a fill is in flight. The scheduled auto-sync (runFullSync)
  // and the 5-min live rescan both check ctx.aiFillActive and SKIP while it's
  // set -- because those fire progressive/partial fleet:data REPLACE pushes
  // that momentarily shrink state.fleet.rows and made the Long Dwell grid
  // "zero out" mid-fill. Auto-cleared on a safety timeout so a crashed/abandoned
  // fill can't wedge sync off forever.
  let _aiFillActive = false;
  let _aiFillActiveTimer = null;

  // Safe IPC push helpers — no-op if window is gone
  // auth.propagation (default OFF): when initialised, legacy 'auth:mwinit-status'
  // pushes are demoted to evidence here; null keeps _send identical to _sendRaw.
  let _authPropagation = null;
  function _send(channel, payload) {
    if (channel === 'auth:mwinit-status' && _authPropagation && _authPropagation.interceptLegacy(payload)) return;
    _sendRaw(channel, payload);
  }
  function _sendRaw(channel, payload) {
    try {
      const win = _windowApi && _windowApi.getMainWindow();
      if (win && !win.isDestroyed())
        win.webContents.send(channel, payload);
    } catch (_) {}
    // BUBBLE MIRROR (2026-07-25): the bubble window now runs the exact same
    // renderer (bridge.js + orcha-fab.js) as the main window, so it needs
    // the exact same real-time pushes (fleet:data, fleet:status, etc.) --
    // otherwise its Alerts tab (and anything else keyed off live fleet
    // state) sees a permanently-empty default and never updates. Without
    // this, the bubble was a "mirror" of the UI but silently starved of
    // the data that UI depends on.
    try {
      const bubble = _windowApi && _windowApi.getBubbleWin && _windowApi.getBubbleWin();
      if (bubble && !bubble.isDestroyed())
        bubble.webContents.send(channel, payload);
    } catch (_) {}
  }

  // pushData: guards against out-of-order stale pushes arriving after a fresh one
  let _lastPushTs = 0;
  function _pushData(d) {
    const ts = d && (d.syncedAt || d.aapScrapedAt || d.scrapedAt);
    if (ts) {
      const t = new Date(ts).getTime();
      if (t < _lastPushTs) {
        log.info('pushData skipped — stale (' + (d.count || '?') + ' units, ts=' +
          new Date(t).toISOString().slice(11, 19) + ' < last=' +
          new Date(_lastPushTs).toISOString().slice(11, 19) + ')');
        return;
      }
      _lastPushTs = t;
    }
    // relay-extract §12.5: the renderer gets rows without the fact blocks; every
    // hook below (briefing, awareness, WBR) keeps the full d.
    let _view = d;
    try { _view = require('./repair-intel/wo-facts').rendererView(d); } catch (_) { _view = d; }
    _send('fleet:data',   _view);
    // Run anomaly detection + morning briefing + recommendations on every data push
    // (extracted to src/orcha/briefing.js — Phase 4)
    try {
      const briefing = require('./orcha/briefing');
      const rows = (d && d.rows) || [];
      if (rows.length) briefing.process(rows, _send);
    } catch(e) { /* advisory — don't block data push */ }
    // Context-aware assistant: per-unit change digest + proactive candidates (src/orcha/awareness).
    try { setImmediate(() => { try { require('./orcha/awareness/change-digest').onFleetPush(d); } catch (e) { log.warn('[awareness] digest failed: ' + e.message); } }); } catch (_) {}

    // WBR weekly snapshot capture — record this week's per-site + fleet-total
    // down metrics so the WBR gets a REAL Prior-Week / T6W comparison. Capture
    // ONLY on a full, fresh, non-partial sync (a partial relay/uptake batch has
    // an incomplete row set and must never overwrite the week's truth). The
    // snapshot engine keys by ISO Monday-week and dedupes latest-wins, so this
    // naturally creates the week's entry on the first full sync of the week and
    // refreshes it on later syncs. Best-effort — never blocks the data push.
    try {
      const isPartial = !!(d && d.partial);
      const isCache   = !!(d && (d.usedCache || d.stale));
      const rows = (d && d.rows) || [];
      if (!isPartial && !isCache && d && d.syncedAt && rows.length) {
        require('./orcha/wbr_snapshot').captureSnapshot(rows);
      }
    } catch (e) { /* advisory — never block the data push */ }
  }
  function _pushStatus(s) { _send('fleet:status', s); }
  function _pushError(e)  { _send('fleet:error',  e); }

  // ── Offline mode monitoring ─────────────────────────────────────────────
  const offline = require('./orcha/offline');
  offline.startMonitoring((status) => {
    _send('app:connection-status', { online: status === 'online' });
    if (status === 'online') {
      // Process queued entries with AI rewrite
      // Phase 3: 30s timeout per rewrite — if AI is slow, use raw text and continue
      const relay = require('./orcha/relay');
      offline.processQueue(async (unit, raw) => {
        try {
          const r = await relay.askWithTimeout(
            'Rewrite this fleet timeline entry professionally in 1 sentence (keep date prefix): ' + raw,
            { source: 'offline_rewrite', timeoutMs: 30000, timeoutMessage: 'rewrite timeout' });
          return r || raw;
        }
        catch(e) { return raw; }
      }).then((results) => {
        if (results.length) {
          // BUG FIX: this flush handler wrote straight to notesStore[id].timeline with
          // none of the safeguards that notes:add-timeline / ai:append-timeline have:
          // (1) no manualEntries[] tracking -> the next Orcha deep-scan rescan would
          //     silently overwrite/drop these entries (same class of bug fixed earlier
          //     for the '+' quick-add and chat-add paths);
          // (2) no mirror into fleetData.rows[].repairTimeline -> the detail panel
          //     (which reads unit.repairTimeline, not notesStore directly) would not
          //     show the entry until an unrelated full data refresh happened to touch it;
          // (3) no notes:updated push -> no instant UI refresh;
          // (4) no cleanTimeline() gap-filler pass, unlike every other write path.
          const { cleanTimeline } = require('./ipc/notes');
          const notesStore = store.load('notesStore', {});
          const fd = store.load('fleetData', {});
          const touchedIds = [];
          results.forEach((r) => {
            const u = notesStore[r.equipmentId] || {};
            u.timeline = u.timeline ? u.timeline + '\n' + r.rewritten : r.rewritten;
            if (cleanTimeline) u.timeline = cleanTimeline(u.timeline);
            u.manualEntries = Array.isArray(u.manualEntries) ? u.manualEntries : [];
            u.manualEntries.push(r.rewritten);
            notesStore[r.equipmentId] = u;
            if (fd.rows) {
              const row = fd.rows.find(function (x) { return x.equipmentId === r.equipmentId; });
              if (row) row.repairTimeline = u.timeline;
            }
            touchedIds.push({ unitId: r.equipmentId, timeline: u.timeline });
          });
          store.save('notesStore', notesStore);
          if (fd.rows) store.save('fleetData', fd);
          touchedIds.forEach(function (t) { _send('notes:updated', t); });
          _send('notes:batch-updated', { count: results.length });
        }
      }).catch(() => {});
    }
  });

  // Re-verify the Midway session the moment the internet returns (re-probes the
  // SAME cookies silently; prompts mwinit only on a confirmed-online rejection).
  // This is the counterpart to the offline gates that keep a connectivity blip
  // from being misread as an expired session.
  try { require('./scrapers/auth').startOnlineReauthWatch(); } catch (e) { log.warn('[midway] online-reauth watch start failed: ' + e.message); }
  // Auto-capture a freshly-minted AEA cookie into the app session the INSTANT
  // it lands on disk (e.g. right after the user runs `mwinit -o`). Silent AEA
  // refresh is broken on this box (AEA browser extension StatusCode 7), so AEA
  // only appears via a full OTP mwinit; this makes the app grab it within ~1s
  // and converge to HEALTHY with no 5-min wait.
  try { require('./scrapers/auth').startAeaCookieWatch(); } catch (e) { log.warn('[midway] AEA cookie watch start failed: ' + e.message); }

  // THE AEA KEEP-ALIVE SERVICE (2026-10-19) — always-on owner of AEA freshness.
  // Continuously injects the ACME posture token as the amazon_enterprise_access
  // cookie on a tight, TTL-matched cadence (60s loop + floor + file-watch), so
  // the app ALWAYS has a fresh AEA with no manual steps and no stale windows.
  // This is the real fix for "my app must always have the latest AEA": it does
  // not depend on the broken AEA browser extension or on mwinit.
  try { require('./auth/aea-keepalive-service').start(); } catch (e) { log.warn('[midway] AEA keep-alive service start failed: ' + e.message); }

  // ── Midway auto-refresh — check every 5 minutes, renew 15 min before expiry ──
  const _authModule = require('./scrapers/auth');
  // Recovery DECISIONS route through the ONE supervisor (spec #13). The
  // heartbeat may still do the CHEAP, non-policy keep-alive (silent AEA re-mint
  // + cookie re-inject) itself, but any "the session is expiring/expired, what
  // now?" decision is delegated so it is VERIFIED against the real AAP target
  // and arms bounded auto-retry instead of a one-shot recoverAuth.
  const _authSupervisor = (() => { try { return require('./auth/midway-health-supervisor'); } catch (_) { return null; } })();
  // Phase 9 (auth.singleOwner.aea, default OFF): with the flag on and the AEA
  // keep-alive service running, the keep-alive is the ONE AEA owner and this
  // heartbeat only logs [AEA-DIAG] + hands recovery to the supervisor (no prompt).
  // Flag off (or keep-alive not running) → the legacy AEA block below, unchanged.
  const _hbAea = (() => { try { return require('./auth/heartbeat-aea'); } catch (_) { return null; } })();
  const _keepaliveSvc = (() => { try { return require('./auth/aea-keepalive-service'); } catch (_) { return null; } })();
  const _authCoordFlags = (() => { try { return require('./config/perf-flags').loadAuthCoord(); } catch (_) { return { singleFlight: false, singleOwnerAea: false, singleOwnerReconnect: false }; } })();
  if (require('./auth/auth-report').isEnabled()) {
    // `const _ctx` is declared further down; a transition before that line would hit the TDZ.
    try { _authPropagation = require('./auth/propagation').init({ sendRaw: _sendRaw, getCtx: () => { try { return _ctx; } catch (_) { return null; } } }); }
    catch (e) { log.warn('[auth-propagation] init failed, legacy status path stays active: ' + e.message); _authPropagation = null; }
  }
  let _midwayRefreshTimer = null;
  let _midwayRenewalInFlight = false; // FIX (2026-07-21): see note below
  function _midwayAutoRefresh() {
    _midwayRefreshTimer = setInterval(async () => {
      // FIX (2026-07-21): this 5-min setInterval had no guard against firing
      // again while a PREVIOUS tick's runMwinit() was still pending (i.e.
      // still waiting on the user to complete the terminal prompt). Before
      // 2026-07-14 this never mattered because a logger typo crashed the
      // block before runMwinit() was ever reached, so the timer was
      // effectively a no-op. Once that typo was fixed, this became a real,
      // periodically-firing background task -- and with no lock, any
      // runMwinit() that took longer than 5 minutes to complete (easy, if
      // the user is mid-troubleshooting or just slow to respond to the
      // prompt) got a SECOND overlapping mwinit terminal spawned on top of
      // it on the next tick. Two concurrent mwinit attempts racing for the
      // same Midway session is a direct, confirmed cause of
      // "AEA verification failed: used_too_late" -- one attempt's challenge/
      // certificate timing gets invalidated by the other. This also explains
      // the pileup of multiple stale mwinit processes observed accumulating
      // over hours in the same session (each 5-min tick spawning a new one
      // on top of incomplete previous ones). The guard below simply skips
      // this tick entirely if a renewal is already in progress.
      // VPN keep-alive: if the Cisco tunnel dropped, auto-trigger a reconnect
      // in the BACKGROUND (never blocks). Fast check; ensureVpn has its own
      // lock so overlapping ticks are harmless. This is why "as soon as the
      // app knows Cisco is off, it triggers it" holds continuously, not just
      // at launch.
      try {
        const { checkVpnState, ensureVpn } = require('./utils/vpn');
        const vpn = await checkVpnState();
        if (!vpn.connected && vpn.status !== 'not-installed') {
          log.warn('[vpn] heartbeat: tunnel is ' + vpn.status + ' — auto-triggering reconnect in background');
          ensureVpn(log.info).catch((e) => log.warn('[vpn] heartbeat ensureVpn failed: ' + e.message));
        }
      } catch (e) { log.warn('[vpn] heartbeat check skipped: ' + e.message); }

      if (_midwayRenewalInFlight) {
        log.info('[midway] heartbeat: renewal already in flight, skipping this tick');
        return;
      }
      // OFFLINE GATE (2026-10): skip all auth work while there's no internet.
      // The probes/handshake can only fail against a dead network, and that
      // failure is indistinguishable from a rejected session — which previously
      // forced spurious re-auth prompts on every connectivity blip. "Offline"
      // is raw internet only (net.isOnline); VPN state does NOT count. The
      // reconnect watcher (auth.startOnlineReauthWatch) re-verifies the same
      // session the moment the internet returns, prompting only on a genuine
      // confirmed-online rejection.
      try {
        if (require('./orcha/offline').isOffline()) {
          log.info('[midway] heartbeat: offline — skipping auth check until connection returns');
          return;
        }
      } catch (_) { /* offline module unavailable — proceed as before */ }
      try {
        const state = _authModule.checkMwinit();
        // OBSERVABILITY FIX (2026-07-14): the block below only logs on a state
        // CHANGE (renewing / expired) -- a healthy check with time remaining
        // produces zero log output. That's exactly why the logger.error typo
        // above went undetected for a full day (2026-07-13 to 2026-07-14):
        // silence was indistinguishable from "working fine, nothing due yet."
        // A low-volume heartbeat every 5-min cycle removes that blind spot.
        log.info('[midway] heartbeat: ok=' + state.ok +
          ' expiresInMin=' + state.expiresInMin +
          ' aeaExpiresInMin=' + state.aeaExpiresInMin);
        // Push live session status to renderer so the auth badge updates every tick
        _send('auth:mwinit-status', { ok: state.ok, expiresInMin: state.expiresInMin, aeaExpiresInMin: state.aeaExpiresInMin });

        // ── AEA proactive keep-alive ──────────────────────────────────────────
        // The 20h __Host-session cookie is what expiresInMin tracks, but AAP
        // actually enforces the short-lived amazon_enterprise_access (AEA)
        // token: once it lapses, AAP bounces every request to Midway SSO even
        // though the 20h session is still valid -- the confirmed root cause of
        // the erratic ~2h re-auth churn. Re-injecting the cookie file into the
        // Electron session is cheap and pushes the freshest AEA (as it sits on
        // disk) into every AAP/rescan window BEFORE AAP rejects it. So on every
        // healthy heartbeat, re-inject -- this keeps the session hot without
        // ever prompting the user. Only when the AEA on disk is itself near
        // expiry (and thus re-injection can't save it) do we escalate to a full
        // mwinit ahead of the bounce, so the WebAuthn tap happens proactively
        // instead of mid-task after AAP has already kicked us out.
        const _aeaOwner = (state.ok && _hbAea) ? _hbAea.ownerFor({ singleOwnerAea: _authCoordFlags.singleOwnerAea, keepalive: _keepaliveSvc, log }).owner : 'legacy';
        if (state.ok && _aeaOwner === 'keepalive') {
          try { await _hbAea.runKeepaliveOwned({ state, auth: _authModule, keepalive: _keepaliveSvc, supervisor: _authSupervisor, log }); }
          catch (e) { log.warn('[midway] heartbeat keep-alive-owned AEA step failed: ' + e.message); }
        } else if (state.ok) {
          // FIX (hourly re-auth prompt): the block here used to spawn mwinit
          // ~10min before the short-lived (~1h) AEA token expired. But mwinit is
          // NOT silent — it opens a terminal and requires a WebAuthn/security-key
          // tap. So this proactively prompted the user for auth roughly every
          // hour (on the AEA cadence) even though the real ~20h Midway session
          // was perfectly valid and the app kept working — the exact reported
          // symptom. It also escalated purely off the local AEA timestamp,
          // without ever confirming AAP was actually bouncing a request, so it
          // prompted speculatively even when nothing was broken and regardless
          // of VPN state.
          //
          // Only the CHEAP, SILENT keep-alive re-inject runs now. While the 20h
          // session is valid, AAP re-issues a fresh AEA on its own on the next
          // authenticated request (rescan/sync) — no tap needed. If AEA truly
          // lapses AND AAP actually bounces requests to SSO, the REACTIVE paths
          // (the SSO auth-poll / probe-failure ladder) handle it WHEN IT REALLY
          // HAPPENS. A genuine 20h session expiry is handled by the
          // expiresInMin < 15 branch below (~once/day).
          // Prefer the LIVE AEA expiry from the Electron session cookie store
          // (the truth AAP actually uses) over the disk-file value. The disk
          // file keeps the OLD expired AEA after a silent refresh, so reading
          // disk alone makes AEA look permanently expired and causes needless
          // refreshes every tick. The session value reflects the real, refreshed
          // AEA. Fall back to the disk value if the session read is unavailable.
          let aeaMin = state.aeaExpiresInMin;
          let _liveAeaDiag = null;
          try {
            const liveAea = await _authModule.aeaSessionExpiryMin();
            _liveAeaDiag = liveAea;
            if (liveAea !== null && liveAea !== undefined) aeaMin = liveAea;
          } catch (_) {}
          // TEMP DIAG (AEA): print the live Electron-session AEA state so we can
          // see definitively whether the app's session has the posture cookie.
          // null => the Electron session has NO amazon_enterprise_access cookie
          // (the device posture seam isn't delivering it to the app) => that is
          // exactly why AAP rejects. A number => AEA IS present (look elsewhere).
          log.info('[AEA-DIAG] live session AEA(min)=' + _liveAeaDiag + ' | disk AEA(min)=' + state.aeaExpiresInMin + ' | sessionOk=' + state.ok);
          // AEA (~2-6h) is what AAP actually enforces and expires long before the
          // ~24h session — that is why a single auth wasn't lasting 20h. When
          // AEA is near expiry, SILENTLY re-mint it via the Midway OIDC
          // handshake (no WebAuthn tap) so the session keeps working for its
          // full ~24h life. Otherwise just do the cheap keep-alive re-inject.
          //
          // CRITICAL FIX (2026-10-10): the condition was `aeaMin !== null &&
          // aeaMin < 20`. But checkMwinit() DROPS expired AEA cookies, so once
          // AEA actually lapses, aeaExpiresInMin becomes NULL — which made this
          // branch FALSE and fell through to a cheap re-inject that does NOT
          // re-mint AEA. Result: the instant AEA expired, the app stopped
          // silently refreshing it and just waited for AAP to bounce us into an
          // interactive mwinit — the exact "re-auth every ~2h" loop. Confirmed
          // from the live cookie file: AEA 3.8h lifetime, expired → aeaMin=null
          // → silent refresh never fired. Now: refresh silently when AEA is near
          // expiry OR already expired/missing (null). `null` means "AEA is gone,
          // re-mint it NOW while the 24h session is still valid", not "do
          // nothing". The lookahead is widened so a sleeping/flapping heartbeat
          // can't miss the window.
          const AEA_SILENT_REFRESH_AHEAD_MIN = 45;
          const aeaNeedsRefresh = (aeaMin === null) || (aeaMin < AEA_SILENT_REFRESH_AHEAD_MIN);
          if (aeaNeedsRefresh) {
            try {
              log.info('[midway] AEA ' + (aeaMin === null ? 'expired/missing' : 'near expiry (' + aeaMin + 'min)') + ' — refreshing silently (no prompt)...');
              const r = await _authModule.refreshAeaSilently();
              log.info('[midway] Silent AEA refresh result: ok=' + r.ok + ' refreshed=' + r.refreshed);
            } catch (e) {
              log.warn('[midway] Silent AEA refresh failed: ' + e.message);
            }
          } else {
            try {
              await _authModule.injectCookies();
              log.info('[midway] keep-alive re-inject done (aeaExpiresInMin=' + aeaMin + ') — no prompt');
            } catch (e) {
              log.warn('[midway] keep-alive re-inject skipped: ' + e.message);
            }
          }
        }

        if (state.ok && state.expiresInMin !== null && state.expiresInMin < 15) {
          // The ~24h session cookie itself is about to expire — that genuinely
          // needs a fresh mwinit. Route through the ladder (it'll land on the
          // mwinit rung since the session is near-dead) so offline/VPN are still
          // honored first instead of prompting into a dead network.
          log.info('[midway] Session cookie expires in ' + state.expiresInMin + 'min -- delegating to supervisor');
          _midwayRenewalInFlight = true;
          _send('app:midway-renewing', { expiresIn: state.expiresInMin });
          const res = _authSupervisor && _authSupervisor.ensureHealthyConverging
            ? (await _authSupervisor.ensureHealthyConverging({ reason: 'heartbeat:session-expiring', allowPrompt: true, forceVerify: true }))
            : (_authModule.recoverAuth ? await _authModule.recoverAuth('heartbeat:session-expiring') : { recovered: false });
          const renewed = (res && (res.verified || res.recovered));
          if (renewed) _send('app:midway-renewed', {});
        } else if (!state.ok) {
          // On-disk session genuinely expired. Delegate to the supervisor — it
          // defers silently if offline, never gates on VPN, VERIFIES against the
          // real AAP target, and arms bounded auto-retry; it only prompts mwinit
          // as the true last rung when the session is genuinely dead.
          log.warn('[midway] Session cookie expired -- delegating to supervisor');
          _midwayRenewalInFlight = true;
          _send('app:midway-expired', {});
          const res = _authSupervisor && _authSupervisor.ensureHealthyConverging
            ? (await _authSupervisor.ensureHealthyConverging({ reason: 'heartbeat:session-expired', allowPrompt: true, forceVerify: true }))
            : (_authModule.recoverAuth ? await _authModule.recoverAuth('heartbeat:session-expired') : { recovered: false });
          const renewed = (res && (res.verified || res.recovered));
          if (renewed) _send('app:midway-renewed', {});
        }
      } catch (e) {
        log.error('[midway] Auto-refresh failed: ' + e.message);
      } finally {
        _midwayRenewalInFlight = false;
      }
    }, 5 * 60 * 1000); // Check every 5 minutes
  }
  _midwayAutoRefresh();
  // The ctx object — everything reads/writes through this
  const _ctx = {
    // ── Sync state (get/set so sync engine mutates by assignment) ───────────
    get isSyncing() { return _isSyncing; },
    set isSyncing(v) { _isSyncing = v; },
    get lastData()  { return _lastData; },
    set lastData(v) { _lastData = v; },
    // AI-fill gate — read by runFullSync + triggerLiveRescan to skip while a
    // Long Dwell fill is in flight.
    get aiFillActive() { return _aiFillActive; },

    // ── Window refs (lazy — window module populated below) ──────────────────
    getMainWindow:  () => _windowApi ? _windowApi.getMainWindow()  : null,
    getTray:        () => _windowApi ? _windowApi.getTray()        : null,
    getBubbleWin:   () => _windowApi ? _windowApi.getBubbleWin()   : null,

    // ── Live getter for misc.js which uses ctx.mainWindow directly ──────────
    get mainWindow() { return _windowApi ? _windowApi.getMainWindow() : null; },

    // ── IPC send helpers ────────────────────────────────────────────────────
    pushData:     _pushData,
    pushStatus:   _pushStatus,
    pushError:    _pushError,
    // S7: structured auth-failure channel — carries { code, message } for session errors
    pushAuthFailure: (payload) => _send('fleet:auth-failure', payload),
    send:         _send,

    // Alias expected by IPC handlers
    sendToWindow: _send,

    // ── Bubble ───────────────────────────────────────────────────────────────
    showBubble:  () => { try { _windowApi && _windowApi.showBubble(); } catch (_) {} },
    hideBubble:  () => { try { _windowApi && _windowApi.hideBubble(); } catch (_) {} },
    pushBubbleNotification: (n) => {
      try { _windowApi && _windowApi.pushBubbleNotification(n); } catch (_) {}
    },

    // ── Sync entry points (populated after sync engine is created) ──────────
    runFullSync:   null,   // set below
    startAutoSync: null,   // set below
    triggerRescan: null,   // set below

    // ── Scrapers (injected into sync engine ctx) ─────────────────────────────
    ensureAuthenticated: (...args) => require('./scrapers/auth').ensureAuthenticated(...args),
    scrapeUptake:        (...args) => require('./scrapers/uptake').scrapeUptake(...args),
    scrapeRelay:         (...args) => require('./scrapers/relay').scrapeRelay(...args),
    mergeUptakeIntoRows: (...args) => require('./scrapers/uptake').mergeUptakeIntoRows(...args),
    mergeRelayIntoRows:  (...args) => require('./scrapers/relay').mergeRelayIntoRows(...args),

    // ── Window factory refs (populated after window init) ───────────────────
    createMainWindow: null,  // set below
  };

  // ── 5c. Window manager ────────────────────────────────────────────────────
  const { initWindows } = require('./window');
  const _windowApi = initWindows(_ctx);

  // Back-fill window factory refs on ctx
  _ctx.createMainWindow = _windowApi.createMainWindow;
  _ctx.closeSetupWizard = _windowApi.closeSetupWizard; // BUG FIX (2026-07-22): setup:complete needs this to close the wizard window itself
  _ctx.openZoomMeetingWindow = _windowApi.openZoomMeetingWindow; // FEATURE (2026-07-23): lets ipc/zoom.js open the embedded Zoom meeting window

  // ── 5d. Sync engine ────────────────────────────────────────────────────────
  const { createSyncEngine } = require('./sync');
  const _syncEngine = createSyncEngine(_ctx);

  // Auto-sync timer
  let _syncTimer = null;
  // FEATURE (2026-07-16): "Schedulers – Config → Sync interval (minutes)" in
// Settings previously did nothing at all -- the field/button existed in the
// HTML but nothing ever read it, and the timer below used the hardcoded
// DEFAULTS.SYNC_INTERVAL_MS constant with no override path. This reads
// settings.syncIntervalMinutes fresh from disk every time _startAutoSync()
// runs, falling back to the DEFAULTS constant if unset/invalid. Bounds
// (1-360 min) mirror the validation in the settings:save-sync-interval IPC
// handler in src/ipc/settings.js.
function _getSyncIntervalMs() {
  const s    = store.load('settings', {});
  const mins = Number(s.syncIntervalMinutes);
  if (Number.isFinite(mins) && Number.isInteger(mins) && mins >= 1 && mins <= 360) {
    return mins * 60 * 1000;
  }
  return DEFAULTS.SYNC_INTERVAL_MS;
}
function _startAutoSync() {
    if (_syncTimer) clearInterval(_syncTimer);
    const ms = _getSyncIntervalMs();
    log.info('Auto-sync interval: ' + Math.round(ms / 60000) + ' minutes');
    _syncTimer = setInterval(
      () => {
        // Skip a scheduled sync while a Long Dwell AI Fill is in flight -- its
        // progressive partial:'aap' push would REPLACE state.fleet.rows with an
        // AAP-only set mid-fill and momentarily zero the grid. The fill re-reads
        // fresh relay data per unit anyway; the next scheduled tick will sync.
        if (_aiFillActive) { log.info('[auto-sync] skipped -- AI fill in progress'); return; }
        if (_ctx.runFullSync) _ctx.runFullSync();
      },
      ms
    );
  }
  function _stopAutoSync() {
    if (_syncTimer) { clearInterval(_syncTimer); _syncTimer = null; }
  }

  // Back-fill sync entry points on ctx
  _ctx.runFullSync      = _syncEngine.runFullSync;
  _ctx.startAutoSync    = _startAutoSync;
  _ctx.triggerRescan    = _windowApi.triggerRescan;
  _ctx.reloadSchedulers = (newSlots) => scheduler.reload(newSlots);   // IPC handler calls this after saving slot config
  _ctx.reloadSyncInterval = _startAutoSync;    // settings:save-sync-interval calls this to apply immediately

  // ── 5e. Register all IPC handlers ─────────────────────────────────────────
  // Phase 5 worker supervisor (settings.workers.*, default OFF). Must run
  // before any adopted loop's arm site (the first ones run inside
  // registerAllIPC). Disabled → claim() is always false: legacy timers own.
  try {
    const r = require('./workers/supervisor').init({ notify: (n) => _ctx.pushBubbleNotification(n) });
    if (r.enabled) log.info('[workers] supervisor enabled'); else log.debug('[workers] supervisor disabled (all loops on legacy timers)');
  } catch (e) { log.warn('[workers] init failed (non-fatal, legacy timers keep ownership): ' + e.message); }
  // Phase 8 worker isolation (settings.workers.isolation.*, default OFF; needs
  // the supervisor). Off → creates nothing, spawns nothing, logs nothing.
  try { require('./workers/isolation').init({ notify: (n) => _ctx.pushBubbleNotification(n) }); } catch (e) { log.warn('[workers:isolation] init failed (non-fatal, in-process): ' + e.message); }
  try { require('./jobs').init(); } catch (e) { log.warn('[jobs] init failed (non-fatal, non-durable): ' + e.message); }
  // One-time Contact Book migration (verified backup, legacy profiles, manual locks, vendor-card wipe).
  // Must run before registerAllIPC: that registers the contacts handlers, starts followup_assist and
  // arms loops that all read `contacts`. Synchronous, no Slack/network/window; never blocks startup.
  try {
    const _cm = require('./services/contact-migrations');
    const _cmr = _cm.runContactBookMigration();
    _cm.registerSyncSweep();
    if (_cmr && _cmr.ok === false) log.error('[contact-migration] ' + (_cmr.code || 'FAILED') + ' (will retry next launch)');
  } catch (e) { log.error('[contact-migration] ' + ((e && e.code) || 'FAILED')); }
  const { registerAllIPC } = require('./ipc');
  registerAllIPC(_ctx);
  // Phase 2a read-only telemetry sampler (settings.telemetry.enabled, default ON).
  try {
    const r = require('./telemetry').start();
    log.info('[telemetry] ' + (r.started ? 'sampling started' : 'disabled'));
  } catch (e) { log.warn('[telemetry] start failed (non-fatal): ' + e.message); }

  // AI-FILL GATE IPC: the renderer flips this on/off around a Long Dwell AI
  // Fill (single or Fill All) so scheduled auto-sync + live rescan pause and
  // don't zero the grid mid-fill. Safety timeout auto-clears the flag after
  // 10 min in case a fill is abandoned/crashes, so sync can never be wedged
  // off permanently.
  ipcMain.handle('longdwell:ai-fill-active', (_e, active) => {
    _aiFillActive = !!active;
    if (_aiFillActiveTimer) { clearTimeout(_aiFillActiveTimer); _aiFillActiveTimer = null; }
    if (_aiFillActive) {
      _aiFillActiveTimer = setTimeout(() => {
        _aiFillActive = false;
        log.warn('[ai-fill-gate] auto-cleared after 10min safety timeout');
      }, 10 * 60 * 1000);
    }
    log.info('[ai-fill-gate] aiFillActive = ' + _aiFillActive);
    return { ok: true, aiFillActive: _aiFillActive };
  });

  log.info('IPC handlers registered');

  // ── 5e-ii. Fleet Brain — persistent Orcha connection ───────────────────
  try {
    try { require('./orcha/startup-stagger').markStart(); } catch (_) {}
    const fleetBrain = require('./orcha/fleet-brain');
    fleetBrain.init();
    log.info('Fleet Brain initialized — persistent Orcha session active');
  } catch (e) { log.warn('Fleet Brain init failed (non-fatal):', e.message); }

  // ── 5f. Create main window (triggers AAP startup scrape) ──────────────────
  const { isSetupComplete } = require('../setup/state');
  if (isSetupComplete()) {
    _windowApi.createMainWindow();
    log.info('Main window created');
    // Phase E: background DTNA / Aperia sign-in (hidden windows, a few seconds after this; never awaited).
    try { require('./dtna/auto-auth').start(_ctx); } catch (e) { log.warn('[dtna] auto-auth start failed (non-fatal): ' + (e && e.name)); }
    try { require('./aperia/auto-auth').start(_ctx); } catch (e) { log.warn('[aperia] auto-auth start failed (non-fatal): ' + (e && e.name)); }
    // Tire Alerts on by default once Aperia is connected (unless the user switched them off).
    try { require('./aperia/alerts-auto').start(_ctx); } catch (e) { log.warn('[aperia] alerts-auto start failed (non-fatal): ' + (e && e.name)); }
    // Amazon Quick lane: the only startup warm, 20 s after the main window.
    // warmQuick() is a no-op unless a Quick mode is selected and Quick is enabled.
    { const t = setTimeout(() => { try { require('./orcha/relay').warmQuick(); } catch (_) {} }, 20000); if (t && t.unref) t.unref(); }
  } else {
    log.info('First launch — showing setup wizard');
    _windowApi.showSetupWizard();
    // wizard:complete IPC (in window/index.js) calls createMainWindow internally
  }

  // FEATURE (2026-07-23): starts polling for upcoming Zoom meetings and
  // firing desktop-notification reminders -- no-ops until the user has
  // signed in via "Sign in with Zoom" (see orcha/zoom.js isSignedIn()).
  // Guarded: Zoom wiring in window/index.js is still WIP (no credentials yet
  // to test end-to-end) -- skip silently until that function actually exists.
  if (typeof _windowApi.startZoomReminders === 'function') {
    _windowApi.startZoomReminders();
  }

  // ── ONE-SHOT Asana auth discovery (env-gated: ASANA_DISCOVER=1) ───────────
  // Determines whether app.asana.com's API works on the Midway SSO session
  // cookies alone or needs a captured bearer. Writes asana-discovery.json.
  // Delayed so the main window's ensureAuthenticated/injectCookies has run.
  // Remove once the Asana Midway-session path is built.


  // ── 5g. Create tray ────────────────────────────────────────────────────────
  _windowApi.createTray();
  log.info('Tray created');

  // ── 5h. Scheduler — SP push + email auto-send + missed-slot catch-up ───────
  scheduler.start(_ctx);

  // ── 5i. Sleep resume → catch-up check ─────────────────────────────────────
  powerMonitor.on('resume', () => {
    log.info('System resumed from sleep — checking missed slots (15s delay)');
    setTimeout(() => scheduler.catchUp(), 15000);
  });

  // ── 5i-2. Keep running while the workstation is LOCKED ─────────────────────
  // A powerSaveBlocker('prevent-app-suspension') stops the OS from suspending
  // the app / throttling its timers when the screen locks or the display turns
  // off — so the 5-min fleet sync, the scheduler slots (SP/email/DBR), Slack
  // polling, and the hidden scraper windows keep running while the computer is
  // locked. NOTE: this prevents APP suspension and display-idle throttling; it
  // does NOT stop a full system SLEEP (lid close / power sleep) — on real sleep
  // the whole machine halts and the resume handler above catches up on wake.
  // 'prevent-app-suspension' is deliberately used (not 'prevent-display-sleep')
  // so the monitor can still turn off normally; we only keep the app alive.
  try {
    const { powerSaveBlocker } = require('electron');
    let _psbId = powerSaveBlocker.start('prevent-app-suspension');
    log.info('powerSaveBlocker started (prevent-app-suspension) id=' + _psbId + ' active=' + powerSaveBlocker.isStarted(_psbId));
    _ctx.powerSaveBlockerId = _psbId;
    // ── Keep the DISPLAY awake (hard-on whenever the app runs) ───────────────
    // A SECOND blocker, 'prevent-display-sleep', keeps the monitor lit and
    // resets the OS display-idle timer — so the screen never dims/sleeps and an
    // IDLE-TIMEOUT screen lock never fires while the app is running. This is
    // separate from the 'prevent-app-suspension' blocker above (that one keeps
    // the app's timers alive; this one keeps the screen on). NOTE: this prevents
    // an idle-display lock, but it CANNOT override a corporate GPO inactivity
    // lock (that is an OS security policy no app can suppress). Non-fatal if it
    // can't start.
    let _dispId = powerSaveBlocker.start('prevent-display-sleep');
    log.info('powerSaveBlocker started (prevent-display-sleep) id=' + _dispId + ' active=' + powerSaveBlocker.isStarted(_dispId));
    _ctx.displaySleepBlockerId = _dispId;
    // Belt-and-suspenders: if the OS ever drops a blocker across a
    // suspend/resume cycle, re-arm BOTH on resume so locked operation + the
    // display-on guarantee stay protected for the next lock.
    powerMonitor.on('resume', () => {
      try {
        if (!powerSaveBlocker.isStarted(_psbId)) {
          _psbId = powerSaveBlocker.start('prevent-app-suspension');
          _ctx.powerSaveBlockerId = _psbId;
          log.info('powerSaveBlocker re-armed after resume id=' + _psbId);
        }
        if (!powerSaveBlocker.isStarted(_dispId)) {
          _dispId = powerSaveBlocker.start('prevent-display-sleep');
          _ctx.displaySleepBlockerId = _dispId;
          log.info('display-sleep blocker re-armed after resume id=' + _dispId);
        }
      } catch (e) { log.warn('powerSaveBlocker re-arm failed (non-fatal): ' + e.message); }
    });
  } catch (e) {
    log.warn('powerSaveBlocker start failed (non-fatal): ' + e.message);
  }

  // Lock/unlock visibility (helps diagnose "did it keep working while locked?").
  try {
    powerMonitor.on('lock-screen', () => log.info('Workstation LOCKED — app continues (powerSaveBlocker active)'));
    powerMonitor.on('unlock-screen', () => log.info('Workstation UNLOCKED'));
  } catch (_) { /* lock-screen events are Windows/macOS only */ }

  // ── 5j. Digital FAS coverage profile — derive Zila's domiciles+operators ───
  // (SCAC/carriers) from the authoritative synced fleetData at startup, then on
  // a periodic safety refresh. Sync-complete also refreshes it (see sync/index).
  // Preserves last verified coverage if a refresh is empty/failed. Non-fatal.
  try { require('./orcha/fas/coverage').start(); log.info('FAS coverage profile started'); }
  catch (e) { log.warn('FAS coverage start failed (non-fatal):', e.message); }

  // ── 5k. Dual-instance cluster (active/standby failover) ────────────────────
  // Flag-gated and OFF by default: unless settings.cluster.enabled (or env
  // FLEET_CLUSTER=1) is set, cluster.init() leaves everything in legacy
  // single-host mode (always leader, nothing gated) and start() runs no timers,
  // so this block is a no-op for the normal app. When enabled, this ACTIVE
  // laptop instance joins the shared coordinator (if settings.cluster.coordUrl
  // is set) and runs the lease + sync loops; the leader gate then governs the
  // schedulers / Slack pollers / production side-effects wired in Stages 3–9.
  try {
    const cluster = require('./cluster');
    cluster.init({ mode: 'ACTIVE' });
    if (cluster.isEnabled()) {
      cluster.start();
      log.info('[cluster] dual-instance cluster started (ACTIVE). coordKind=' + cluster.getStatus().coordKind);
    } else {
      log.info('[cluster] dual-instance disabled (legacy single-host)');
    }
  } catch (e) { log.warn('[cluster] init/start failed (non-fatal, staying single-host):', e.message); }

  // ── 5l. Main-process communications poller (Phase 4) ───────────────────────
  // Flag-gated, OFF by default (settings.comms.mainProcessPolling /
  // FLEET_COMMS_POLLING). Runs after 5k so the cluster leader gate is ready.
  // In 'off' start() arms nothing and the renderer keeps polling as today. Any
  // failure forces the poller back to 'off' so renderers resume polling.
  try { require('./slack/poller').start(_ctx); }
  catch (e) {
    log.warn('[SlackPoller] start failed (non-fatal): ' + e.message);
    try { require('./slack/poller').forceOff(e.message, _ctx); } catch (_) {}
  }

  log.info('Bootstrap complete');

  // READ-ONLY timeline freshness audit (dev aid): FLEET_TIMELINE_AUDIT=1.
  // Never writes AAP or app data — only %TEMP%\timeline_audit*.json.
  if (process.env.FLEET_TIMELINE_AUDIT === '1') {
    try { require('./dev/timeline-audit').start({ log }); }
    catch (e) { log.warn('[timeline-audit] could not start: ' + e.message); }
  }
  // DEV-ONLY, READ-ONLY OWA API / windowless probe for Email Triage (dev aid):
  // FLEET_OWA_PROBE_DIR=<dir>. Completely inert unless the env var is set. A few minutes after
  // startup it opens its OWN hidden window on the same session owa_reader uses, runs read-only
  // probes + API-feasibility replay + windowless tiers, writes owa-probe-*.json to the dir and
  // logs `[owa-probe] done`. Read-only by default; never touches the scheduler. The LIVE self-
  // addressed SEND test (3 self-addressed messages: plain text, HTML, HTML+attachments, writing
  // owa-probe-send-*.json and logging `[owa-probe] send done`) runs ONLY if FLEET_OWA_PROBE_SEND=1
  // is ALSO set, and only ever sends to the user's own emailIntelConfig address.
  if (process.env.FLEET_OWA_PROBE_DIR) {
    try { require('./dev/dev-owa-probe').start({ log }); }
    catch (e) { log.warn('[owa-probe] could not start: ' + e.message); }
  }

  // DEV-ONLY, READ-ONLY Zoom portal API / windowless probe (dev aid): FLEET_ZOOM_PROBE_DIR=<dir>.
  // Completely inert unless the env var is set. A few minutes after startup it opens its OWN hidden
  // window on a dedicated persist:fleet-zoom-probe partition seeded read-only with Midway cookies,
  // drives the user's own amazon.zoom.us portal session, runs read-only GET replays + windowless
  // tiers, writes zoom-probe-*.json, and logs `[zoom-probe] done`. Never sends/schedules/deletes.
  if (process.env.FLEET_ZOOM_PROBE_DIR) {
    try { require('./dev/dev-zoom-probe').start({ log }); }
    catch (e) { log.warn('[zoom-probe] could not start: ' + e.message); }
  }

  // DEV-ONLY, READ-ONLY DTNA Service Tracker discovery probe (dev aid): FLEET_DEV_DTNA_PROBE=1.
  // Inert unless set. Runs once after the user's own DTNA sign-in, reads only (get/list/fetch Apex,
  // page DOM), writes <dataDir>/dev/dtna-probe-<date>.json and logs counts. Never posts a comment.
  if (process.env.FLEET_DEV_DTNA_PROBE === '1') {
    try { require('./dev/dev-dtna-probe').start({ log }); }
    catch (e) { log.warn('[dtna-probe] could not start: ' + (e && e.name)); }
  }

  // DEV-ONLY, READ-ONLY Aperia HALO Connect discovery probe (dev aid): FLEET_DEV_APERIA_PROBE=1.
  // Inert unless set. Opens the Aperia sign-in window, runs once after the user's own sign-in: three
  // GETs (shapes/counts), the portal bundle's WS-token call site, the portal's own WebSocket frames
  // (~3 min). Writes <dataDir>/dev/aperia-probe-<date>.json and logs counts. Never writes to Aperia.
  if (process.env.FLEET_DEV_APERIA_PROBE === '1') {
    try { require('./dev/dev-aperia-probe').start({ log }); }
    catch (e) { log.warn('[aperia-probe] could not start: ' + (e && e.name)); }
  }

  // DEV-ONLY Amazon Quick lane live smoke (dev aid): FLEET_DEV_QUICK_SMOKE=1. Inert unless set.
  // Runs testQuick, parallel asks, a long answer and data-lookup prompts; logs outcomes only.
  if (process.env.FLEET_DEV_QUICK_SMOKE === '1') {
    try { require('./dev/dev-quick-smoke').start({ log }); } catch (_) {}
  }

  // One-shot READ-ONLY RCA API self-test (dev aid): FLEET_RCA_SELFTEST=<wrUuid>.
  // GETs the RCA template + that WR's saved responses through the AAP page and
  // logs the outcome. Never submits anything.
  if (process.env.FLEET_RCA_SELFTEST && /^[a-f0-9-]{36}$/i.test(process.env.FLEET_RCA_SELFTEST)) {
    setTimeout(async () => {
      log.info('[rca-selftest] starting for WR ' + process.env.FLEET_RCA_SELFTEST);
      try {
        const rca = require('./rca/client');
        const tpl = await rca.getTemplate({ force: true, wrId: process.env.FLEET_RCA_SELFTEST });
        log.info('[rca-selftest] template OK: ' + tpl.templateId + ' v' + tpl.version + ', ' + tpl.fields.length + ' fields');
        const list = await rca.getResponses(process.env.FLEET_RCA_SELFTEST);
        log.info('[rca-selftest] responses for WR: ' + list.length + (list[0] ? ' keys=' + Object.keys(list[0]).join(',') : ''));
        if (process.env.FLEET_RCA_SELFTEST_DUMP === '1') {
          // Read-only: dump the raw AAP WR detail (+ asset for the first) to %TEMP%.
          // FLEET_RCA_DUMP_IDS=<id,id,...> dumps extra WRs as rca_dump_service_<id8>.json.
          const aapApi = require('./scrapers/aap_api');
          const fs = require('fs'), path = require('path'), os = require('os');
          const svc = await aapApi.getService(process.env.FLEET_RCA_SELFTEST);
          fs.writeFileSync(path.join(os.tmpdir(), 'rca_dump_service.json'), JSON.stringify(svc, null, 1));
          const aaid = svc && (svc.aaid || (svc.workRequest && svc.workRequest.aaid) || (svc.asset && svc.asset.aaid));
          if (aaid) fs.writeFileSync(path.join(os.tmpdir(), 'rca_dump_asset.json'), JSON.stringify(await aapApi.getAsset(aaid), null, 1));
          for (const extra of String(process.env.FLEET_RCA_DUMP_IDS || '').split(',').map((s) => s.trim()).filter((s) => /^[0-9a-f-]{36}$/i.test(s))) {
            try { fs.writeFileSync(path.join(os.tmpdir(), 'rca_dump_service_' + extra.slice(0, 8) + '.json'), JSON.stringify(await aapApi.getService(extra), null, 1)); }
            catch (e) { log.warn('[rca-selftest] dump ' + extra + ' failed: ' + e.message); }
          }
          log.info('[rca-selftest] dumped service' + (aaid ? ' + asset ' + aaid : ' (no aaid found)'));
        }
        if (process.env.FLEET_RCA_SELFTEST_DRAFT === '1') {
          // Read-only: build the autofill draft (AAP GET + AI) and report coverage.
          const engine = require('./store/sqlite_engine');
          const row = engine.prepare('SELECT equipment_id FROM ri_repair_event WHERE source_id = ?').get(process.env.FLEET_RCA_SELFTEST);
          const d = await require('./rca/autofill').buildDraft({ equipmentId: row && row.equipment_id, workOrderId: process.env.FLEET_RCA_SELFTEST, unit: {} });
          const { normalizeResponse } = require('./rca/template');
          const missing = d.ok ? normalizeResponse(d.template, d.values).errors.map((e) => e.field) : [];
          log.info('[rca-selftest] draft ok=' + d.ok + ' unit=' + (row && row.equipment_id) + ' fields=' + Object.keys(d.values || {}).length +
            ' sources=' + JSON.stringify(d.sources || {}) + ' aiError=' + (d.aiError || 'none') + ' stillRequired=' + missing.join(',') +
            ' warnings=' + (d.warnings || []).length + (d.error ? ' error=' + d.error : ''));
          const lockedVals = {};
          (d.locked || []).forEach((k) => { lockedVals[k] = d.values && d.values[k]; });
          log.info('[rca-selftest] AAP prefill (locked): ' + JSON.stringify(lockedVals) + ' workOrders=' + JSON.stringify(d.workOrders) + ' selected=' + d.selectedWorkOrder);
        }
      } catch (e) { log.warn('[rca-selftest] FAILED: ' + ((e && e.code) || '') + ' ' + ((e && e.message) || String(e)) + ' ' + ((e && e.stack) || '').split('\n').slice(0, 3).join(' | ')); }
    }, Number(process.env.FLEET_RCA_SELFTEST_DELAY_MS || 45000));
  }

}).catch((err) => {
  log.error('FATAL: app.whenReady() threw:', err.message, err.stack);
  app.quit();
});
