/**
 * preload.js — Context Bridge for Fleet Operations App v3.0.0
 *
 * Exposes a clean, typed API surface to the renderer process.
 * NEVER expose ipcRenderer directly — always wrap in named functions.
 * NEVER expose Node.js APIs directly.
 *
 * Bridge namespaces:
 *   window.fleet        — Fleet data, sync, status
 *   window.notes        — Unit notes (save/load)
 *   window.ai           — Orcha AI features
 *   window.slack        — Slack messaging
 *   window.sp           — SharePoint push
 *   window.auth         — Midway auth
 *   window.aap          — AAP scraper actions
 *   window.email        — Email sending
 *   window.partner      — Partner portal
 *   window.settings     — User settings
 *   window.credentials  — Secure credential UI
 *   window.app          — App / window controls
 *   window.setup        — Setup wizard
 *   window.asana        — Asana integration
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// ── Helper: one-way listener (returns cleanup function) ─────────────────────
function on(channel, cb) {
  const handler = (_e, ...args) => { try { cb(...args); } catch(e) { console.warn("[preload] err:", channel, e.message); } };
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

// ── Helper: fault-tolerant bridge binding ───────────────────────────────────
// RELIABILITY FIX: this same preload is injected into BOTH the AAP scrape page
// (a corp web page that defines its OWN `window.aap` global) AND the app UI —
// the app reuses one BrowserWindow and navigates it from AAP to the local app
// page (see src/window/index.js). On the AAP page, binding 'aap' via
// contextBridge.exposeInMainWorld THROWS "Cannot bind an API on top of an
// existing property on the window object", and because that throw was
// unguarded it aborted the ENTIRE preload — so on the app UI every bridge
// (window.credentials, window.scheduler, window.fleet, ...) went missing and
// the renderer crashed with "Cannot read properties of undefined". Wrapping each
// binding so a single collision is logged and skipped keeps all the OTHER
// bridges intact. Safe because the AAP page never uses our bridges anyway.
function expose(name, api) {
  try {
    contextBridge.exposeInMainWorld(name, api);
  } catch (e) {
    // Expected on the AAP corp page for 'aap'; harmless there. Any other
    // collision is logged but never allowed to break the remaining bridges.
    console.warn('[preload] skipped bridge "' + name + '": ' + e.message);
  }
}
// ── Fleet data ────────────────────────────────────────────────────────────────
expose('fleet', {
  onData:       (cb) => on('fleet:data', cb),
  onStatus:     (cb) => on('fleet:status', cb),
  onError:      (cb) => on('fleet:error', cb),
  // S7: structured auth-failure payload { code, message } for session-expiry errors
  onAuthFailure:(cb) => on('fleet:auth-failure', cb),
  // S28: auto-email trigger from scheduler
  onAutoEmail:  (cb) => on('fleet:auto-email', cb),
  // S28-Sprint1: Orcha unit health monitor results
  onMonitor:    (cb) => on('orcha:monitor', cb),
  // S28-Sprint1: Orcha anomaly alerts
  onAlerts:     (cb) => on('orcha:alerts', cb),
  minimize:     () => ipcRenderer.send('win:minimize'),
  maximize:     () => ipcRenderer.send('win:maximize'),
  closeWindow:  () => ipcRenderer.send('win:close'),
  isMaximized:  () => ipcRenderer.invoke('win:is-maximized'),
  onWindowStateChanged: (cb) => on('win:state-changed', cb),
  onBriefing:   (cb) => on('orcha:morning-briefing', cb),
  onConnectionStatus: (cb) => on('app:connection-status', cb),
  onMidwayStatus: (cb) => { const offs = [on('app:midway-renewing', (d) => cb({...d, status:'renewing'})), on('app:midway-renewed', (d) => cb({...d, status:'renewed'})), on('app:midway-expired', (d) => cb({...d, status:'expired'}))]; return () => offs.forEach((off) => off()); },
  queueOffline: (uid, text) => ipcRenderer.invoke('offline:queue', uid, text),
  getOfflineCount: () => ipcRenderer.invoke('offline:count'),
  repairHistory: (uid) => ipcRenderer.invoke('fleet:repair-history', uid),
  breakdownHistory: (uid, row) => ipcRenderer.invoke('breakdown-history:get', uid, row),
  refreshBriefing: () => ipcRenderer.invoke('briefing:refresh'),
  addTimeline:    (unitId, entry) => ipcRenderer.invoke('notes:add-timeline', unitId, entry),
  hideTimeline:   (unitId, entry) => ipcRenderer.invoke('notes:hide-timeline-entry', unitId, entry),
  editTimeline:   (unitId, oldEntry, newEntry) => ipcRenderer.invoke('notes:edit-timeline-entry', unitId, oldEntry, newEntry),
  rtGet:          (unitId, opts) => ipcRenderer.invoke('repair-timeline:get', unitId, opts),
  rtEpisodes:     (unitId) => ipcRenderer.invoke('repair-timeline:episodes', unitId),
  rtHideEvent:    (unitId, eventId) => ipcRenderer.invoke('repair-timeline:hide-event', unitId, eventId),
  rtEditEvent:    (unitId, eventId, text) => ipcRenderer.invoke('repair-timeline:edit-event', unitId, eventId, text),
  rtNoteManual:   (unitId, entryText) => ipcRenderer.invoke('repair-timeline:note-manual', unitId, entryText),
  onNotesUpdated: (cb) => on('notes:updated', cb),
  onWrCreated:  (cb) => on('wr:created', cb),
  onPinsUpdated:(cb) => on('pins:updated', cb),
  onEmailCompose:(cb) => on('email:compose', cb),
  onFleetRefresh:(cb) => on('fleet:refresh', cb),
  // S28-Sprint1: Orcha action recommendations
  onRecommendations: (cb) => on('orcha:recommendations', cb),
  // S28-Sprint2: Workflow tracker results
  onTracker:         (cb) => on('orcha:tracker', cb),
  // S28-Sprint2: Auto-prepared drafts
  onDrafts:          (cb) => on('orcha:drafts', cb),
  // S28-Sprint3: System health
  onHealth:          (cb) => on('orcha:health', cb),
  signalReady:  ()  => ipcRenderer.send('renderer:ready'),
  requestSync:  ()  => ipcRenderer.send('fleet:request-sync'),
  forceSync:    ()  => ipcRenderer.invoke('fleet:force-scan'),
  getVersion:   ()  => ipcRenderer.invoke('app:version'),
  // Fleet data freshness (last successful build): pull + push { snapshot, evaluation }
  getFreshness: () => ipcRenderer.invoke('fleet:get-freshness'),
  onFreshness:  (cb) => on('fleet:freshness', cb),
});


// ── Settings & Domiciles ───────────────────────────────────────────────────
expose('settings', {
  getDomiciles:  ()        => ipcRenderer.invoke('settings:get-domiciles'),
  saveDomiciles: (d)       => ipcRenderer.invoke('settings:save-domiciles', d),
  resetDomiciles:()        => ipcRenderer.invoke('settings:reset-domiciles'),
  getAll:        ()        => ipcRenderer.invoke('settings:get-all'),
  save:          (key, val)=> ipcRenderer.invoke('settings:save', key, val),
  getOperators:  ()        => ipcRenderer.invoke('settings:get-operators'),
  saveOperators: (ops)     => ipcRenderer.invoke('settings:save-operators', ops),
  getOrchaConfig:    ()        => ipcRenderer.invoke('orcha:get-config'),
  listOrchaAgents:   (opts)    => ipcRenderer.invoke('orcha:list-agents', opts),
  detectClaudeModel: ()        => ipcRenderer.invoke('claude:detect-model'),
  // Instance Management (dual-instance cluster) — Stage 7
  clusterGetDashboard:  ()      => ipcRenderer.invoke('cluster:get-dashboard'),
  clusterSetAutoFailover: (on)  => ipcRenderer.invoke('cluster:set-auto-failover', on),
  clusterHandoff:       ()      => ipcRenderer.invoke('cluster:handoff'),
  clusterSetMode:       (mode)  => ipcRenderer.invoke('cluster:set-mode', mode),
  clusterReconcile:     ()      => ipcRenderer.invoke('cluster:reconcile'),
  getScheduleSlots:  ()        => ipcRenderer.invoke('settings:get-schedule-slots'),
  saveScheduleSlots: (slots)   => ipcRenderer.invoke('settings:save-schedule-slots', slots),
  getSyncInterval:   ()        => ipcRenderer.invoke('settings:get-sync-interval'),
  saveSyncInterval:  (minutes) => ipcRenderer.invoke('settings:save-sync-interval', minutes),
});

// ── Notes ─────────────────────────────────────────────────────────────────────
expose('notes', {
  getUnit:   (id)     => ipcRenderer.invoke('notes:get-unit', id),
  getAll:    ()       => ipcRenderer.invoke('notes:get-all'),
  saveUnit:  (data)   => ipcRenderer.invoke('notes:save-unit', data),
  deleteUnit:(id)     => ipcRenderer.invoke('notes:delete-unit', id),
});

// ── OWA Inbox Triage (overlay) ──────────────────────────────────────────────
expose('emailTriage', {
  getConfig:    ()               => ipcRenderer.invoke('emailTriage:get-config'),
  setConfig:    (patch)          => ipcRenderer.invoke('emailTriage:set-config', patch),
  getResults:   ()               => ipcRenderer.invoke('emailTriage:get-results'),
  run:          (opts)           => ipcRenderer.invoke('emailTriage:run', opts),
  probe:        ()               => ipcRenderer.invoke('emailTriage:probe'),
  draftReply:   (id, guidance, opts) => ipcRenderer.invoke('emailTriage:draft-reply', id, guidance, opts),
  sendReply:    (id, bodyText)   => ipcRenderer.invoke('emailTriage:send-reply', id, bodyText),
  dismissReply: (id)             => ipcRenderer.invoke('emailTriage:dismiss-reply', id),
  deleteEmail:  (id)             => ipcRenderer.invoke('emailTriage:delete', id),
  keepEmail:    (id)             => ipcRenderer.invoke('emailTriage:keep', id),
  deleteSuggested: ()            => ipcRenderer.invoke('emailTriage:delete-suggested'),
  draftReadyDm: (id, unit)       => ipcRenderer.invoke('emailTriage:draft-ready-dm', id, unit),
  sendReadyDm:  (id, unit, msg)  => ipcRenderer.invoke('emailTriage:send-ready-dm', id, unit, msg),
  onUpdated:    (cb)             => on('emailTriage:updated', cb),
});

// ── Email Triage Intelligence (default OFF; every channel is inert unless its flag is effective) ──
expose('emailIntel', {
  status:           ()                  => ipcRenderer.invoke('emailIntel:status'),
  scan:             (opts)              => ipcRenderer.invoke('emailIntel:scan', opts),
  getConfig:        ()                  => ipcRenderer.invoke('emailIntel:get-config'),
  setConfig:        (patch)             => ipcRenderer.invoke('emailIntel:set-config', patch),
  getActions:       (opts)              => ipcRenderer.invoke('emailIntel:get-actions', opts),
  actionUpdate:     (payload)           => ipcRenderer.invoke('emailIntel:action-update', payload),
  getStaged:        (opts)              => ipcRenderer.invoke('emailIntel:get-staged', opts),
  prepareAction:    (kind, payload)     => ipcRenderer.invoke('emailIntel:prepare-action', kind, payload),
  confirmAction:    (token)             => ipcRenderer.invoke('emailIntel:confirm-action', token),
  draftThreadReply: (payload)           => ipcRenderer.invoke('emailIntel:draft-thread-reply', payload),
  resolveReplyRecipients: (payload)     => ipcRenderer.invoke('emailIntel:resolve-reply-recipients', payload),
  getSendAttempts:  (conversationKey)   => ipcRenderer.invoke('emailIntel:get-send-attempts', conversationKey),
  reconcileSend:    (attemptId)         => ipcRenderer.invoke('emailIntel:reconcile-send', attemptId),
  domProbe:         (opts)              => ipcRenderer.invoke('emailIntel:dom-probe', opts),
  probeLane:        ()                  => ipcRenderer.invoke('emailIntel:probe-lane'),
  setTzVerified:    (payload)           => ipcRenderer.invoke('emailIntel:set-tz-verified', payload),
  ackVisionNotice:  (payload)           => ipcRenderer.invoke('emailIntel:ack-vision-notice', payload),
  onUpdated:        (cb)                => on('emailIntel:updated', cb),
});

// ── Relay ↔ Offsite reconcile ───────────────────────────────────────────────
expose('relayReconcile', {
  getConfig:  ()            => ipcRenderer.invoke('relayReconcile:get-config'),
  setConfig:  (patch)       => ipcRenderer.invoke('relayReconcile:set-config', patch),
  getPending: ()            => ipcRenderer.invoke('relayReconcile:get-pending'),
  confirm:    (id)          => ipcRenderer.invoke('relayReconcile:confirm', id),
  dismiss:    (id)          => ipcRenderer.invoke('relayReconcile:dismiss', id),
  runUnit:    (equipmentId) => ipcRenderer.invoke('relayReconcile:run-unit', equipmentId),
  draftForSplit: (equipmentId, side) => ipcRenderer.invoke('relayReconcile:draft-for-split', equipmentId, side),
  onUpdated:  (cb)          => on('relayReconcile:updated', cb),
});

// ── Relay write approval (addComment / WR commits need explicit approval) ──
expose('relayWrites', {
  list:      ()             => ipcRenderer.invoke('relayWrites:list'),
  approve:   (id)           => ipcRenderer.invoke('relayWrites:approve', id),
  reject:    (id)           => ipcRenderer.invoke('relayWrites:reject', id),
  respond:   (id, approved) => ipcRenderer.invoke('relayWrites:respond', id, approved === true),
  onRequest: (cb)           => on('relayWrites:approval-request', cb),
  onUpdated: (cb)           => on('relayWrites:updated', cb),
  addComment: (workRequestId, text, unit, opts) => ipcRenderer.invoke('relay:add-comment', { workRequestId, text, unit, aiDrafted: !!(opts && opts.aiDrafted), visibility: opts && typeof opts.visibility === 'string' ? opts.visibility : undefined }),
  draftComment: (workRequestId, unit) => ipcRenderer.invoke('relay:draft-comment', { workRequestId, unit }),
  escalate:         (p) => ipcRenderer.invoke('relay:escalate', p || {}),
  changeLifecycle:  (p) => ipcRenderer.invoke('relay:change-lifecycle', p || {}),
  lifecycleOptions: (a) => ipcRenderer.invoke('relay:lifecycle-options', a || {}),
  draftAction:      (p) => ipcRenderer.invoke('relay:draft-action', p || {}),
  // Decisiv reply (PACCAR case notes; dealer + Amazon visible). Post is gated in main.
  decisivReplyRoster: (p) => ipcRenderer.invoke('decisiv:reply-roster', p || {}),
  decisivReply:       (p) => ipcRenderer.invoke('decisiv:reply', p || {}),
});

// ── Long Dwell Units (Analytics tab) ──────────────────────────────────────
expose('longDwell', {
  getAll:     ()            => ipcRenderer.invoke('long-dwell:get-all'),
  getUnit:    (id, woKey)   => ipcRenderer.invoke('long-dwell:get-unit', id, woKey),
  saveUnit:   (data)        => ipcRenderer.invoke('long-dwell:save-unit', data),
  deleteUnit: (id, woKey)   => ipcRenderer.invoke('long-dwell:delete-unit', id, woKey),
  // Pause scheduled auto-sync + live rescan while an AI Fill runs (prevents the
  // grid zeroing out mid-fill). Renderer sets true at start, false in finally.
  setAiFillActive: (active) => ipcRenderer.invoke('longdwell:ai-fill-active', !!active),
});

// ── Long Dwell imported CSV (team-shared tracker) ──────────────────────────
expose('longDwellCsv', {
  get:         ()        => ipcRenderer.invoke('long-dwell-csv:get'),
  import:      (payload) => ipcRenderer.invoke('long-dwell-csv:import', payload),
  fetchAap:    (opts)    => ipcRenderer.invoke('long-dwell-csv:fetch-aap', opts),
  saveRow:     (payload) => ipcRenderer.invoke('long-dwell-csv:save-row', payload),
  clear:       ()        => ipcRenderer.invoke('long-dwell-csv:clear'),
  getSchedule: ()        => ipcRenderer.invoke('long-dwell-csv:get-schedule'),
  saveSchedule:(payload) => ipcRenderer.invoke('long-dwell-csv:save-schedule', payload),
  // Main fires this after a SCHEDULED fetch completes so the renderer can
  // refresh the table and (if configured) run AI-fill-all on blank rows.
  onScheduledFetched: (cb) => {
    const h = (_e, data) => { try { cb(data); } catch (_) {} };
    ipcRenderer.on('long-dwell-csv:scheduled-fetched', h);
    return () => ipcRenderer.removeListener('long-dwell-csv:scheduled-fetched', h);
  },
});

// ── Long Dwell durable AI Fill (main arbitrates skip/fill + commits) ──────
// Every call returns { ok:false, code:'off' } unless jobs.longDwellAiFill.durable.
expose('longDwellAi', {
  status:    ()        => ipcRenderer.invoke('long-dwell-ai:status'),
  plan:      (payload) => ipcRenderer.invoke('long-dwell-ai:plan', payload),
  unitStart: (payload) => ipcRenderer.invoke('long-dwell-ai:unit-start', payload),
  commit:    (payload) => ipcRenderer.invoke('long-dwell-ai:commit', payload),
  finish:    (payload) => ipcRenderer.invoke('long-dwell-ai:finish', payload),
  today:     (payload) => ipcRenderer.invoke('long-dwell-ai:today', payload),
});
// ── Long Dwell weekly SharePoint sheet (preview, then write) ──────────────
// Every call except status returns { ok:false, code:'off' } unless longDwell.sharepointWrite.
expose('longDwellSp', {
  status:    ()        => ipcRenderer.invoke('long-dwell-sp:status'),
  setLink:   (payload) => ipcRenderer.invoke('long-dwell-sp:set-link', payload),
  clearLink: ()        => ipcRenderer.invoke('long-dwell-sp:clear-link'),
  preview:   (payload) => ipcRenderer.invoke('long-dwell-sp:preview', payload),
  write:     (payload) => ipcRenderer.invoke('long-dwell-sp:write', payload),
  discard:   (payload) => ipcRenderer.invoke('long-dwell-sp:discard', payload),
});

// ── Baseball Card (AFP FAS performance profile + docx export) ───────────────
expose('baseballCard', {
  get:           ()      => ipcRenderer.invoke('baseball-card:get'),
  save:          (card)  => ipcRenderer.invoke('baseball-card:save', card),
  autofill:      (opts)  => ipcRenderer.invoke('baseball-card:autofill', opts),
  aiField:       (opts)  => ipcRenderer.invoke('baseball-card:ai-field', opts),
  signinAtoZ:    ()      => ipcRenderer.invoke('baseball-card:signin-atoz'),
  fetchPhonetool:(opts)  => ipcRenderer.invoke('baseball-card:fetch-phonetool', opts),
  preview:       (card)  => ipcRenderer.invoke('baseball-card:preview', card),
  export:        (opts)  => ipcRenderer.invoke('baseball-card:export', opts),
});

// ── AAP direct JSON API (Relay Garage / work orders over Midway) ────────────
expose('aapApi', {
  selftest:     ()     => ipcRenderer.invoke('aap-api:selftest'),
  search:       (req)  => ipcRenderer.invoke('aap-api:search', req),
  searchAssets: (req)  => ipcRenderer.invoke('aap-api:search-assets', req),
  service:      (id)   => ipcRenderer.invoke('aap-api:service', { serviceId: id }),
  asset:        (aaid) => ipcRenderer.invoke('aap-api:asset', { aaid }),
  avmCodes:     ()     => ipcRenderer.invoke('aap-api:avm-codes'),
  vendors:      (opts) => ipcRenderer.invoke('aap-api:vendors', { opts }),
  avmTree:      (equipmentType, opts) => ipcRenderer.invoke('aap-api:avm-tree', { equipmentType, opts }),
  vreMatrix:    (unit) => ipcRenderer.invoke('aap-api:vre-matrix', { unit }),
  buildTracker: (opts) => ipcRenderer.invoke('aap-api:build-tracker', opts),
  buildFleet:   (opts) => ipcRenderer.invoke('aap-api:build-fleet', opts),
  refreshUnit:  (unit) => ipcRenderer.invoke('aap-api:refresh-unit', { unit }),
  escalationOptions: (args) => ipcRenderer.invoke('aap-api:escalation-options', typeof args === 'string' ? { fleetId: args } : (args || {})),
  escalationSuggest: (args) => ipcRenderer.invoke('aap-api:escalation-suggest', args || {}),
  updateEscalations: (payload) => ipcRenderer.invoke('aap-api:update-escalations', payload || {}),
  loadLiveFleet: (opts) => ipcRenderer.invoke('fleet:load-via-api', opts),
  getDataSource: ()     => ipcRenderer.invoke('fleet:get-data-source'),
  setDataSource: (source) => ipcRenderer.invoke('fleet:set-data-source', { source }),
  verifyVsStored: (opts) => ipcRenderer.invoke('aap-api:verify-vs-stored', opts),
});

// ── FAS Roster (scraped FAS personnel roster) ───────────────────────────────
expose('fasRoster', {
  get:            () => ipcRenderer.invoke('fas-roster:get'),
  fetch:          () => ipcRenderer.invoke('fas-roster:fetch'),
  clear:          () => ipcRenderer.invoke('fas-roster:clear'),
  importContacts: () => ipcRenderer.invoke('fas-roster:import-contacts'),
  resolve:        (pairs) => ipcRenderer.invoke('fas-roster:resolve', pairs),
});

// ── Pending Estimates (team-wide RG + Decisiv scan, read-only) ──────────────
expose('pendingEst', {
  get:  () => ipcRenderer.invoke('pending-est:get'),
  scan: (opts) => ipcRenderer.invoke('pending-est:scan', opts || {}),
});

// ── DTNA Service Tracker (user-initiated reads; postComment, postChatter and changeStage are the writes,
// always approval-gated; channels says which post channel is available; sessionTime reads the session's
// seconds left on a click) ──
expose('dtna', {
  status:     () => ipcRenderer.invoke('dtna:status'),
  login:      () => ipcRenderer.invoke('dtna:login'),
  pullUnit:   (p) => ipcRenderer.invoke('dtna:pull-unit', p || {}),
  listCases:  (p) => ipcRenderer.invoke('dtna:list-cases', p || {}),
  bulkPull:   (p) => ipcRenderer.invoke('dtna:bulk-pull', p || {}),
  bulkCancel: (p) => ipcRenderer.invoke('dtna:bulk-cancel', p || {}),
  exportBulk: (p) => ipcRenderer.invoke('dtna:export', p || {}),
  draftComment: (p) => ipcRenderer.invoke('dtna:draft-comment', p || {}),
  postComment:  (p) => ipcRenderer.invoke('dtna:post-comment', p || {}),
  postChatter:  (p) => ipcRenderer.invoke('dtna:post-chatter', p || {}),
  channels:     (p) => ipcRenderer.invoke('dtna:channels', p || {}),
  stageOptions: (p) => ipcRenderer.invoke('dtna:stage-options', p || {}),
  changeStage:  (p) => ipcRenderer.invoke('dtna:change-stage', p || {}),
  sessionTime:  () => ipcRenderer.invoke('dtna:session-time'),
  onStatus:   (cb) => on('dtna:status-changed', cb),
  onProgress: (cb) => on('dtna:progress', cb),
});

// ── AI / Orcha ────────────────────────────────────────────────────────────────
expose('ai', {
  suggest:          (unit)        => ipcRenderer.invoke('ai:suggest', unit),
  ask:              (prompt, opts) => ipcRenderer.invoke('ai:ask', prompt, opts || {}),
  queueStatus:      ()            => ipcRenderer.invoke('ai:queue-status'),
  getKnowledge:     ()            => ipcRenderer.invoke('fas-knowledge:get'),
  orchaAction:      (msg)         => ipcRenderer.invoke('ai:orcha-action', msg),
  sendEmail:   (data)   => ipcRenderer.invoke('ai:send-email', data),
  buildReport: (opts)   => ipcRenderer.invoke('ai:build-report', opts),
  confirmSend: (item)  => ipcRenderer.invoke('ai:confirm-send', item),
  chat:             (prompt)      => ipcRenderer.invoke('ai:chat', prompt),
  appendTimeline:   (data)        => ipcRenderer.invoke('ai:append-timeline', data),
  deepProcess:      (unitIds)     => ipcRenderer.invoke('orcha:deep-process', unitIds),
  recordCorrection: (data)        => ipcRenderer.invoke('orcha:record-correction', data),
  suggestVendor:    (unit)        => ipcRenderer.invoke('orcha:suggest-vendor', unit),
  getCorrections:   (field, lim)  => ipcRenderer.invoke('orcha:get-corrections', field, lim),
  test:             ()            => ipcRenderer.invoke('orcha:test'),
  // BUG FIX: orcha:status IPC handler (relay.getStatus() -- cheap, in-memory, no
  // network call) has existed in src/ipc/ai.js all along but was never exposed
  // through the context bridge, so the renderer had no way to call it at all.
  status:           ()            => ipcRenderer.invoke('orcha:status'),
  onProgress:       (cb)          => on('orcha:progress', cb),
  runDailyNotes:    (units)       => ipcRenderer.invoke('daily-notes:run', units),
  getDailyNotesLog: ()            => ipcRenderer.invoke('daily-notes:get-log'),
  onDailyNotesProgress: (cb)      => on('daily-notes:progress', cb),
  openDailyWindows: (opts)         => ipcRenderer.invoke('daily-notes:open-windows', opts),
  saveOrchaConfig:  (config)       => ipcRenderer.invoke('orcha:save-config', config),
  refreshCreds:     ()             => ipcRenderer.invoke('orcha:refresh-creds'),
  // AI Config — preference selector + per-backend settings
  getAIConfig:      ()             => ipcRenderer.invoke('ai:get-ai-config'),
  saveAIConfig:     (cfg)          => ipcRenderer.invoke('ai:save-ai-config', cfg),
  testClaude:       ()             => ipcRenderer.invoke('ai:test-claude'),
  testQuick:        ()             => ipcRenderer.invoke('ai:test-quick'),
  connectQuick:     ()             => ipcRenderer.invoke('ai:quick-connect'),
  forgetQuick:      ()             => ipcRenderer.invoke('ai:quick-forget'),
  quickStatus:      ()             => ipcRenderer.invoke('ai:quick-status'),
  verifyLog:        (q)            => ipcRenderer.invoke('ai:verify-log', q || {}),
  onAIStatusChanged:(cb)           => on('ai:status-changed', cb),
  // S28-Sprint1: dismiss anomaly alert
  dismissAlert:     (alertId)      => ipcRenderer.invoke('orcha:dismiss-alert', alertId),
  // S28-Sprint3: Orchestrator execution
  execute:          (intent)       => ipcRenderer.invoke('orcha:execute', intent),
  getExecutionLog:  ()             => ipcRenderer.invoke('orcha:get-execution-log'),
  exportExcel:      (data)         => ipcRenderer.invoke('orcha:export-excel', data),
  inferRCA:         (text, ctx)    => ipcRenderer.invoke('orcha:infer-rca', text, ctx),
  timelineIntel:    ()             => ipcRenderer.invoke('orcha:timeline-intel'),
});

// ── Context-aware assistant (screen context + proactive notes) ───────────────
expose('assistant', {
  setScreenContext: (c)  => ipcRenderer.invoke('assistant:set-screen-context', c),
  getNotes:         ()   => ipcRenderer.invoke('assistant:get-notes'),
  markNotesSeen:    ()   => ipcRenderer.invoke('assistant:mark-notes-seen'),
  dismissNote:      (id) => ipcRenderer.invoke('assistant:dismiss-note', id),
  onNotes:          (cb) => on('assistant:notes', cb),
});
// ── Telemetry (read-only diagnostics, Phase 2a) ──────────────────────────────
expose('telemetry', {
  snapshot: () => ipcRenderer.invoke('telemetry:snapshot'),
});

// ── Worker supervisor status (Phase 5) + re-enable (Phase 6); app-UI sender only ─
expose('workers', {
  status:   ()     => ipcRenderer.invoke('workers:status'),
  reEnable: (name) => ipcRenderer.invoke('workers:re-enable', String(name || '')),
});

// ── Worker Health aggregate (Phase 6, read-only; app-UI sender only) ────────
expose('health', { snapshot: () => ipcRenderer.invoke('health:snapshot') });



// ── Slack ─────────────────────────────────────────────────────────────────────
expose('slack', {
  send:      (data) => ipcRenderer.invoke('slack:send', data),
  checkAuth: ()     => ipcRenderer.invoke('slack:check-auth'),
  login:     ()     => ipcRenderer.invoke('slack:login'),
  // S22: read, channels, auto-reply
  read:           (data) => ipcRenderer.invoke('slack:read', data),
  readDMs:        ()     => ipcRenderer.invoke('slack:read-dms'),
  getChannels:    ()     => ipcRenderer.invoke('slack:get-channels'),
  checkLiveAuth:  ()     => ipcRenderer.invoke('slack:check-live-auth'),
  logout:         ()     => ipcRenderer.invoke('slack:logout'),
  sendToChannel:  (data) => ipcRenderer.invoke('slack:send-to-channel', data),
  searchDirectory: (data) => ipcRenderer.invoke('slack:search-directory', data),
  openConversation: (data) => ipcRenderer.invoke('slack:open-conversation', data),
  getAutoReply:   ()     => ipcRenderer.invoke('slack:get-auto-reply'),
  setAutoReply:   (r)    => ipcRenderer.invoke('slack:set-auto-reply', r),
  onIncoming:     (cb)   => on('slack:incoming', cb),
  // -- Partner Auto-Reply engine (2026-07-21) -- see src/scrapers/slack_channel_watch.js
  getChannelWatchConfig:  ()       => ipcRenderer.invoke('slack:get-channel-watch-config'),
  saveChannelWatchConfig: (config) => ipcRenderer.invoke('slack:save-channel-watch-config', config),
  getOperatorChannels:   ()       => ipcRenderer.invoke('slack:get-operator-channels'),
  saveOperatorChannels:  (config) => ipcRenderer.invoke('slack:save-operator-channels', config),
  listFleetOperators:    ()       => ipcRenderer.invoke('slack:list-fleet-operators'),
  getBriefingConfig:     ()       => ipcRenderer.invoke('slack:get-briefing-config'),
  saveBriefingConfig:    (patch)  => ipcRenderer.invoke('slack:save-briefing-config', patch),
  sendBriefingTest:      (data)   => ipcRenderer.invoke('slack:send-briefing-test', data),
  runBriefingNow:        ()       => ipcRenderer.invoke('slack:run-briefing-now'),
  resolveUserName:       (userId) => ipcRenderer.invoke('slack:resolve-user-name', userId),
  onConfigUpdated:       (cb)     => on('slack:config-updated', cb),
  checkChannelMembership: (channelId) => ipcRenderer.invoke('slack:check-channel-membership', channelId),
  pollChannelWatch:       ()       => ipcRenderer.invoke('slack:poll-channel-watch'),
  dedupeReplies:          ()       => ipcRenderer.invoke('slack:dedupe-replies'),
  getReviewQueue:         ()       => ipcRenderer.invoke('slack:get-review-queue'),
  getReplyLog:            (limit)  => ipcRenderer.invoke('slack:get-reply-log', limit),
  updateReviewItem:       (data)   => ipcRenderer.invoke('slack:update-review-item', data),
  // -- DM Auto-Reply engine (2026-07-23) -- see src/scrapers/slack_dm_autoreply.js
  getDMAutoReplyConfig:   ()       => ipcRenderer.invoke('slack:get-dm-autoreply-config'),
  saveDMAutoReplyConfig:  (config) => ipcRenderer.invoke('slack:save-dm-autoreply-config', config),
  pollDMAutoReply:        ()       => ipcRenderer.invoke('slack:poll-dm-autoreply'),
  getDMReviewQueue:       ()       => ipcRenderer.invoke('slack:get-dm-review-queue'),
  getDMReplyLog:          (limit)  => ipcRenderer.invoke('slack:get-dm-reply-log', limit),
  updateDMReviewItem:     (data)   => ipcRenderer.invoke('slack:update-dm-review-item', data),

  // -- Phase 4 main-process comms poller -- see src/slack/poller.js
  getPollerStatus:        ()       => ipcRenderer.invoke('slack:get-poller-status'),
  onPollResult:           (cb)     => on('slack:poll-result', cb),
  onPollMode:             (cb)     => on('slack:poll-mode', cb),
  // Digital FAS (Stage D UI)
  fasGetConfig:           ()       => ipcRenderer.invoke('fas:get-config'),
  fasSaveConfig:          (patch)  => ipcRenderer.invoke('fas:save-config', patch),
  fasGetAudit:            (limit)  => ipcRenderer.invoke('fas:get-audit', limit),
  fasGetSenderProfiles:   ()       => ipcRenderer.invoke('fas:get-sender-profiles'),
  fasSaveSenderProfile:   (p)      => ipcRenderer.invoke('fas:save-sender-profile', p),
  fasResolveSender:       (id)     => ipcRenderer.invoke('fas:resolve-sender', id),
  fasGetApprovalQueue:    (status) => ipcRenderer.invoke('fas:get-approval-queue', status),
  fasApproveAction:       (id)     => ipcRenderer.invoke('fas:approve-action', id),
  fasRejectAction:        (id)     => ipcRenderer.invoke('fas:reject-action', id),
  fasGetReplyQueue:       (status) => ipcRenderer.invoke('fas:get-reply-queue', status),
  fasApproveReply:        (id)     => ipcRenderer.invoke('fas:approve-reply', id),
  fasRejectReply:         (id)     => ipcRenderer.invoke('fas:reject-reply', id),
  fasGetDueFollowups:     ()       => ipcRenderer.invoke('fas:get-due-followups'),
  fasSnoozeFollowup:      (data)   => ipcRenderer.invoke('fas:snooze-followup', data),
  fasCompleteFollowup:    (data)   => ipcRenderer.invoke('fas:complete-followup', data),
  fasDismissFollowup:     (caseId) => ipcRenderer.invoke('fas:dismiss-followup', caseId),
  fasGetActionCatalog:    ()       => ipcRenderer.invoke('fas:get-action-catalog'),
  fasGetCoverage:         ()       => ipcRenderer.invoke('fas:get-coverage'),
  fasRefreshCoverage:     ()       => ipcRenderer.invoke('fas:refresh-coverage'),
  fasGetEngineStatus:     ()       => ipcRenderer.invoke('fas:get-engine-status'),
  fasGetPlaybook:         ()       => ipcRenderer.invoke('fas:get-playbook'),
  fasGetKnowledgeDrafts:  (status) => ipcRenderer.invoke('fas:get-knowledge-drafts', status),
  fasApproveKnowledgeDraft:(data)  => ipcRenderer.invoke('fas:approve-knowledge-draft', data),
  fasRejectKnowledgeDraft:(id)     => ipcRenderer.invoke('fas:reject-knowledge-draft', id),
  // Phase 3/5 settings surfaces.
  fasGetChannels:         ()       => ipcRenderer.invoke('fas:get-channels'),
  fasSaveChannel:         (rec)    => ipcRenderer.invoke('fas:save-channel', rec),
  fasClassifyChannel:     (name)   => ipcRenderer.invoke('fas:classify-channel', name),
  fasGetIdentityChangelog:(limit)  => ipcRenderer.invoke('fas:get-identity-changelog', limit),
  fasGetIdentityMappings: ()       => ipcRenderer.invoke('fas:get-identity-mappings'),
  fasSaveIdentityMappings:(maps)   => ipcRenderer.invoke('fas:save-identity-mappings', maps),
  fasSyncSender:          (id)     => ipcRenderer.invoke('fas:sync-sender', id),
});

// Microsoft Graph mail was removed (2026-09-02) — it does not work in the
// intended environment. Email uses SMTP / the authenticated OWA session only.
// The graphMail bridge and its IPC channels no longer exist.


// ── SharePoint ────────────────────────────────────────────────────────────────
expose('sp', {
  push:           (units)   => ipcRenderer.invoke('sp:push', units),
  pushDomicile:   (payload) => ipcRenderer.invoke('sp:push-domicile', payload),
  onProgress:     (cb)      => on('sp:progress', cb),
  getConfig:      ()        => ipcRenderer.invoke('sp:get-config'),
  saveConfig:     (data)    => ipcRenderer.invoke('sp:save-config', data),
  getLists:       (siteUrl) => ipcRenderer.invoke('sp:get-lists', siteUrl),
  discoverSheets: (url) => ipcRenderer.invoke('sp:discover-sheets', url),
  transportStatus: (opts)  => ipcRenderer.invoke('sp:transport-status', opts),
  setTransport:   (value)   => ipcRenderer.invoke('sp:set-transport', value),
  approveGraspWrites: (opts) => ipcRenderer.invoke('sp:approve-grasp-writes', opts),
  // TEMPORARY debug bridge for DBR Copy-All layout inspection — see
  // sp:dump-grid handler in src/ipc/misc.js. Safe to remove once the real
  // DBR sheet layout is known and Copy-All is aligned to it.
  dumpGrid:       (opts)    => ipcRenderer.invoke('sp:dump-grid', opts),
});

// ── Auth ─────────────────────────────────────────────────────────────────────
expose('auth', {
  runMwinit:     ()   => ipcRenderer.invoke('auth:run-mwinit'),
  onMwinitStatus:(cb) => on('auth:mwinit-status', cb),
  checkMidway:   ()   => ipcRenderer.invoke('auth:check-midway'),
  // Auth health supervisor (Phase E) — read-only snapshot + manual recovery.
  healthGet:       ()   => ipcRenderer.invoke('auth-health:get'),
  healthRetry:     ()   => ipcRenderer.invoke('auth-health:retry'),
  healthRunMwinit: ()   => ipcRenderer.invoke('auth-health:run-mwinit'),
  // auth.propagation: single auth status (push + pull). Inert with the flag
  // off (main never sends auth:status; auth-status:get -> { enabled:false }).
  onStatus:        (cb) => on('auth:status', cb),
  statusGet:       ()   => ipcRenderer.invoke('auth-status:get'),
});

// ── AAP actions ───────────────────────────────────────────────────────────────
expose('aap', {
  setLifecycle:     (id, url, state, reason) => ipcRenderer.invoke('aap:set-lifecycle', { equipmentId: id, assetUrl: url, state, reason }),
  autofill:         (url, payload)           => ipcRenderer.invoke('aap:autofill', url, payload),
  stopAutofill:     ()                       => ipcRenderer.invoke('aap:autofill-stop'),
  runAdaptive:      (payload)                => ipcRenderer.invoke('aap:adaptive', payload),
  adaptiveExtract:  (opts)                   => ipcRenderer.invoke('adaptive:extract', opts),
  adaptiveScanBatch:(units)                  => ipcRenderer.invoke('adaptive:scan-batch', units),
  createWR:         (payload, unit)          => ipcRenderer.invoke('aap:create-wr', payload, unit),
  createWorkOrder:  (payload)                => ipcRenderer.invoke('aap:create-wr-api', payload),
  attachToWR:       (workRequestId, attachments) => ipcRenderer.invoke('aap:attach-to-wr', { workRequestId, attachments }),
  getLifecycle:     (id, url)                => ipcRenderer.invoke('aap:get-lifecycle', { equipmentId: id, assetUrl: url }),
  onWRProgress:     (cb)                     => on('wr:progress', cb),
  openUrl:          (url, opts)              => ipcRenderer.invoke('aap:open-url', url, opts),
});

// ── Zoom Meetings tab (zoom.enabled, default OFF; channels return DISABLED when off) ──
expose('zoomMeet', {
  status:        ()        => ipcRenderer.invoke('zoomMeet:status'),
  join:          (payload) => ipcRenderer.invoke('zoomMeet:join', payload),
  openHome:      ()        => ipcRenderer.invoke('zoomMeet:open-home'),
  setBounds:     (rect)    => ipcRenderer.invoke('zoomMeet:set-bounds', rect),
  detach:        (opts)    => ipcRenderer.invoke('zoomMeet:detach', opts),
  dock:          ()        => ipcRenderer.invoke('zoomMeet:dock'),
  leave:         ()        => ipcRenderer.invoke('zoomMeet:leave'),
  openInZoomApp: ()        => ipcRenderer.invoke('zoomMeet:open-in-zoom-app'),
  onState:       (cb)      => on('zoomMeet:state', cb),
});

// ── Fleet Autopilot V1 (read-only / shadow mode; local dashboard only, nothing is sent) ──
expose('autopilot', {
  status:     ()                        => ipcRenderer.invoke('autopilot:status'),
  cases:      (filter)                  => ipcRenderer.invoke('autopilot:cases', filter || {}),
  getCase:    (caseId, opts)            => ipcRenderer.invoke('autopilot:case', Object.assign({ caseId }, opts || {})),
  setConfig:  (patch)                   => ipcRenderer.invoke('autopilot:set-config', patch),
  control:    (action)                  => ipcRenderer.invoke('autopilot:control', { action }),
  review:     (caseId, decision, note)  => ipcRenderer.invoke('autopilot:review', { caseId, decision, note }),
  harnessRun: (opts)                    => ipcRenderer.invoke('autopilot:harness-run', opts || {}),
  coverage:        ()        => ipcRenderer.invoke('autopilot:coverage'),
  units:           (filter)  => ipcRenderer.invoke('autopilot:units', filter || {}),
  deepInvestigate: (caseId)  => ipcRenderer.invoke('autopilot:deep-investigate', { caseId }),
  followups:       ()        => ipcRenderer.invoke('autopilot:followups'),
  // Autopilot defects item 9: the one user-initiated Slack DM to the Contact Book MCS Buddy.
  sendMcs:         (followupId) => ipcRenderer.invoke('autopilot:fu-send-mcs', { followupId }),
  onChanged:  (cb)                      => on('autopilot:changed', cb),
});

// ── WBR weekly snapshot + Prior-Week/T6W comparison (Daily Call) ──────────────
expose('wbr', {
  capture:    (rows) => ipcRenderer.invoke('wbr:capture', { rows }),
  comparison: (rows) => ipcRenderer.invoke('wbr:comparison', { rows }),
});

// ── Fleet DBR (Daily Call 24-column DBR, built from fleet data) ──────────────
expose('fleetDbr', {
  status:     ()  => ipcRenderer.invoke('fleet-dbr:status'),
  get:        ()  => ipcRenderer.invoke('fleet-dbr:get'),
  build:      (p) => ipcRenderer.invoke('fleet-dbr:build', p),
  draft:      (p) => ipcRenderer.invoke('fleet-dbr:draft', p),
  saveEdit:   (p) => ipcRenderer.invoke('fleet-dbr:save-edit', p),
  resetRow:   (p) => ipcRenderer.invoke('fleet-dbr:reset-row', p),
  setFasName: (p) => ipcRenderer.invoke('fleet-dbr:set-fas-name', p),
});

// ── Geofence ──────────────────────────────────────────────────────────────────
expose('geofence', {
  scrape:   () => ipcRenderer.invoke('geofence:scrape'),
  getCache: () => ipcRenderer.invoke('geofence:get-cache'),
});

// ── Email ─────────────────────────────────────────────────────────────────────
expose('email', {
  send:         (opts)    => ipcRenderer.invoke('email:send', opts),
  getConfig:    ()        => ipcRenderer.invoke('email:get-config'),
  saveConfig:   (config)  => ipcRenderer.invoke('email:save-config', config),
  preview:      (opts)    => ipcRenderer.invoke('email:preview', opts),
  compose:      (payload) => ipcRenderer.invoke('email:compose', payload),
  saveOpEmails: (data)    => ipcRenderer.invoke('email:save-op-emails', data),
  loadOpEmails: ()        => ipcRenderer.invoke('email:load-op-emails'),
  getTestMode:  ()        => ipcRenderer.invoke('email:get-test-mode'),
  setTestMode:  (enabled) => ipcRenderer.invoke('email:set-test-mode', enabled),
  // Task #6: interactive OWA sign-in on demand (only path that shows an OWA
  // window). Used by the Scheduler UI "Authenticate OWA" control.
  authenticateOwa: ()     => ipcRenderer.invoke('email:authenticate-owa'),
});

// ── Scheduler (authoritative backend state + controls) — Task #8 ─────────────
// Exposed as window.fleetScheduler (NOT window.scheduler): `scheduler` is a
// native browser global (the Prioritized Task Scheduling API), so binding to
// it via contextBridge throws "Cannot bind an API on top of an existing
// property" and the bridge would silently go missing.
expose('fleetScheduler', {
  getState:        ()        => ipcRenderer.invoke('scheduler:get-state'),
  getJob:          (jobId)   => ipcRenderer.invoke('scheduler:get-job', jobId),
  runSpNow:        ()        => ipcRenderer.invoke('scheduler:run-sp-now'),
  runEmailTestNow: ()        => ipcRenderer.invoke('scheduler:run-email-test-now'),
  runEmailNow:     (slot)    => ipcRenderer.invoke('scheduler:run-email-now', slot),
  runDbrNow:       (slot)    => ipcRenderer.invoke('scheduler:run-dbr-now', slot),
  retry:           (jobId)   => ipcRenderer.invoke('scheduler:retry', jobId),
  cancel:          (jobId)   => ipcRenderer.invoke('scheduler:cancel', jobId),
  reconcile:       (jobId)   => ipcRenderer.invoke('scheduler:reconcile', jobId),
  resolveUncertain:(jobId, verified) => ipcRenderer.invoke('scheduler:resolve-uncertain', jobId, verified),
  setEnabled:      (patch)   => ipcRenderer.invoke('scheduler:set-enabled', patch),
  setFreshness:    (patch)   => ipcRenderer.invoke('scheduler:set-freshness', patch),
  authenticateOwa: ()        => ipcRenderer.invoke('scheduler:authenticate-owa'),
  owaProbe:        (opts)    => ipcRenderer.invoke('scheduler:owa-probe', opts),
  openSentItems:   ()        => ipcRenderer.invoke('scheduler:open-sent-items'),
  owaSelfCheck:    ()        => ipcRenderer.invoke('scheduler:owa-selfcheck'),
  // Live job-state updates pushed from the pipeline (scheduler:job-update).
  onJobUpdate:     (cb)      => on('scheduler:job-update', cb),
});

// ── Partner portal — removed in Phase 6 (feature no longer used) ─────────────

// ── Screenshots / files ───────────────────────────────────────────────────────
expose('files', {
  openUptakeScreenshot: (p) => ipcRenderer.invoke('uptake:open-screenshot', p),
  getLatestScreenshot:  ()  => ipcRenderer.invoke('uptake:latest-screenshot'),
  readAsDataUrl:        (p) => ipcRenderer.invoke('file:read-dataurl', p),
  openExternal:         (u) => ipcRenderer.invoke('shell:open-external', u),
  openRelayUrl:         (u) => ipcRenderer.invoke('relay:open-url', u),
  // HEIC -> PNG conversion (main process, pure-JS heic-convert).
  heicToPng:            (dataUrl) => ipcRenderer.invoke('image:heic-to-png', dataUrl),
});

// ── Relay cache (S28: wiring fix — exposes relay data to renderer) ────────────
expose('relay', {
  getCache:     ()   => ipcRenderer.invoke('relay:get-cache'),
  getUnitCache: (id) => ipcRenderer.invoke('relay:get-unit-cache', id),
  refreshUnit:  (id, opts) => ipcRenderer.invoke('relay:refresh-unit', id, opts),
});

// ── Credentials (UI-facing — never returns raw values) ──────────────────────
expose('credentials', {
  set:    (key, val) => ipcRenderer.invoke('credentials:set', key, val),
  has:    (key)      => ipcRenderer.invoke('credentials:has', key),
  delete: (key)      => ipcRenderer.invoke('credentials:delete', key),
  list:   ()         => ipcRenderer.invoke('credentials:list'),
  // NOTE: credentials:get is intentionally NOT exposed to renderer
  // FEATURE (2026-07-22): opens a real vendor portal window + one real
  // auto-login pass -- see src/ipc/credentials.js docblock for the
  // full design/safety writeup (fixed allowlist, separate from
  // open-popup's).
  testLogin: (vendorId) => ipcRenderer.invoke('credentials:test-login', vendorId),
  warmVendor: (vendorId, targetUrl) => ipcRenderer.invoke('credentials:warm-vendor', vendorId, targetUrl),
});


// ── Window / app ──────────────────────────────────────────────────────────────
expose('contacts', {
  getAll:   ()      => ipcRenderer.invoke('contacts:get-all'),
  save:     (list)  => ipcRenderer.invoke('contacts:save', list),
  add:      (c)     => ipcRenderer.invoke('contacts:add', c),
  update:   (c)     => ipcRenderer.invoke('contacts:update', c),
  remove:   (id)    => ipcRenderer.invoke('contacts:delete', id),
  search:   (q)     => ipcRenderer.invoke('contacts:search', q),
  // Contact Book as the single FAS identity/permission source (Part 1)
  directorySearch: (q)  => ipcRenderer.invoke('contacts:directory-search', q),
  linkSlack:       (d)  => ipcRenderer.invoke('contacts:link-slack', d),
  getFasView:      ()   => ipcRenderer.invoke('contacts:get-fas-view'),
  migrateSenderProfiles: () => ipcRenderer.invoke('contacts:migrate-sender-profiles'),
});

// Contact Book redesign: live OEM Dealer Locator (src/ipc/dealers.js). Used directly as
// window.dealers; renderer/src/js/bridge.js is not involved (it has no contacts entry either).
expose('dealers', {
  status:   ()      => ipcRenderer.invoke('dealers:status'),
  refresh:  (o)     => ipcRenderer.invoke('dealers:refresh', o),
  search:   (q)     => ipcRenderer.invoke('dealers:search', q),
  sites:    ()      => ipcRenderer.invoke('dealers:sites'),
  units:    ()      => ipcRenderer.invoke('dealers:units'),
  byName:   (o)     => ipcRenderer.invoke('dealers:by-name', o),
  legacyVendors: (o) => ipcRenderer.invoke('dealers:legacy-vendors', o),
  setFlag:      (o) => ipcRenderer.invoke('dealers:set-flag', o),
  getFlags:     ()  => ipcRenderer.invoke('dealers:get-flags'),
  getSettings:  ()  => ipcRenderer.invoke('dealers:get-settings'),
  saveSettings: (o) => ipcRenderer.invoke('dealers:save-settings', o),
  pickForUnit:  (o) => ipcRenderer.invoke('dealers:pick-for-unit', o),
  pickResult:   (o) => ipcRenderer.invoke('dealers:pick-result', o),
  recomputePick:(o) => ipcRenderer.invoke('dealers:recompute-pick', o),
  setPick:      (o) => ipcRenderer.invoke('dealers:set-pick', o),
  clearPick:    (o) => ipcRenderer.invoke('dealers:clear-pick', o),
  ticketPreview:   (o) => ipcRenderer.invoke('dealers:ticket-preview', o),
  setTicketOption: (o) => ipcRenderer.invoke('dealers:set-ticket-option', o),
  siteInfo: (o)     => ipcRenderer.invoke('dealers:site-info', o),
});
// People tab: manual locks and suggested changes (src/ipc/people.js)
expose('people', {
  acceptSuggestion:  (o) => ipcRenderer.invoke('contacts:accept-suggestion', o),
  dismissSuggestion: (o) => ipcRenderer.invoke('contacts:dismiss-suggestion', o),
  unlock:            (o) => ipcRenderer.invoke('contacts:unlock', o),
  backfill:          (o) => ipcRenderer.invoke('people:backfill', o),
  backfillStatus:    ()  => ipcRenderer.invoke('people:backfill-status'),
  onBackfillProgress:(cb) => on('people:backfill-progress', cb),
  rolePreview:       (o) => ipcRenderer.invoke('contacts:role-preview', o),
  roleApply:         (o) => ipcRenderer.invoke('contacts:role-apply', o),
  bulkPreview:       (o) => ipcRenderer.invoke('contacts:bulk-preview', o),
  bulkApply:         (o) => ipcRenderer.invoke('contacts:bulk-apply', o),
  history:           (o) => ipcRenderer.invoke('people:history', o),
  overview:          ()  => ipcRenderer.invoke('people:overview'),
  needsReply:        ()  => ipcRenderer.invoke('people:needs-reply'),
  suggestions:       ()  => ipcRenderer.invoke('people:suggestions'),
  migrationStatus:   ()  => ipcRenderer.invoke('people:migration-status'),
  dismissRoleSuggestion: (o) => ipcRenderer.invoke('people:dismiss-role-suggestion', o),
  markHandled:       (o) => ipcRenderer.invoke('people:mark-handled', o),
});
// Slack profile photos as data: URLs (fetched and validated in main; src/ipc/avatars.js)
expose('avatars', {
  getMany: (o) => ipcRenderer.invoke('avatars:get-many', o),
});
expose('vendorAssignments', {
  getAll: ()      => ipcRenderer.invoke('vendor-assignments:get-all'),
  upsert: (entry) => ipcRenderer.invoke('vendor-assignments:upsert', entry),
  remove: (unitId) => ipcRenderer.invoke('vendor-assignments:remove', unitId),
});

expose('app', {
  windowAction:   (action) => ipcRenderer.invoke('window:action', action),
  notify:         (title, body) => ipcRenderer.invoke('notify', title, body),
  onNavigateUnit: (cb)     => on('navigate:unit', cb),
  platform:       process.platform,
  splitView:      (data) => ipcRenderer.invoke('window:split-view', data),
});

// ── Setup wizard ─────────────────────────────────────────────────────────────
expose('setup', {
  getState:       ()         => ipcRenderer.invoke('setup:get-state'),
  saveStep:       (step, data) => ipcRenderer.invoke('setup:save-step', step, data),
  verifyStep:     (step)     => ipcRenderer.invoke('setup:verify-step', step),
  complete:       ()         => ipcRenderer.invoke('setup:complete'),
  reset:          ()         => ipcRenderer.invoke('setup:reset'),
  onProgress:     (cb)       => on('setup:progress', cb),
});

// ── Asana ─────────────────────────────────────────────────────────────────────
expose('asana', {
  checkAuth:     ()                    => ipcRenderer.invoke('asana:check-auth'),
  getConfig:     ()                    => ipcRenderer.invoke('asana:get-config'),
  saveConfig:    (cfg)                 => ipcRenderer.invoke('asana:save-config', cfg),
  getMe:         ()                    => ipcRenderer.invoke('asana:get-me'),
  getWorkspaces: ()                    => ipcRenderer.invoke('asana:get-workspaces'),
  getProjects:   (wsGid, opts)         => ipcRenderer.invoke('asana:get-projects', wsGid, opts),
  getSections:   (projGid)             => ipcRenderer.invoke('asana:get-sections', projGid),
  getTasks:      (projGid, opts)       => ipcRenderer.invoke('asana:get-tasks', projGid, opts),
  getTask:       (taskGid)             => ipcRenderer.invoke('asana:get-task', taskGid),
  getTaskStories:(taskGid)             => ipcRenderer.invoke('asana:get-task-stories', taskGid),
  searchTasks:   (wsGid, q)            => ipcRenderer.invoke('asana:search-tasks', wsGid, q),
  createTask:    (projGid, data)       => ipcRenderer.invoke('asana:create-task', projGid, data),
  updateTask:    (taskGid, upd)        => ipcRenderer.invoke('asana:update-task', taskGid, upd),
  addComment:    (taskGid, text)       => ipcRenderer.invoke('asana:add-comment', taskGid, text),
  moveTask:      (taskGid, sectGid)    => ipcRenderer.invoke('asana:move-task', taskGid, sectGid),
  linkUnit:      (unitId, taskId)      => ipcRenderer.invoke('asana:link-unit', unitId, taskId),
  // Midway-SSO one-time interactive sign-in
  signIn:        ()               => ipcRenderer.invoke('asana:sign-in'),
  // Multi-user PAT manager (list/metadata only — never a PAT value)
  listUsers:     ()               => ipcRenderer.invoke('asana:list-users'),
  setupUser:     (alias, pat)     => ipcRenderer.invoke('asana:setup-user', alias, pat),
  switchUser:    (alias)          => ipcRenderer.invoke('asana:switch-user', alias),
  removeUser:    (alias)          => ipcRenderer.invoke('asana:remove-user', alias),
  // Workflow helpers (active user)
  getMyTasks:    (opts)           => ipcRenderer.invoke('asana:get-my-tasks', opts),
  getTodaysTasks:()               => ipcRenderer.invoke('asana:get-todays-tasks'),
  completeTask:  (gid)            => ipcRenderer.invoke('asana:complete-task', gid),
  reopenTask:    (gid)            => ipcRenderer.invoke('asana:reopen-task', gid),
  createMyTask:  (name, opts)     => ipcRenderer.invoke('asana:create-my-task', name, opts),
  // Asana tab extras: open Asana in-app + SOS/EOS email export (read-only)
  openInApp:     (url)            => ipcRenderer.invoke('asana:open-in-app', url),
  emailScopes:   ()               => ipcRenderer.invoke('asana:email-scopes'),
  emailBuild:    (opts)           => ipcRenderer.invoke('asana:email-build', opts),
  emailCopy:     (id, mode)       => ipcRenderer.invoke('asana:email-copy', id, mode),
  emailSave:     (id)             => ipcRenderer.invoke('asana:email-save', id),
  emailStartDrag:(id, kind)       => ipcRenderer.send('asana:email-drag', id, kind),
  embedBounds:   (rect)           => ipcRenderer.invoke('asana:embed-bounds', rect),
  embedNav:      (action)         => ipcRenderer.invoke('asana:embed-nav', action),
  emailRender:   (opts)           => ipcRenderer.invoke('asana:email-render', opts),
  emailImage:    (id)             => ipcRenderer.invoke('asana:email-image', id),
  emailCopyImage:(id)             => ipcRenderer.invoke('asana:email-copy-image', id),
  completeDaily: (name, comment)  => ipcRenderer.invoke('asana:complete-daily', name, comment),
  batchComplete: (names)          => ipcRenderer.invoke('asana:batch-complete', names),
  createEscalation:(opts)         => ipcRenderer.invoke('asana:create-escalation', opts),
  dailySummary:  ()               => ipcRenderer.invoke('asana:daily-summary'),
  // Attachments
  getAttachments:(gid)            => ipcRenderer.invoke('asana:get-attachments', gid),
  uploadFile:    (gid, filePath)  => ipcRenderer.invoke('asana:upload-file', gid, filePath),
  linkExternal:  (gid, url, name) => ipcRenderer.invoke('asana:link-external', gid, url, name),
});

// -- Vendor / Dealer Work Order Engine (S23-8)
expose('vendor', {
  onProgress:    (cb) => on('vendor:progress',     cb),
  onReviewReady: (cb) => on('vendor:review-ready', cb),
  onComplete:    (cb) => on('vendor:complete',     cb),
  onError:       (cb) => on('vendor:error',        cb),
  investigate: (unit)       => ipcRenderer.invoke('vendor:investigate',  { unit }),
  // formData (optional): resolved Dealer WO review-modal values -- see
  // renderer/src/js/views/dealer-wo-modal.js -- threaded through to the
  // vendor orchestrator's fill step.
  startPaccar: (unit, formData) => ipcRenderer.invoke('vendor:start-paccar', { unit, formData }),
  startVolvo:  (unit, formData) => ipcRenderer.invoke('vendor:start-volvo',  { unit, formData }),
  approve:     (workflowId, altId) => ipcRenderer.invoke('vendor:approve', { workflowId, altId }),
  cancel:      (workflowId) => ipcRenderer.invoke('vendor:cancel',       { workflowId }),
  getStatus:   ()           => ipcRenderer.invoke('vendor:get-status'),
  openPortalUrl: (url)       => ipcRenderer.invoke('shell:open-external', url),
  enrichAsist:   (srUrl)     => ipcRenderer.invoke('vendor:enrich-asist',  { srUrl }),
  loadHistory:    ()           => ipcRenderer.invoke('vendor:history-load'),
  saveHistory:    (history)    => ipcRenderer.invoke('vendor:history-save', { history }),
  getPortalUrls:  ()           => ipcRenderer.invoke('vendor:portal-urls'),
});

// -- Workflow Intelligence (Phase 8) -- recorder, library, execution
// Daily Tasks / Action Board (2026-10) — replaces the former Workflow
// Intelligence recorder/library. The "Workflow AI" tab is now a task board.
expose('dailyTasks', {
  list:      ()      => ipcRenderer.invoke('tasks:list'),
  addManual: (data)  => ipcRenderer.invoke('tasks:add-manual', data),
  update:    (data)  => ipcRenderer.invoke('tasks:update', data),
  remove:    (id)    => ipcRenderer.invoke('tasks:delete', id),
  generate:  ()      => ipcRenderer.invoke('tasks:generate'),
  getActionConfig: ()        => ipcRenderer.invoke('tasks:get-action-config'),
  setActionConfig: (patch)   => ipcRenderer.invoke('tasks:set-action-config', patch),
  executeAction:   (taskId)  => ipcRenderer.invoke('tasks:execute-action', taskId),
});

// -- Bubble/mini-FAB window controls (2026-07-24) -- only meaningful when this
// preload is used by the always-on-top bubble window (see showBubble() in
// src/window/index.js), but exposed here too so the SAME preload.js can back
// both windows -- one bridge surface, no drifting second copy. No-op/unused
// in the main window.
expose('bubble', {
  openMain:       ()       => ipcRenderer.send('bubble:clicked'),
  openUnit:       (unitId) => ipcRenderer.send('bubble:open-unit', unitId),
  hide:           ()       => ipcRenderer.send('bubble:hide'),
  resize:         (w, h)   => ipcRenderer.send('bubble:resize', w, h),
  reposition:     ()       => ipcRenderer.send('bubble:reposition'),
  repositionMini: ()       => ipcRenderer.send('bubble:reposition-mini'),
  // CHAT FLOATER TRANSPARENCY (2026-07-25): exposed on the shared preload
  // so BOTH the main window's Settings panel (to set it) and the bubble
  // window itself (to read/apply it) can use the same API -- the IPC
  // handlers live in the main process regardless of which renderer calls.
  getOpacity:       ()       => ipcRenderer.invoke('bubble:get-opacity'),
  setOpacity:       (v)      => ipcRenderer.send('bubble:set-opacity', v),
  onOpacityChanged: (cb)     => on('bubble:opacity-changed', cb),
  quit:           ()       => ipcRenderer.send('app:quit'),
});

// ── Fleet Ops Companion — removed in Phase 6 (feature no longer used) ────────

// ── Fleet Repair Intelligence (12-month unit repair history + report) ────────
// Deterministic per-unit report (counts, durations, repeat failures,
// effectiveness, timeline) built from the ri_repair_event store. build/fetchNew
// hit the AAP API; get reads the cached report only. refreshAi is the Phase 4
// AI narrative pass (returns pending until that layer ships).
expose('repairIntel', {
  get:        (equipmentId) => ipcRenderer.invoke('repair-history:get', equipmentId),
  build:      (equipmentId) => ipcRenderer.invoke('repair-history:build', equipmentId),
  fetchNew:   (equipmentId) => ipcRenderer.invoke('repair-history:fetch-new', equipmentId),
  refreshAi:  (equipmentId) => ipcRenderer.invoke('repair-history:refresh-ai', equipmentId),
  // Per-WO AI 3C summaries (opts.force = Refresh AI; disabled unless the flag is on).
  woSummaries: (equipmentId, opts) => ipcRenderer.invoke('repair-history:wo-3c', equipmentId, opts || {}),
  // Fleet-wide Trends dashboard (deterministic aggregation; opts = filter spec).
  trends:     (opts)        => ipcRenderer.invoke('repair-trends:get', opts || {}),
  trendFilters: ()          => ipcRenderer.invoke('repair-trends:filters'),
  // Drill into a clicked trend -> the units + events behind it (with the why).
  drill:      (dimension, value, opts) => ipcRenderer.invoke('repair-trends:drill', dimension, value, opts || {}),
  // Vendor scope / network intelligence (scorecards + repeat rates + signals).
  network:    (opts)        => ipcRenderer.invoke('repair-network:get', opts || {}),
  // Deep repetitive-fault slice + repeat offenders.
  deepSlice:  (groupBy, opts) => ipcRenderer.invoke('repair-trends:deep-slice', groupBy, opts || {}),
  repeatOffenders: (opts)     => ipcRenderer.invoke('repair-trends:repeat-offenders', opts || {}),
  unitHealth: (opts)          => ipcRenderer.invoke('repair-trends:unit-health', opts || {}),
});

// ── AAP Root Cause Analysis (RCA) form via the Relay template API ────────────
// status: which WRs already have an RCA (local record; live:true also asks
// Relay). draft: pre-filled answers for review. submit: validate + save to AAP
// (only from an explicit user click in the RCA modal).
expose('rca', {
  status: (workOrderIds, opts) => ipcRenderer.invoke('rca:status', workOrderIds || [], opts || {}),
  todo:   (opts)               => ipcRenderer.invoke('rca:todo', opts || {}),
  draft:  (args)               => ipcRenderer.invoke('rca:draft', args || {}),
  submit: (args)               => ipcRenderer.invoke('rca:submit', args || {}),
});
// ── Zoom AI studio hub (flags zoom.*, default OFF; main returns DISABLED stubs when off) ──
// Every invoke method takes ONE payload object. Main validates it and checks the sender.
const zi = (ch) => (payload) => ipcRenderer.invoke(ch, payload);
expose('zoomHub', {
  flags:            zi('zoomHub:flags'),
  status:           zi('zoomData:status'),
  connect:          zi('zoomData:connect'),
  listMeetings:     zi('zoomData:list-meetings'),
  getMeeting:       zi('zoomData:get-meeting'),
  join:             zi('zoomData:join'),
  listRecordings:   zi('zoomData:list-recordings'),
  recordingInfo:    zi('zoomData:recording-info'),
  getTranscript:    zi('zoomData:get-transcript'),
  importTranscript: zi('zoomData:import-transcript'),
  summarize:        zi('zoomData:summarize'),
  aiConsent:        zi('zoomData:ai-consent'),
  getSummary:       zi('zoomData:get-summary'),
  linkTargets:      zi('zoomData:link-targets'),
  link:             zi('zoomData:link'),
  unlink:           zi('zoomData:unlink'),
  links:            zi('zoomData:links'),
  writeOpen:        zi('zoomData:write-open'),
  mediaStatus:      zi('zoomStudio:media-status'),
  openPrivacy:      zi('zoomStudio:open-privacy'),
  presetsList:      zi('zoomStudio:presets-list'),
  presetSave:       zi('zoomStudio:preset-save'),
  presetRename:     zi('zoomStudio:preset-rename'),
  presetDelete:     zi('zoomStudio:preset-delete'),
  presetSelect:     zi('zoomStudio:preset-select'),
  libraryList:      zi('zoomStudio:library-list'),
  libraryImport:    zi('zoomStudio:library-import'),
  libraryRead:      zi('zoomStudio:library-read'),
  libraryRename:    zi('zoomStudio:library-rename'),
  libraryDelete:    zi('zoomStudio:library-delete'),
  launcherGet:      zi('zoomStudio:launcher-get'),
  launcherPick:     zi('zoomStudio:launcher-pick'),
  launcherRun:      zi('zoomStudio:launcher-run'),
  obsStatus:        zi('zoomStudio:obs-status'),
  obsConfigSet:     zi('zoomStudio:obs-config-set'),
  obsConnect:       zi('zoomStudio:obs-connect'),
  obsDisconnect:    zi('zoomStudio:obs-disconnect'),
  obsStart:         zi('zoomStudio:obs-start'),
  obsStop:          zi('zoomStudio:obs-stop'),
  obsLaunch:        zi('zoomStudio:obs-launch'),
  onAuthChanged:     (cb) => on('zoomData:auth-changed', cb),
  onSummaryProgress: (cb) => on('zoomData:summary-progress', cb),
  onObsState:        (cb) => on('zoomStudio:obs-state', cb),
});
// ── Aperia HALO Connect (user-initiated reads; the tire-alert watcher runs only after startAlerts) ──
expose('aperia', {
  login:       () => ipcRenderer.invoke('aperia:login'),
  logout:      () => ipcRenderer.invoke('aperia:logout'),
  status:      () => ipcRenderer.invoke('aperia:status'),
  unit:        (p) => ipcRenderer.invoke('aperia:unit', p || {}),
  bulk:        (p) => ipcRenderer.invoke('aperia:bulk', p || {}),
  fleetTires:  (p) => ipcRenderer.invoke('aperia:fleet-tires', p || {}),
  issues:      (p) => ipcRenderer.invoke('aperia:issues', p || {}),
  startAlerts: (p) => ipcRenderer.invoke('aperia:start-alerts', p || {}),
  stopAlerts:  () => ipcRenderer.invoke('aperia:stop-alerts'),
  pollNow:     () => ipcRenderer.invoke('aperia:poll-now'),
  exportBulk:  (p) => ipcRenderer.invoke('aperia:export', p || {}),
  onProgress:  (cb) => on('aperia:progress', cb),
  onAlert:     (cb) => on('aperia:alert', cb),
  setShare:    (p) => ipcRenderer.invoke('aperia:set-share', p || {}),
  shareItems:  () => ipcRenderer.invoke('aperia:share-items'),
  shareItem:   (p) => ipcRenderer.invoke('aperia:share-item', p || {}),
  setScope:    (p) => ipcRenderer.invoke('aperia:set-scope', p || {}),
});
