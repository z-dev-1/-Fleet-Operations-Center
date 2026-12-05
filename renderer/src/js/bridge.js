/**
 * bridge.js -- Typed wrappers around all window.* IPC namespaces
 *
 * This is the ONLY file that touches window.fleet, window.ai, etc.
 * All other modules import from here, keeping the bridge seam clean.
 *
 * Two jobs:
 *   1. init() -- attach IPC push-listeners, forward onto bus + state
 *   2. Export async fns that invoke IPC calls and return results
 */

import bus   from './bus.js';
import { init as initVendorBridge } from './vendor-bridge.js';
import state from './state.js';
import { playSound } from './notif-sounds.js';

// ── IPC listener wiring ────────────────────────────────────────────────────

/** Call once at app startup. Attaches all push-listener subscriptions. */
export function init() {
  // Fleet data pushed from main process.
  //
  // The main process pushes MULTIPLE payloads per sync cycle: progressive
  // partials (partial: 'aap' | 'uptake' | 'relay-batch-N') followed by ONE
  // final full payload (no `partial`). It may also push a cache-backed payload
  // (stale/usedCache) when a live sync can't complete. The status bar must be
  // able to tell these apart, so we forward the full field set into state and
  // maintain the authoritative "last SUCCESSFUL (fresh + complete) sync" here —
  // NOT in the status bar — so there is a single source of truth.
  window.fleet.onData((data) => {
    const prev = state.slice('fleet');

    // ROW-LEVEL MERGE payload (data.partialMerge === true): a targeted update of
    // just a FEW rows (e.g. the single-unit relay:refresh-unit path used by Long
    // Dwell AI Fill). This must NOT replace the whole fleet -- doing so shrank
    // the grid to whatever small set was pushed, which is exactly what "AI Fill
    // All zeroed out my units" was: a per-unit refresh pushing a partial row set
    // that overwrote state.fleet.rows. Instead, overlay the pushed rows onto the
    // existing rows by equipmentId, keep everything else intact, and never let a
    // merge shrink the fleet or end the in-progress/sync state.
    if (data.partialMerge && Array.isArray(data.rows) && data.rows.length) {
      const existing = Array.isArray(prev.rows) ? prev.rows : [];
      if (!existing.length) {
        // Nothing to merge into yet -- ignore the fragment rather than replace
        // the fleet with just a couple rows.
        bus.emit('fleet:data', { ...data, rows: existing });
        return;
      }
      const byId = new Map(existing.map(r => [r.equipmentId, r]));
      for (const upd of data.rows) {
        if (!upd || !upd.equipmentId) continue;
        const cur = byId.get(upd.equipmentId);
        byId.set(upd.equipmentId, cur ? { ...cur, ...upd } : upd);
      }
      const mergedRows = Array.from(byId.values());
      state.update('fleet', {
        rows:  mergedRows,
        count: mergedRows.length,
        seq:   (prev.seq || 0) + 1,
        // Preserve all sync-status fields -- a targeted row merge is NOT a sync.
      });
      bus.emit('fleet:data', { ...data, rows: mergedRows });
      return;
    }

    // SAFETY NET: never let an EMPTY rows payload REPLACE a populated fleet.
    // A 0-row push is almost always a transient/degraded push (e.g. a deep-scan
    // that processed 0 units, or an auth-bounced scrape) -- replacing the grid
    // with [] just zeros it until the next good push. If we already have rows
    // and this payload carries none, ignore it (keep what we have).
    if ((!Array.isArray(data.rows) || data.rows.length === 0) &&
        Array.isArray(prev.rows) && prev.rows.length > 0) {
      // Preserve sync status flags for cache/partial markers, but keep rows.
      bus.emit('fleet:data', { ...data, rows: prev.rows });
      return;
    }

    const isPartial = !!data.partial;
    const isCache   = !!data.usedCache || !!data.stale;

    // A payload counts as a NEW successful sync ONLY when it is the final,
    // full, fresh payload (not partial, not cache/stale) and carries a real
    // syncedAt. Otherwise preserve the previous successful timestamp.
    const isSuccessfulFinal = !isPartial && !isCache && !!data.syncedAt;
    const lastSuccessfulSyncAt = isSuccessfulFinal
      ? data.syncedAt
      : (prev.lastSuccessfulSyncAt || null);

    state.update('fleet', {
      rows:     data.rows  || [],
      count:    data.count || 0,
      syncedAt: data.syncedAt || null,
      stale:    !!data.stale,
      partial:  data.partial || null,
      usedCache: isCache,
      lastSuccessfulSyncAt,
      seq: (prev.seq || 0) + 1,
    });
    // Only a final (non-partial) payload ends the in-progress state; partials
    // keep it "in progress" so nothing claims completion early.
    if (!isPartial) state.update('sync', { inProgress: false });
    bus.emit('fleet:data', data);
  });

  window.fleet.onStatus((msg) => {
    state.update('sync', { lastStatus: msg, lastError: null });
    bus.emit('fleet:status', msg);
  });

  // Fleet data freshness push: { snapshot, evaluation } (main fleet-freshness record)
  if (window.fleet.onFreshness) window.fleet.onFreshness((p) => bus.emit('fleet:freshness', p));

  window.fleet.onError((err) => {
    state.update('sync', { lastError: err });
    bus.emit('fleet:error', err);
  });

  // S7: structured auth-failure — session-expiry codes (RELAY_SESSION_INVALID /
  // MIDWAY_SESSION_INVALID) arrive here for session-expiry handling
  if (window.fleet.onAuthFailure) {
    window.fleet.onAuthFailure((payload) => {
      bus.emit('fleet:auth-failure', payload);
    });
  }

  // Orcha AI progress
  window.ai.onProgress((p) => {
    const prog = state.slice('sync').orcaProgress;
    prog[p.unitId] = { step: p.step, message: p.message };
    state.update('sync', { orcaProgress: prog });
    bus.emit('orcha:progress', p);
  });

  // Daily notes progress
  window.ai.onDailyNotesProgress((p) => {
    const prog = state.slice('sync').dnProgress;
    prog[p.unitId] = { step: p.step, message: p.message };
    state.update('sync', { dnProgress: prog });
    bus.emit('daily-notes:progress', p);
  });

  // SharePoint progress
  window.sp.onProgress((p) => {
    const prog = state.slice('sync').spProgress;
    prog[p.unitId] = { step: p.step, message: p.message };
    state.update('sync', { spProgress: prog });
    bus.emit('sp:progress', p);
  });

  // Auth status pushed from main process
  window.auth.onMwinitStatus((s) => {
    state.update('auth', { midwayOk: s.ok, midwayReason: s.reason || '' });
    bus.emit('auth:mwinit-status', s);
  });

  // auth.propagation: single auth status from the Midway health supervisor.
  // Guarded because dev-mock.js does not define onStatus/statusGet. With the
  // flag off main never pushes auth:status and statusGet returns status:null.
  if (window.auth && window.auth.onStatus) {
    const _applyAuthStatus = (s) => {
      if (!s || typeof s !== 'object') return;
      state.update('auth', { midwayOk: s.ok, midwayReason: s.message || '', status: s });
      bus.emit('auth:status', s);
    };
    window.auth.onStatus(_applyAuthStatus);
    // Pull once (bubble window and late renderer loads miss earlier pushes).
    if (window.auth.statusGet) {
      Promise.resolve()
        .then(() => window.auth.statusGet())
        .then((res) => { if (res && res.enabled && res.status) _applyAuthStatus(res.status); })
        .catch(() => {});
    }
  }

  // Deep-link navigation from tray / bubble
  window.app.onNavigateUnit((unitId) => {
    bus.emit('navigate:unit', unitId);
  });


  // S28: Auto-email trigger from scheduler — fires email compose flow
  if (window.fleet.onAutoEmail) {
    window.fleet.onAutoEmail((payload) => {
      bus.emit('fleet:auto-email', payload);
    });
  }

  // S28-Sprint1: Orcha monitor results — unit health scores
  if (window.fleet.onMonitor) {
    window.fleet.onMonitor((results) => {
      state.update('monitor', results);
      bus.emit('orcha:monitor', results);
    });
  }

  // S28-Sprint1: Orcha anomaly alerts
  if (window.fleet.onAlerts) {
    window.fleet.onAlerts((alertData) => {
      state.update('alerts', alertData);
      bus.emit('orcha:alerts', alertData);
      // Play sound for critical alerts
      if (alertData && alertData.counts && alertData.counts.critical > 0) {
        playSound('alert');
      }
    });
  }

  // Morning briefing — forward the IPC push onto the bus so the sidebar
  // briefing card (nexus-sidebar.js listens on bus 'orcha:morning-briefing')
  // actually receives it. This forwarder was MISSING, which is why the card
  // never populated even though the overlay/FAB (which subscribe to
  // window.fleet.onBriefing directly) did get the data.
  if (window.fleet.onBriefing) {
    window.fleet.onBriefing((briefingData) => {
      state.update('briefing', briefingData);
      bus.emit('orcha:morning-briefing', briefingData);
    });
  }

  // S28-Sprint1: Orcha action recommendations
  if (window.fleet.onRecommendations) {
    window.fleet.onRecommendations((recData) => {
      state.update('recommendations', recData);
      bus.emit('orcha:recommendations', recData);
    });
  }

  // S28-Sprint2: Workflow tracker
  if (window.fleet.onTracker) {
    window.fleet.onTracker((trackerData) => {
      state.update('tracker', trackerData);
      bus.emit('orcha:tracker', trackerData);
    });
  }

  // S28-Sprint2: Auto-prepared drafts
  if (window.fleet.onDrafts) {
    window.fleet.onDrafts((draftData) => {
      bus.emit('orcha:drafts', draftData);
    });
  }

  // S28-Sprint3: System health
  if (window.fleet.onHealth) {
    window.fleet.onHealth((healthData) => {
      state.update('health', healthData);
      bus.emit('orcha:health', healthData);
    });
  }

  // Notes updated (from AI timeline add)
  if (window.fleet.onNotesUpdated) {
    window.fleet.onNotesUpdated((data) => {
      bus.emit('notes:updated', data);
    });
  }

  // WR created from AI chat
  if (window.fleet.onWrCreated) {
    window.fleet.onWrCreated((data) => {
      bus.emit('wr:created', data);
    });
  }

  // Pins updated
  if (window.fleet.onPinsUpdated) {
    window.fleet.onPinsUpdated((pins) => {
      state.update('ui', { pins: pins });
      bus.emit('pins:updated', pins);
    });
  }

  // Email compose from AI
  if (window.fleet.onEmailCompose) {
    window.fleet.onEmailCompose((data) => {
      bus.emit('email:compose', data);
    });
  }

  // Fleet refresh
  if (window.fleet.onFleetRefresh) {
    window.fleet.onFleetRefresh(() => {
      bus.emit('fleet:refresh');
    });
  }

  // Context-aware assistant: proactive notes pushed from the main-process
  // notifier. The notif dropdown renders body via innerHTML, so note text
  // (vendor names, dealer status, timeline comments) is escaped here and the
  // raw text never goes on ui:notif-push.
  function _esc(s) { return String(s == null ? '' : s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
  if (window.assistant) {
    window.assistant.onNotes(p => {
      bus.emit('assistant:notes', p);
      const first = (p && p.notes && p.notes[0]) || {};
      const fas = first.family === 'fas-esc';
      bus.emit('ui:notif-push', {
        icon: fas ? '🚨' : '🤖',
        title: fas ? 'FAS escalation: ' + _esc(first.unit || '')
          : 'Orcha: ' + ((p && p.notes && p.notes.length) || 0) + ' new note(s)',
        body: _esc(String(first.text || '').slice(0, 200)),
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), // display string, like notif-dropdown.js:245
      });
    });
  }



  // S23-8: attach vendor push listeners
  initVendorBridge();

  // ── Global unhandled promise rejection → error toast ───────────────────────
  // Catches any IPC call that throws without a local try/catch.
  window.addEventListener('unhandledrejection', (event) => {
    const msg = event.reason && event.reason.message
      ? event.reason.message
      : String(event.reason || 'Unknown error');
    // Skip noise (ResizeObserver, benign cancellations)
    if (msg.includes('ResizeObserver') || msg.includes('aborted') || msg.includes('cancel')) return;
    console.error('[bridge] Unhandled rejection:', msg);
    bus.emit('ui:toast', { type: 'error', message: msg.slice(0, 120), duration: 4000 });
  });

  // ── Operator derivation: extract operators + domiciles from fleet rows ──
  // Handles 'sp:sync-request' from settings OR auto-fires when fleet data arrives
  function _deriveOperators() {
    const fleetSlice = state.slice('fleet');
    const rows = fleetSlice.rows || [];
    if (!rows.length) return;

    const map = {};
    rows.forEach((r) => {
      const op  = r.operator || r.operatorCode || '';
      const dom = r.domicile || r.domicileCode || r.domicileSite || '';
      if (!op) return;
      if (!map[op]) map[op] = new Set();
      if (dom) map[op].add(dom);
    });

    const operators = Object.keys(map).sort().map((name) => ({
      name,
      domiciles: [...map[name]].sort().map((code) => ({ code })),
    }));

    bus.emit('state:operators', operators);
  }

  bus.on('sp:sync-request', _deriveOperators);
  bus.on('fleet:data', _deriveOperators);

  // Signal renderer ready -- triggers cached-data push from main
  window.fleet.signalReady();


  // Expose bus globally for any components that need event access without import
  window.__fleet_bus = bus;
}

// ── Fleet ──────────────────────────────────────────────────────────────────
export const fleet = {
  requestSync: ()  => window.fleet.requestSync(),
  forceSync:   ()  => window.fleet.forceSync(),
  getVersion:  ()  => window.fleet.getVersion(),
  getFreshness: () => (window.fleet && window.fleet.getFreshness ? window.fleet.getFreshness() : Promise.resolve(null)),
};

// ── Settings ───────────────────────────────────────────────────────────────
export const settings = {
  getAll:         ()       => window.settings.getAll(),
  save:           (k, v)   => window.settings.save(k, v),
  getDomiciles:   ()       => window.settings.getDomiciles(),
  saveDomiciles:  (d)      => window.settings.saveDomiciles(d),
  resetDomiciles: ()       => window.settings.resetDomiciles(),
  getOrchaConfig:    ()       => window.settings.getOrchaConfig(),
  getScheduleSlots:  ()       => window.settings.getScheduleSlots(),
  saveScheduleSlots: (slots)  => window.settings.saveScheduleSlots(slots),
  getSyncInterval:    ()      => window.settings.getSyncInterval(),
  saveSyncInterval:   (m)     => window.settings.saveSyncInterval(m),
};

// ── Notes ──────────────────────────────────────────────────────────────────
export const notes = {
  getUnit:    (id)   => window.notes.getUnit(id),
  getAll:     ()     => window.notes.getAll(),
  saveUnit:   (data) => window.notes.saveUnit(data),
  deleteUnit: (id)   => window.notes.deleteUnit(id),
};

// ── Long Dwell Units (Analytics tab) ───────────────────────────────────────
export const longDwell = {
  getAll:     ()            => window.longDwell.getAll(),
  getUnit:    (id, woKey)   => window.longDwell.getUnit(id, woKey),
  saveUnit:   (data)        => window.longDwell.saveUnit(data),
  deleteUnit: (id, woKey)   => window.longDwell.deleteUnit(id, woKey),
  setAiFillActive: (active) => window.longDwell.setAiFillActive(active),
};

// ── Long Dwell imported CSV (team-shared tracker) ──────────────────────────
export const fasRoster = {
  get:            () => window.fasRoster.get(),
  fetch:          () => window.fasRoster.fetch(),
  clear:          () => window.fasRoster.clear(),
  importContacts: () => window.fasRoster.importContacts(),
  resolve:        (pairs) => window.fasRoster.resolve(pairs),
};

export const longDwellCsv = {
  get:          ()        => window.longDwellCsv.get(),
  import:       (payload) => window.longDwellCsv.import(payload),
  fetchAap:     (opts)    => window.longDwellCsv.fetchAap(opts),
  saveRow:      (payload) => window.longDwellCsv.saveRow(payload),
  clear:        ()        => window.longDwellCsv.clear(),
  getSchedule:  ()        => window.longDwellCsv.getSchedule(),
  saveSchedule: (payload) => window.longDwellCsv.saveSchedule(payload),
  onScheduledFetched: (cb) => window.longDwellCsv.onScheduledFetched(cb),
};

// ── Long Dwell durable AI Fill ─────────────────────────────────────────────
// Missing preload API (older build / dev mock) -> { ok:false, code:'off' },
// which callers treat as "run the legacy loop".
const _ldAiOff = () => Promise.resolve({ ok: false, code: 'off' });
const _ldAi = (name) => (payload) => {
  const api = typeof window !== 'undefined' ? window.longDwellAi : null;
  return api && typeof api[name] === 'function' ? api[name](payload) : _ldAiOff();
};
export const longDwellAi = {
  status:    _ldAi('status'),
  plan:      _ldAi('plan'),
  unitStart: _ldAi('unitStart'),
  commit:    _ldAi('commit'),
  finish:    _ldAi('finish'),
  today:     _ldAi('today'),
};
// ── Long Dwell weekly SharePoint sheet (preview, then write) ───────────────
// Missing preload API or method -> { ok:false, code:'off' } (feature hidden).
const _ldSp = (name) => (payload) => {
  const api = typeof window !== 'undefined' ? window.longDwellSp : null;
  return api && typeof api[name] === 'function' ? api[name](payload) : Promise.resolve({ ok: false, code: 'off' });
};
export const longDwellSp = {
  status:    _ldSp('status'),
  setLink:   _ldSp('setLink'),
  clearLink: _ldSp('clearLink'),
  preview:   _ldSp('preview'),
  write:     _ldSp('write'),
  discard:   _ldSp('discard'),
};

// ── AI / Orcha ─────────────────────────────────────────────────────────────
export const ai = {
  suggest:          (unit)       => window.ai.suggest(unit),
  ask:              (prompt, opts) => window.ai.ask(prompt, opts),
  getKnowledge:     ()           => window.ai.getKnowledge(),
  chat:             (prompt)     => window.ai.chat(prompt),
  verifyLog:        (q)          => window.ai.verifyLog(q),
  deepProcess:      (unitIds)    => window.ai.deepProcess(unitIds),
  recordCorrection: (data)       => window.ai.recordCorrection(data),
  suggestVendor:    (unit)       => window.ai.suggestVendor(unit),
  getCorrections:   (field, lim) => window.ai.getCorrections(field, lim),
  test:             ()           => window.ai.test(),
  runDailyNotes:    (units)      => window.ai.runDailyNotes(units),
  getDailyNotesLog: ()           => window.ai.getDailyNotesLog(),
  // S28-Sprint1: dismiss anomaly alert
  dismissAlert:     (alertId)    => window.ai.dismissAlert(alertId),
  // S28-Sprint3: Orchestrator execution
  execute:          (intent)     => window.ai.execute(intent),
  getExecutionLog:  ()           => window.ai.getExecutionLog(),
  exportExcel:      (data)       => window.ai.exportExcel(data),
  inferRCA:         (text, ctx)  => window.ai.inferRCA(text, ctx),
};

// ── Context-aware assistant ────────────────────────────────────────────────
// Guarded: resolves a benign fallback when the preload bridge is missing
// (e.g. the bubble window or tests), so callers can .then/.catch safely.
export const assistant = {
  setScreenContext: (c)  => window.assistant ? window.assistant.setScreenContext(c) : Promise.resolve({ ok: false }),
  getNotes:         ()   => window.assistant ? window.assistant.getNotes()          : Promise.resolve({ ok: false, notes: [], unseen: 0 }),
  markNotesSeen:    ()   => window.assistant ? window.assistant.markNotesSeen()     : Promise.resolve({ ok: false }),
  dismissNote:      (id) => window.assistant ? window.assistant.dismissNote(id)     : Promise.resolve({ ok: false }),
};



// ── AAP ────────────────────────────────────────────────────────────────────
export const aap = {
  setLifecycle:      (id, url, st, reason) => window.aap.setLifecycle(id, url, st, reason),
  autofill:          (url, payload)        => window.aap.autofill(url, payload),
  stopAutofill:      ()                    => window.aap.stopAutofill(),
  runAdaptive:       (payload)             => window.aap.runAdaptive(payload),
  adaptiveExtract:   (opts)                => window.aap.adaptiveExtract(opts),
  adaptiveScanBatch: (units)               => window.aap.adaptiveScanBatch(units),
  createWR:          (payload, unit)       => window.aap.createWR(payload, unit),
  createWorkOrder:   (payload)             => window.aap.createWorkOrder(payload),
  attachToWR:        (wrId, attachments)   => window.aap.attachToWR(wrId, attachments),
  getLifecycle:      (id, url)             => window.aap.getLifecycle(id, url),
  onWRProgress:      (cb)                  => window.aap.onWRProgress(cb),
  openUrl:           (url, opts)           => window.aap.openUrl(url, opts),
};

// ── Zoom Meetings tab (zoom.enabled, default OFF) ───────────────────────────
// Every call resolves to { ok:false, code:'DISABLED' } when the flag is off,
// or { ok:false, code:'UNAVAILABLE' } if the preload bridge is missing.
const _zm = (fn) => (...a) => (window.zoomMeet ? window.zoomMeet[fn](...a) : Promise.resolve({ ok: false, code: 'UNAVAILABLE' }));
export const zoomMeet = {
  status:        _zm('status'),
  join:          _zm('join'),
  openHome:      _zm('openHome'),
  setBounds:     _zm('setBounds'),
  detach:        _zm('detach'),
  dock:          _zm('dock'),
  leave:         _zm('leave'),
  openInZoomApp: _zm('openInZoomApp'),
  onState:       (cb) => (window.zoomMeet ? window.zoomMeet.onState(cb) : () => {}),
};

// ── WBR weekly snapshot + Prior-Week/T6W comparison (Daily Call) ────────────
export const wbr = {
  capture:    (rows) => window.wbr.capture(rows),
  comparison: (rows) => window.wbr.comparison(rows),
};

// ── Fleet DBR (Daily Call 24-column DBR, built from fleet data) ─────────────
// Guarded like _ldSp: a missing preload API or method resolves
// { ok:false, code:'unavailable' } instead of throwing.
const _fdbr = (name) => (payload) => {
  const api = typeof window !== 'undefined' ? window.fleetDbr : null;
  return api && typeof api[name] === 'function' ? api[name](payload) : Promise.resolve({ ok: false, code: 'unavailable' });
};
export const fleetDbr = {
  status:     _fdbr('status'),
  get:        _fdbr('get'),
  build:      _fdbr('build'),
  draft:      _fdbr('draft'),
  saveEdit:   _fdbr('saveEdit'),
  resetRow:   _fdbr('resetRow'),
  setFasName: _fdbr('setFasName'),
};

// ── Slack ──────────────────────────────────────────────────────────────────
export const slack = {
  send:         (data) => window.slack.send(data),
  checkAuth:    ()     => window.slack.checkAuth(),
  login:        ()     => window.slack.login(),
  read:         (data) => window.slack.read(data),
  readDMs:      ()     => window.slack.readDMs(),
  getChannels:  ()     => window.slack.getChannels(),
  checkLiveAuth: ()    => window.slack.checkLiveAuth(),
  logout:        ()    => window.slack.logout(),
  sendToChannel: (data) => window.slack.sendToChannel(data),
  searchDirectory: (data) => window.slack.searchDirectory(data),
  openConversation: (data) => window.slack.openConversation(data),
  onIncoming:   (cb)   => window.slack.onIncoming(cb),
  // -- Partner Auto-Reply engine (2026-07-21)
  getChannelWatchConfig:  ()       => window.slack.getChannelWatchConfig(),
  saveChannelWatchConfig: (config) => window.slack.saveChannelWatchConfig(config),
  getOperatorChannels:   ()       => window.slack.getOperatorChannels(),
  saveOperatorChannels:  (config) => window.slack.saveOperatorChannels(config),
  listFleetOperators:    ()       => window.slack.listFleetOperators(),
  getBriefingConfig:     ()       => window.slack.getBriefingConfig(),
  saveBriefingConfig:    (patch)  => window.slack.saveBriefingConfig(patch),
  sendBriefingTest:      (data)   => window.slack.sendBriefingTest(data),
  runBriefingNow:        ()       => window.slack.runBriefingNow(),
  resolveUserName:       (userId) => window.slack.resolveUserName(userId),
  checkChannelMembership: (channelId) => window.slack.checkChannelMembership(channelId),
  pollChannelWatch:       ()       => window.slack.pollChannelWatch(),
  dedupeReplies:          ()       => window.slack.dedupeReplies(),
  getReviewQueue:         ()       => window.slack.getReviewQueue(),
  getReplyLog:            (limit)  => window.slack.getReplyLog(limit),
  updateReviewItem:       (data)   => window.slack.updateReviewItem(data),
  // -- DM Auto-Reply engine (2026-07-23)
  getDMAutoReplyConfig:   ()       => window.slack.getDMAutoReplyConfig(),
  saveDMAutoReplyConfig:  (config) => window.slack.saveDMAutoReplyConfig(config),
  pollDMAutoReply:        ()       => window.slack.pollDMAutoReply(),
  getDMReviewQueue:       ()       => window.slack.getDMReviewQueue(),
  getDMReplyLog:          (limit)  => window.slack.getDMReplyLog(limit),
  updateDMReviewItem:     (data)   => window.slack.updateDMReviewItem(data),
  // -- Main-process comms poller (2026-11-01, Phase 4) — see src/slack/poller.js
  getPollerStatus:        ()       => window.slack.getPollerStatus(),
  onPollResult:           (cb)     => window.slack.onPollResult(cb),
  onPollMode:             (cb)     => window.slack.onPollMode(cb),
  // -- Digital FAS (Stage D)
  fasGetConfig:           ()       => window.slack.fasGetConfig(),
  fasSaveConfig:          (patch)  => window.slack.fasSaveConfig(patch),
  fasGetAudit:            (limit)  => window.slack.fasGetAudit(limit),
  fasGetSenderProfiles:   ()       => window.slack.fasGetSenderProfiles(),
  fasSaveSenderProfile:   (p)      => window.slack.fasSaveSenderProfile(p),
  fasResolveSender:       (id)     => window.slack.fasResolveSender(id),
  fasGetApprovalQueue:    (status) => window.slack.fasGetApprovalQueue(status),
  fasApproveAction:       (id)     => window.slack.fasApproveAction(id),
  fasRejectAction:        (id)     => window.slack.fasRejectAction(id),
  fasGetReplyQueue:       (status) => window.slack.fasGetReplyQueue(status),
  fasApproveReply:        (id)     => window.slack.fasApproveReply(id),
  fasRejectReply:         (id)     => window.slack.fasRejectReply(id),
  fasGetDueFollowups:     ()       => window.slack.fasGetDueFollowups(),
  fasSnoozeFollowup:      (data)   => window.slack.fasSnoozeFollowup(data),
  fasCompleteFollowup:    (data)   => window.slack.fasCompleteFollowup(data),
  fasDismissFollowup:     (caseId) => window.slack.fasDismissFollowup(caseId),
  fasGetActionCatalog:    ()       => window.slack.fasGetActionCatalog(),
  fasGetPlaybook:         ()       => window.slack.fasGetPlaybook(),
  fasGetKnowledgeDrafts:  (status) => window.slack.fasGetKnowledgeDrafts(status),
  fasApproveKnowledgeDraft:(data)  => window.slack.fasApproveKnowledgeDraft(data),
  fasRejectKnowledgeDraft:(id)     => window.slack.fasRejectKnowledgeDraft(id),
  // Phase 3/5 settings surfaces.
  fasGetChannels:         ()       => window.slack.fasGetChannels(),
  fasSaveChannel:         (rec)    => window.slack.fasSaveChannel(rec),
  fasClassifyChannel:     (name)   => window.slack.fasClassifyChannel(name),
  fasGetIdentityChangelog:(limit)  => window.slack.fasGetIdentityChangelog(limit),
  fasGetIdentityMappings: ()       => window.slack.fasGetIdentityMappings(),
  fasSaveIdentityMappings:(maps)   => window.slack.fasSaveIdentityMappings(maps),
  fasSyncSender:          (id)     => window.slack.fasSyncSender(id),
};

// ── SharePoint ─────────────────────────────────────────────────────────────
export const sp = {
  push:           (units)   => window.sp.push(units),
  pushDomicile:   (payload) => window.sp.pushDomicile(payload),
  onProgress:     (cb)      => window.sp.onProgress(cb),
  getConfig:      ()        => window.sp.getConfig(),
  saveConfig:     (data)    => window.sp.saveConfig(data),
  getLists:       (siteUrl) => window.sp.getLists(siteUrl),
  discoverSheets: (url)     => window.sp.discoverSheets(url),
  transportStatus: (opts)   => window.sp.transportStatus(opts),
  setTransport:   (value)   => window.sp.setTransport(value),
  approveGraspWrites: (opts) => window.sp.approveGraspWrites(opts),
};

// ── Auth ───────────────────────────────────────────────────────────────────
export const auth = {
  runMwinit:   () => window.auth.runMwinit(),
  checkMidway: () => window.auth.checkMidway(),
  // Auth health supervisor (Phase E).
  healthGet:       () => window.auth.healthGet(),
  healthRetry:     () => window.auth.healthRetry(),
  healthRunMwinit: () => window.auth.healthRunMwinit(),
  // auth.propagation single status pull ({ ok, enabled, status }).
  statusGet:       () => (window.auth.statusGet ? window.auth.statusGet() : Promise.resolve({ ok: true, enabled: false, status: null })),
};

// ── Email ──────────────────────────────────────────────────────────────────
export const email = {
  send:         (opts)    => window.email.send(opts),
  getConfig:    ()        => window.email.getConfig(),
  saveConfig:   (config)  => window.email.saveConfig(config),
  preview:      (opts)    => window.email.preview(opts),
  compose:      (payload) => window.email.compose(payload),
  saveOpEmails: (data)    => window.email.saveOpEmails(data),
  loadOpEmails: ()        => window.email.loadOpEmails(),
  getTestMode:  ()        => window.email.getTestMode(),
  setTestMode:  (enabled) => window.email.setTestMode(enabled),
};

// ── Geofence ───────────────────────────────────────────────────────────────
export const geofence = {
  scrape:   () => window.geofence.scrape(),
  getCache: () => window.geofence.getCache(),
};

// ── Credentials ────────────────────────────────────────────────────────────
export const credentials = {
  set:    (key, val) => window.credentials.set(key, val),
  has:    (key)      => window.credentials.has(key),
  delete: (key)      => window.credentials.delete(key),
  list:   ()         => window.credentials.list(),
  testLogin: (vendorId) => window.credentials.testLogin(vendorId),
  warmVendor: (vendorId, targetUrl) => window.credentials.warmVendor(vendorId, targetUrl),
};


// ── Files / shell ──────────────────────────────────────────────────────────
export const files = {
  openUptakeScreenshot: (p) => window.files.openUptakeScreenshot(p),
  getLatestScreenshot:  ()  => window.files.getLatestScreenshot(),
  readAsDataUrl:        (p) => window.files.readAsDataUrl(p),
  openExternal:         (u) => window.files.openExternal(u),
  openRelayUrl:         (u) => window.files.openRelayUrl(u),
};

// ── App / window ───────────────────────────────────────────────────────────
export const app = {
  windowAction: (action)      => window.app.windowAction(action),
  notify:       (title, body) => window.app.notify(title, body),
  platform:     window.app.platform,
};

// ── Asana ──────────────────────────────────────────────────────────────────
export const asana = {
  checkAuth:      ()                 => window.asana.checkAuth(),
  getConfig:      ()                 => window.asana.getConfig(),
  saveConfig:     (cfg)              => window.asana.saveConfig(cfg),
  getMe:          ()                 => window.asana.getMe(),
  getWorkspaces:  ()                 => window.asana.getWorkspaces(),
  getProjects:    (wsGid, opts)      => window.asana.getProjects(wsGid, opts),
  getSections:    (projGid)          => window.asana.getSections(projGid),
  getTasks:       (projGid, opts)    => window.asana.getTasks(projGid, opts),
  getTask:        (taskGid)          => window.asana.getTask(taskGid),
  getTaskStories: (taskGid)          => window.asana.getTaskStories(taskGid),
  searchTasks:    (wsGid, q)         => window.asana.searchTasks(wsGid, q),
  createTask:     (projGid, data)    => window.asana.createTask(projGid, data),
  updateTask:     (taskGid, upd)     => window.asana.updateTask(taskGid, upd),
  addComment:     (taskGid, text)    => window.asana.addComment(taskGid, text),
  moveTask:       (taskGid, sectGid) => window.asana.moveTask(taskGid, sectGid),
  linkUnit:       (unitId, taskId)   => window.asana.linkUnit(unitId, taskId),
  // Midway-SSO one-time interactive sign-in
  signIn:         ()              => window.asana.signIn(),
  // Multi-user PAT manager
  listUsers:      ()              => window.asana.listUsers(),
  setupUser:      (alias, pat)    => window.asana.setupUser(alias, pat),
  switchUser:     (alias)         => window.asana.switchUser(alias),
  removeUser:     (alias)         => window.asana.removeUser(alias),
  // Workflow helpers
  getMyTasks:     (opts)          => window.asana.getMyTasks(opts),
  getTodaysTasks: ()              => window.asana.getTodaysTasks(),
  completeTask:   (gid)           => window.asana.completeTask(gid),
  reopenTask:     (gid)           => window.asana.reopenTask(gid),
  createMyTask:   (name, opts)    => window.asana.createMyTask(name, opts),
  openInApp:      (url)           => window.asana.openInApp(url),
  emailScopes:    ()              => window.asana.emailScopes(),
  emailBuild:     (opts)          => window.asana.emailBuild(opts),
  emailCopy:      (id, mode)      => window.asana.emailCopy(id, mode),
  emailSave:      (id)            => window.asana.emailSave(id),
  emailStartDrag: (id, kind)      => window.asana.emailStartDrag(id, kind),
  embedBounds:    (rect)          => window.asana.embedBounds(rect),
  embedNav:       (action)        => window.asana.embedNav(action),
  emailRender:    (opts)          => window.asana.emailRender(opts),
  emailImage:     (id)            => window.asana.emailImage(id),
  emailCopyImage: (id)            => window.asana.emailCopyImage(id),
  completeDaily:  (name, comment) => window.asana.completeDaily(name, comment),
  batchComplete:  (names)         => window.asana.batchComplete(names),
  createEscalation:(opts)         => window.asana.createEscalation(opts),
  dailySummary:   ()              => window.asana.dailySummary(),
  // Attachments
  getAttachments: (gid)           => window.asana.getAttachments(gid),
  uploadFile:     (gid, p)        => window.asana.uploadFile(gid, p),
  linkExternal:   (gid, url, name)=> window.asana.linkExternal(gid, url, name),
};

// Microsoft Graph mail was removed (2026-09-02). Email uses SMTP/OWA only.

// ── Vendor (Dealer Work Order Engine) ──
export { vendor, getPortalUrl } from './vendor-bridge.js';

// ── Partner portal ─────────────────────────────────────────────────────────
export const partner = {
  getQR:        ()           => window.partner.getQR(),
  getQueue:     ()           => window.partner.getQueue(),
  updateJob:    (id, update) => window.partner.updateJob(id, update),
  onNewRequest: (cb)         => window.partner.onNewRequest(cb),
};

// ── Relay cache (S28: now properly exposed via preload window.relay) ──────────
export const relay = {
  getCache: () => {
    if (window.relay && typeof window.relay.getCache === 'function') {
      return window.relay.getCache();
    }
    return Promise.resolve({});
  },
  getUnitCache: (equipmentId) => {
    if (window.relay && typeof window.relay.getUnitCache === 'function') {
      return window.relay.getUnitCache(equipmentId);
    }
    // Fallback: derive from full cache
    return (window.relay && typeof window.relay.getCache === 'function')
      ? window.relay.getCache().then(cache => cache[equipmentId] || { workOrders: [] })
      : Promise.resolve({ workOrders: [] });
  },
  // Live re-scrape of ONE unit's Relay data (freshness refresh before AI Fill).
  refreshUnit: (equipmentId) => {
    if (window.relay && typeof window.relay.refreshUnit === 'function') {
      return window.relay.refreshUnit(equipmentId);
    }
    return Promise.resolve({ ok: false, unit: null });
  },
};

// -- Daily Tasks / Action Board (2026-10) -- replaces Workflow Intelligence --
export const dailyTasks = {
  list:      ()      => window.dailyTasks.list(),
  addManual: (data)  => window.dailyTasks.addManual(data),
  update:    (data)  => window.dailyTasks.update(data),
  remove:    (id)    => window.dailyTasks.remove(id),
  generate:  ()      => window.dailyTasks.generate(),
  getActionConfig: ()       => window.dailyTasks.getActionConfig(),
  setActionConfig: (patch)  => window.dailyTasks.setActionConfig(patch),
  executeAction:   (taskId) => window.dailyTasks.executeAction(taskId),
};
// -- Zoom AI studio hub (flags zoom.*, default OFF). Every method takes ONE payload object. --
// A missing window.zoomHub (old preload) resolves {ok:false, code:'UNAVAILABLE'}; on* return a no-op unsubscribe.
const _zh = (name) => (payload) => (window.zoomHub ? window.zoomHub[name](payload) : Promise.resolve({ ok: false, code: 'UNAVAILABLE' }));
export const zoomHub = {
  flags:            _zh('flags'),
  status:           _zh('status'),
  connect:          _zh('connect'),
  listMeetings:     _zh('listMeetings'),
  getMeeting:       _zh('getMeeting'),
  join:             _zh('join'),
  listRecordings:   _zh('listRecordings'),
  recordingInfo:    _zh('recordingInfo'),
  getTranscript:    _zh('getTranscript'),
  importTranscript: _zh('importTranscript'),
  summarize:        _zh('summarize'),
  aiConsent:        _zh('aiConsent'),
  getSummary:       _zh('getSummary'),
  linkTargets:      _zh('linkTargets'),
  link:             _zh('link'),
  unlink:           _zh('unlink'),
  links:            _zh('links'),
  writeOpen:        _zh('writeOpen'),
  mediaStatus:      _zh('mediaStatus'),
  openPrivacy:      _zh('openPrivacy'),
  presetsList:      _zh('presetsList'),
  presetSave:       _zh('presetSave'),
  presetRename:     _zh('presetRename'),
  presetDelete:     _zh('presetDelete'),
  presetSelect:     _zh('presetSelect'),
  libraryList:      _zh('libraryList'),
  libraryImport:    _zh('libraryImport'),
  libraryRead:      _zh('libraryRead'),
  libraryRename:    _zh('libraryRename'),
  libraryDelete:    _zh('libraryDelete'),
  launcherGet:      _zh('launcherGet'),
  launcherPick:     _zh('launcherPick'),
  launcherRun:      _zh('launcherRun'),
  obsStatus:        _zh('obsStatus'),
  obsConfigSet:     _zh('obsConfigSet'),
  obsConnect:       _zh('obsConnect'),
  obsDisconnect:    _zh('obsDisconnect'),
  obsStart:         _zh('obsStart'),
  obsStop:          _zh('obsStop'),
  obsLaunch:        _zh('obsLaunch'),
  onAuthChanged:     (cb) => (window.zoomHub ? window.zoomHub.onAuthChanged(cb) : () => {}),
  onSummaryProgress: (cb) => (window.zoomHub ? window.zoomHub.onSummaryProgress(cb) : () => {}),
  onObsState:        (cb) => (window.zoomHub ? window.zoomHub.onObsState(cb) : () => {}),
};
