/**
 * store/index.js — Unified data store
 * Replaces the scattered load/save functions in cache.js (V-B).
 * All reads and writes go through here — one place, consistent error handling.
 *
 * Usage:
 *   const store = require('./store');
 *   const data  = store.load('fleetData');           // returns {} on missing
 *   store.save('fleetData', { rows: [...] });         // atomic write
 *   store.exists('relayCache');                       // boolean
 *
 * Stage 4 Bug B fix (2026-06-28):
 *   - Removed the absolute-path fallback in _resolvePath().
 *     Previously any caller could pass an absolute path and bypass the registry
 *     entirely — no access control, no path containment.
 *   - Added '_healthcheck' to REGISTRY (was previously exploiting the fallback
 *     via setup:verify-step → store.save('_healthcheck', ...)).
 *   - _resolvePath now throws on any name not in REGISTRY.
 */

'use strict';

const fs     = require('fs');
const path   = require('path');
const logger = require('../utils/logger')('store');
const { P }  = require('../config/paths');

// Registry — maps store name → file path
// ALL legitimate store names must be registered here.
// No fallback for unknown names or absolute paths.
const REGISTRY = {
  fleetData:        () => P.fleetData,
  relayCache:       () => P.relayCache,
  uptakeHash:       () => P.uptakeHash,
  notesStore:       () => P.notesStore,
  settings:         () => P.settings,
  opEmails:         () => P.opEmails,
  aapCache:         () => P.aapCache,
  geofenceCache:    () => P.geofenceCache,
  wrQueue:          () => P.wrQueue,
  spConfig:         () => P.spConfig,
  orchaCorrections: () => P.orcaCorrections,
  orchaVendorRules: () => P.orchaVendorRules,
  orchaConfig:      () => P.orchaConfig,
  dailyNotesSnap:   () => P.dailyNotesSnap,
  chatHistory:      () => path.join(P.dataDir, 'chat-history.json'),
  repairHistory:    () => path.join(P.dataDir, 'repair-history.json'),
  aapLessons:       () => path.join(P.dataDir, 'aap-lessons.json'),
  // Per-step recipe learning for the AdaptiveWR agent (2026-08): proven action
  // sequences keyed by wizard step name, replayed (payload-hydrated) on future
  // runs so a perfected step is executed without asking the AI. See
  // src/scrapers/aap_adaptive_agent.js (RECIPE_STORE_KEY).
  aapStepRecipes:   () => path.join(P.dataDir, 'aap-step-recipes.json'),
  // Operator -> Slack channel + owner mapping for the PM-alert carrier fan-out
  // (2026-10). See src/scrapers/pm_alert_reply.js. Shape:
  //   { operators: [ { operator, channelId, ownerId, ownerName } ] }
  operatorChannels: () => path.join(P.dataDir, 'operator-channels.json'),
  // Dedup ledger so a PM alert is fanned out to a carrier channel only once.
  pmAlertFanout:    () => path.join(P.dataDir, 'pm-alert-fanout.json'),
  // Dedup ledger for the "unit ready for pickup → notify carrier" message
  // (2026-10). See src/scrapers/ready_pickup_notify.js. Keyed by
  // equipmentId + statusChangedAt so each distinct ready event is sent once.
  readyPickupNotices: () => path.join(P.dataDir, 'ready-pickup-notices.json'),
  // Daily Carrier Briefing (2026-10). See src/scrapers/carrier_briefing.js.
  // Config shape: { enabled, sendTime:'HH:MM', timezone, includeDown,
  //   includeFlagged, includeActive, includeDomiciles, riskThreshold, tipEnabled }.
  carrierBriefingConfig: () => path.join(P.dataDir, 'carrier-briefing-config.json'),
  // Run ledger: per-operator-per-day dedup keys ('OPERATOR:YYYY-MM-DD') + a
  // short rolling history of recent safety tips so the AI avoids repeats.
  // Shape: { sent: { 'OP:2026-08-14': ISO, ... }, lastRunAt, recentTips: [..] }.
  carrierBriefingLog:    () => path.join(P.dataDir, 'carrier-briefing-log.json'),
  offlineQueue:     () => path.join(P.dataDir, 'offline-queue.json'),
  orchaPatterns:    () => path.join(P.dataDir, 'orcha-patterns.json'),
  pins:             () => path.join(P.dataDir, 'pins.json'),
  schedules:        () => path.join(P.dataDir, 'schedules.json'),
  dailyNotesLog:    () => P.dailyNotesLog,
  dailyNotesDec:    () => P.dailyNotesDec,
  setupState:       () => P.setupState,
  asanaConfig:      () => P.asanaConfig,
  asanaAuthState:   () => P.asanaAuthState,
  // Bug B fix: _healthcheck now has a proper registered path instead of
  // relying on the removed absolute-path fallback.
  reminders:             () => path.join(P.dataDir, 'reminders.json'),
  contacts:              () => path.join(P.dataDir, 'contacts.json'),
  vendorAssignments:     () => path.join(P.dataDir, 'vendor-assignments.json'),
  partnerWRs_review:    () => path.join(P.dataDir, 'partner_review.json'),
  partnerWRs_scheduled: () => path.join(P.dataDir, 'partner_scheduled.json'),
  partnerWRs_processed: () => path.join(P.dataDir, 'partner_processed.json'),
  partnerFormsConfig:   () => path.join(P.dataDir, 'partner_forms_config.json'),
    _healthcheck:     () => path.join(P.dataDir, '_healthcheck.json'),
  vendorHistory:    () => P.vendorHistory,
  heartbeatState:   () => P.heartbeatState,
  rcaStore:         () => P.rcaStore,
  retentionHistory: () => P.retentionHistory,
  slackAutoReply:   () => path.join(P.dataDir, 'slack_auto_reply.json'), // FEATURE (2026-07-16)
  longDwellStore:   () => path.join(P.dataDir, 'long_dwell.json'), // FEATURE (2026-07-20): Analytics -> Long Dwell Units tab
  longDwellCsv:     () => path.join(P.dataDir, 'long_dwell_csv.json'), // FEATURE: imported AAP tracker CSV + team-filled N-R columns
  longDwellSchedule: () => path.join(P.dataDir, 'long_dwell_schedule.json'), // FEATURE: Long Dwell auto-fetch schedule (days/time + AI-fill)
  longDwellAiFills: () => path.join(P.dataDir, 'long_dwell_ai_fills.json'), // durable longDwellAiFill: per-unit AI-fill provenance (host-local, not cluster-synced)
  longDwellSheetLinks: () => path.join(P.dataDir, 'long_dwell_sheet_links.json'), // Long Dwell SharePoint preview/write: weekly sheet link per ISO week (host-local, not cluster-synced; holds sharing URLs)
  baseballCard:     () => path.join(P.dataDir, 'baseball_card.json'), // FEATURE: AFP FAS performance "baseball card" (profile + AI-fill + docx export)
  fasRoster:        () => path.join(P.dataDir, 'fas_roster.json'),    // FEATURE: scraped FAS roster snapshot (FAS personnel)
  pendingEstScan:   () => path.join(P.dataDir, 'pending_est_scan.json'),   // Pending Estimates team scan (rows + WR comment-link cache + asset operator cache); see src/scrapers/pending_est_sources.js
  decisivCaseCache: () => path.join(P.dataDir, 'decisiv_case_cache.json'), // Decisiv case-page scrape per estimate id (plan §1.1 DecisivCase, 15 min TTL)
  dtnaCaseCache:    () => path.join(P.dataDir, 'dtna_case_cache.json'), // DTNA Service Tracker case pulls (user pulls and session-gated auto-sync); see src/dtna/store.js
  slackMentionThreads: () => path.join(P.dataDir, 'slack_mention_threads.json'), // thread-continuation tracking for channel watch
  slackChannelRegistry: () => path.join(P.dataDir, 'slack_channel_registry.json'), // Phase 3: channel-role registry (feed vs conversational) + source authority
  slackIdentityMappings: () => path.join(P.dataDir, 'slack_identity_mappings.json'), // Phase 5: operator-maintained email-domain -> carrier/vendor/SCAC maps for classification
  slackIdentityChangeLog: () => path.join(P.dataDir, 'slack_identity_change_log.json'), // Phase 5: provenance log of auto identity/permission changes
  bubbleConfig:     () => path.join(P.dataDir, 'bubble_config.json'),             // floating bubble opacity setting

  // Legacy: DTNA vendor session pre-warm bookkeeping (2026-10). The morning
  // pre-warm scheduler was removed (DTNA Phase A, user-initiated only); the key
  // stays so an existing file still resolves. Shape: { lastWarmedDay: {dtna:'YYYY-MM-DD'} }.
  vendorWarm:           () => path.join(P.dataDir, 'vendor-warm.json'),
  // Volvo ASIST vehicle-id cache (2026-10-28). ASIST forms use its own internal
  // vehicle id, not the unit number; looked up once per unit via
  // /fleet/search.json then remembered. See src/vendors/volvo/api.js.
  // Shape: { [unitNumber]: { vehicleId, display, savedAt } }.
  volvoVehicleIds:      () => path.join(P.dataDir, 'volvo_vehicle_ids.json'),
  // DBR DATA (Daily Call) — cached result of the last AFP QuickSight scrape.
  // The QuickSight scraper was removed 2026-11-24; these files are no longer written. Only the
  // legacy (dbr.fleetData off) Just Me DBR lookup still reads them.
  // Shape: { ok, domicile:[{domicile,uptimePct,unitsUnavailable}],
  //          scac:[{scac,domicile,uptimePct,unitsUnavailable}], scrapedAt, error? }.
  quicksightDbr:        () => path.join(P.dataDir, 'quicksight_dbr.json'),
  // DBR DATA (Daily Call) — DSP section cache. Shape: { ok,
  // scac:[{scac,uptimePct,unitsUnavailable,unitsUnavailableEstimated,assetCount,downtimePct}],
  // scrapedAt, error? }.
  quicksightDbrDsp:     () => path.join(P.dataDir, 'quicksight_dbr_dsp.json'),
  // Fleet DBR (Daily Call, 2026-11-10) — 24-column DBR built from fleetData. See src/dbr/fleet-dbr.js + src/ipc/fleet-dbr.js.
  // Shape: { version:2, day:'YYYY-MM-DD', builtAt, fleetSyncedAt, rows:[builder row], conflicts:[..],
  //          drafts:{ [key]: v3 { version:3, unitNotes:{<6 Details, fasActions, support>:string},
  //            sheet:{<same ids>:string (validated sheet cells, the only overlaid cells)}, sheetDrops:{id:code},
  //            sheetSkipped, sources, flags, disagreements,
  //            etcUnits, etcDisagreements, etcOverrides, provenance, unverifiedNames, unboundDates, coverageFilled,
  //            dropped, dropReasons, mode, calls, mapRetries, rounds, reviewSkipped, identity:{alias,names,fasTagged},
  //            draftedAt, unitsHash, evidenceHash }
  //            | v2 / v1 (read only, 'format'-stale, never overlaid) } }.  Day-scoped.
  //          A snapshot with version !== 2 reads as absent (rebuilt).
  fleetDbrSnapshot:     () => path.join(P.dataDir, 'fleet_dbr_snapshot.json'),
  // Shape: { version:1, fasName:'' (persists across days), day:'YYYY-MM-DD', rows:{ [key]: { [colId]: string } } }.
  fleetDbrEdits:        () => path.join(P.dataDir, 'fleet_dbr_edits.json'),
  // Daily Tasks / Action Board (2026-10) — replaces the former Workflow
  // Intelligence recorder/library (Phase 8, removed). The "Workflow AI" tab is
  // now an AI-generated + manual daily task board. See src/ipc/daily-tasks.js.
  // Shape: { ai: [task], manual: [task], lastGeneratedDay, lastGeneratedAt }.
  // task: { id, source:'ai'|'manual', text, unitId?, action?, urgency?,
  //         due?, done, dismissed, createdAt, resolvedAt?, dedupeKey }.
  dailyTasks:           () => path.join(P.dataDir, 'daily_tasks.json'),

  // Slack Partner Auto-Reply (2026-07-21) -- see src/scrapers/slack_channel_watch.js
  slackChannelWatchConfig: () => path.join(P.dataDir, 'slack_channel_watch_config.json'),

  // Cloud Companion phone chat bridge (2026-07-24)
  cloudCompanion: () => path.join(P.dataDir, 'cloud_companion.json'),
  cloudCompanionPendingConfirm: () => path.join(P.dataDir, 'cloud_companion_pending_confirm.json'),
  slackJustMePendingConfirm: () => path.join(P.dataDir, 'slack_justme_pending_confirm.json'),
  slackChannelReplies:     () => path.join(P.dataDir, 'slack_channel_replies.json'),
  slackDMAutoReplyConfig:  () => path.join(P.dataDir, 'slack_dm_autoreply_config.json'),
  slackDMReplies:          () => path.join(P.dataDir, 'slack_dm_replies.json'),
  // RELIABILITY FIX (2026-09-02): slackDMThreadReplyCount was saved/loaded by
  // slack_dm_autoreply.js but never registered here — so store.load threw and
  // the thread-reply baseline cold-started on every launch. Registered now.
  slackDMThreadReplyCount: () => path.join(P.dataDir, 'slack_dm_thread_reply_count.json'),
  // Slack inbound pipeline reliability stores (2026-09, slack_inbound_support.js):
  //   - contact-save failures that need attention (surfaced in system health)
  //   - temporary send-block registry (restricted_action, with recheck TTL)
  //   - structured per-message lifecycle / activity history
  slackContactSaveFailures: () => path.join(P.dataDir, 'slack_contact_save_failures.json'),
  slackSendBlocks:          () => path.join(P.dataDir, 'slack_send_blocks.json'),
  slackInboundLifecycle:    () => path.join(P.dataDir, 'slack_inbound_lifecycle.json'),
  // Digital FAS agent (2026-09-02) — see src/orcha/fas/*.
  // Sender profiles (seeded from contacts), persistent case memory, FAS
  // playbook, knowledge-draft review queue, and agent config/audit.
  slackSenderProfiles:     () => path.join(P.dataDir, 'slack_sender_profiles.json'),
  fasCases:                () => path.join(P.dataDir, 'fas_cases.json'),
  fasPlaybook:             () => path.join(P.dataDir, 'fas_playbook.json'),
  fasKnowledgeDrafts:      () => path.join(P.dataDir, 'fas_knowledge_drafts.json'),
  fasConfig:               () => path.join(P.dataDir, 'fas_config.json'),
  fasAuditLog:             () => path.join(P.dataDir, 'fas_audit_log.json'),
  // Unified AI Core structured trace (2026-10, spec #9) — one operational trace
  // per AiCore request (source, actor, task, tools, evidence sources+freshness,
  // latency, fallbacks, validation, action proposals/outcomes, verification,
  // errors, optional later operator correction). Bounded ring, newest-first.
  // Kept SEPARATE from fasAuditLog so this additive layer never competes with
  // the FAS audit behavior the app already relies on. See src/ai/trace.js.
  aiTraceLog:              () => path.join(P.dataDir, 'ai_trace_log.json'),
  // Unified AI Core durable memory (2026-10, spec #4) — concise, structured,
  // retrieval-oriented memories by category (unit/vendor/site/workflow/
  // correction/operator_preference/contact_comm). Holds NET-NEW ai_inferred and
  // operator_confirmed memories; it does NOT replace the existing memory sources
  // (orchaCorrections, orchaVendorRules, vendorHistory, fasCases, notesStore),
  // which the memory service also reads and ranks. Operator-confirmed memory
  // always outranks ai_inferred. See src/ai/memory.js.
  aiMemory:                () => path.join(P.dataDir, 'ai_memory.json'),
  aiEvidenceCache:         () => path.join(P.dataDir, 'ai_evidence_cache.json'), // Phase 6: dedup cache for processed attachments/URLs (compact extraction only)
  wrCommitOnce:            () => path.join(P.dataDir, 'wr_commit_once.json'), // idempotency guard for operator-consented one-shot WR commits
  fleetFreshness:          () => path.join(P.dataDir, 'fleet_freshness.json'), // last successful fleet build { lastOkAt, lastOkCount } (health/fleet-freshness.js)
  // Unified AI Core durable action receipts (2026-10, spec §19) — one durable
  // record per executed production action: type, entity, requester, approver,
  // executing instance, fencing token, timings, source read-back, verified
  // flag. AI replies reference the executor result via these; never assume
  // success. Bounded ring. See src/ai/actions.js.
  aiActionReceipts:        () => path.join(P.dataDir, 'ai_action_receipts.json'),
  // Digital FAS coverage profile (2026-09) — Zila's assigned coverage derived
  // from the distinct operators (SCAC/carrier) + domiciles present in the
  // authoritative synced fleetData. Verified-vs-stale tracked; refreshed on
  // startup/sync/schedule/manual; stale coverage is preserved, never wiped by
  // an empty/failed refresh. See src/orcha/fas/coverage.js.
  fasCoverage:             () => path.join(P.dataDir, 'fas_coverage.json'),
  // Digital FAS shared inbound-message claim ledger (2026-09, spec v2) — the
  // durable, atomic exactly-once owner registry for every inbound Slack message
  // keyed by channelId|ts|threadTs. Acquired BEFORE either engine (Digital FAS
  // or legacy) processes, so the two can never respond concurrently, a retry
  // cannot duplicate, and a restart cannot resend an already-delivered reply.
  // Claims carry a lease so a crashed in-flight claim is recoverable. See
  // src/orcha/fas/inbound-claim.js.
  fasInboundClaims:        () => path.join(P.dataDir, 'fas_inbound_claims.json'),
  // Digital FAS versioned DOT/FMCSA compliance knowledge source (2026-09) —
  // searchable regulation records (jurisdiction, reg id, equipment, requirement,
  // effective + last-verified dates, authoritative source, FAS interpretation).
  // Seeded from a bundled baseline; correctable/extendable. Compliance
  // conclusions must be evidence-gated against this source, never invented.
  // See src/orcha/fas/compliance.js.
  fasCompliance:           () => path.join(P.dataDir, 'fas_compliance.json'),
  fasApprovalQueue:        () => path.join(P.dataDir, 'fas_approval_queue.json'),
  fasIdempotency:          () => path.join(P.dataDir, 'fas_idempotency.json'),
  fasMigrationLog:         () => path.join(P.dataDir, 'fas_migration_log.json'),
  contactsBackup:          () => path.join(P.dataDir, 'contacts_backup.json'),
  slackSenderProfilesBackup: () => path.join(P.dataDir, 'slack_sender_profiles_backup.json'),
  fasMigrationBackup_v1:   () => path.join(P.dataDir, 'fas_migration_backup_v1.json'),
  contactsTombstones:      () => path.join(P.dataDir, 'contacts_tombstones.json'),
  contactAuditLog:         () => path.join(P.dataDir, 'contact_audit_log.json'),         // permission-relevant contact changes, ring 1000, newest first (device-local)
  emailLastSnapshot:       () => path.join(P.dataDir, 'email_last_snapshot.json'),
  proactiveAlertHistory:  () => path.join(P.dataDir, 'proactive_alert_history.json'),
  proactiveLastScores:   () => path.join(P.dataDir, 'proactive_last_scores.json'),
  // Context-aware assistant (2026-11). See src/orcha/awareness/*.
  assistantUnitSnapshots: () => path.join(P.dataDir, 'assistant_unit_snapshots.json'), // { version:1, units:{ id:{l,r,c,st,sd,ss,sr,v,w,e,x,n,nl,a,seen} } }
  assistantChangeDigest:  () => path.join(P.dataDir, 'assistant_change_digest.json'),  // { digests:[{id,at,source,entries:[{u,k,f,t,text,wr}]}] } max 10 / 200 entries
  assistantActionLog:     () => path.join(P.dataDir, 'assistant_action_log.json'),     // { actions:[{at,type,unit,wr,detail,actor}] } ring 50
  aiVerifyLog:            () => path.join(P.dataDir, 'ai_verify_log.json'),            // { version:1, counter:{day,checked,corrected,unverified}, entries:[{id,at,source,kind,ref,via,verdict,badge,passes,ms,hold,reason,outbound,issues,checks,before?,after?}] } ring 300
  assistantNoteLedger:    () => path.join(P.dataDir, 'assistant_note_ledger.json'),    // { initializedAt, sourceBaseline:{src:atMs}, keys:{key:atMs}, slackPosts:[atMs] } 30d prune
  assistantNotesFeed:     () => path.join(P.dataDir, 'assistant_notes_feed.json'),     // { notes:[note], lastSeenAt } max 50
  // FAS escalation alert (src/fas-escalation/alert.js): last-seen FAS-escalated unit+WR set.
  fasEscalationSeen:      () => path.join(P.dataDir, 'fas_escalation_seen.json'),      // { initializedAt, updatedAt, seen:{'<unit>|<wrId>':{unit,wr,firstSeenAt,inAppAt,slackAt,slackTries}} }
  // Telemetry (Phase 2a, 2026-11). See src/telemetry/index.js. Device-local.
  telemetryRollup:        () => path.join(P.dataDir, 'telemetry_rollup.json'),        // { version:1, rollups:[…] } max 96 (15-min windows)
  // Production backend scheduler (2026-08) — durable job ledger for SharePoint
  // push + scheduled OWA email jobs. See src/scheduler/ledger.js. Owns job
  // state machine, idempotency keys, expiring leases, completed-slot keys,
  // and per-scope snapshot bookkeeping. The immutable versioned migration
  // backup is stored under schedulerLedgerBackup_v1.
  schedulerLedger:         () => path.join(P.dataDir, 'scheduler_ledger.json'),
  schedulerLedgerBackup_v1: () => path.join(P.dataDir, 'scheduler_ledger_backup_v1.json'),
  // Dual-instance coordination — the local coordination-store backend.
  // clusterLeadership holds the single leadership record (leader, fencingToken,
  // lease expiry, mode, heartbeat); it is SQLite-backed so compare-and-set
  // acquire/renew is atomic exactly like the scheduler ledger. clusterEventLog
  // is the append-only incremental-sync log (shared-operational key changes).
  // clusterSyncVersions is the per-key { key: version } sidecar for the sync
  // engine's last-writer-wins conflict resolution (Stage 4).
  clusterLeadership:       () => path.join(P.dataDir, 'cluster_leadership.json'),
  clusterEventLog:         () => path.join(P.dataDir, 'cluster_event_log.json'),
  clusterSyncVersions:     () => path.join(P.dataDir, 'cluster_sync_versions.json'),
  // OWA Inbox Triage (2026-10) — see src/scrapers/owa_reader.js + email_triage.js.
  // Config shape: { enabled, maxEmails, autoApplyUnitUpdates, scanOnOpen,
  //   lastRunAt }. (Reading the inbox + AI triage; all mailbox/DM mutations are
  //   still confirm-gated.)
  emailTriageConfig:       () => path.join(P.dataDir, 'email_triage_config.json'),
  // Triage results — the last read + AI-triaged inbox. Per-email records keep a
  // STABLE id (OWA internetMessageId / conversationId) so the per-email "Reply"
  // option persists across new mail and app restarts (an older email's reply
  // option never disappears just because newer mail arrived). Shape:
  //   { emails: [ { id, from, fromName, subject, receivedAt, importance,
  //       summary, replySuggested, replyDraft?, replyState, attachments:[{name,
  //       type,understood}], unitRefs:[{unit, update, ready}], triagedAt } ],
  //     ranAt, authBlocked? }.
  emailTriageResults:      () => path.join(P.dataDir, 'email_triage_results.json'),
  // Deletion learning (2026-10) — records sender/subject patterns the user
  // DELETES vs KEEPS so the AI triage leans toward their real junk habits and
  // never re-suggests deleting something they chose to keep. Shape:
  //   { deleted: { '<senderKey>': {count,lastAt,samples:[subj..]} },
  //     kept:    { '<senderKey>': {count,lastAt} },
  //     keywords:{ deleted:{word:count}, kept:{word:count} } }.
  emailTriageLearning:     () => path.join(P.dataDir, 'email_triage_learning.json'),
  // Email as a canonical EVIDENCE source (2026-10, Digital FAS) — per-unit
  // email evidence items (spec §6 shape) keyed by equipmentId, newest-first,
  // bounded. Feeds canonical reconcile / Split View; never an independent
  // truth system. Shape: { '<equipmentId>': [ { source:'email', field, value,
  //   observedAt, messageId, conversationId, sender, informationType,
  //   usedInConclusion, isConflict } ] }.
  emailEvidence:           () => path.join(P.dataDir, 'email_evidence.json'),
  // Email Triage Intelligence (default-OFF flags, src/email-intel/*, see
  // src/email-intel/stores.js). These files are created ONLY on the first scan
  // with the flags ON; with flags OFF nothing reads or writes them. Every
  // document carries `version: 1`; a reader seeing a newer version is read-only.
  // Config: user-editable identity, folders, caps, policy (thresholds raise-only).
  //   { version:1, me:{names,addresses,distributionLists,fasName?}, folders:null|[..],
  //     caps:{maxEmails,maxOpen,aiCalls,lookbackDays}, minConfidence, banners:[..],
  //     attachments:{...}, aiConcurrency, mailboxTzVerified, sentFolder }.
  emailIntelConfig:        () => path.join(P.dataDir, 'email_intel_config.json'),
  // Per-folder cursors, rotation, scan state and OWA auth outcome.
  //   { version:1, folders:{ '<folder>':{ seenRows:[..LRU 300], caughtUp, backlog, lastReadAt, ... } },
  //     rotation:0, scan:{ current:null|{..}, last:null|{..} }, owaAuth:null|{..} }.
  emailIntelCheckpoints:   () => path.join(P.dataDir, 'email_intel_checkpoints.json'),
  // Message event ledger + thread index (stripped content, analysis). 1,500 msgs / 30 d, 8 MB cap.
  //   { version:1, messages:{ '<messageKey>':MessageRecord }, byConv:{ '<conversationKey>':[messageKey..] } }.
  emailIntelMessages:      () => path.join(P.dataDir, 'email_intel_messages.json'),
  // Durable "My Email Actions" items and question states.
  //   { version:1, items:{ '<actionId>':ActionItem }, questions:{ '<questionId>':QuestionState } }.
  emailIntelActions:       () => path.join(P.dataDir, 'email_intel_actions.json'),
  // Fact dedupe + provenance for unit-timeline writes (4,000 entries).
  //   { version:1, entries:{ '<factKey>':{ state:'pending'|'applied'|.., provenance.. } } }.
  emailIntelTimelineLedger: () => path.join(P.dataDir, 'email_intel_timeline_ledger.json'),
  // Staged facts awaiting review (uncertain, stale, conflicting, low confidence).
  //   { version:1, items:{ '<stagedId>':StagedItem } }.
  emailIntelStaged:        () => path.join(P.dataDir, 'email_intel_staged.json'),
  // Send attempts and reconcile history (never blindly resend).
  //   { version:1, attempts:{ '<attemptId>':SendAttempt } }.
  emailIntelSends:         () => path.join(P.dataDir, 'email_intel_sends.json'),
  // Relay ↔ Offsite reconcile (2026-10) — see src/scrapers/relay_reconcile.js.
  // Config: { enabled, autoPostToRelay (MODE A vs MODE B), staleDays,
  //   maxUnitsPerSync, minConfidence }.
  relayReconcileConfig:    () => path.join(P.dataDir, 'relay_reconcile_config.json'),
  // MODE B staging queue: Relay-comment / dealer-ask posts awaiting an explicit
  // confirm before they are written to the real AAP work request. Shape:
  //   { items: [ { id, equipmentId, serviceUrl, kind:'gap-fill'|'dealer-ask',
  //       text, decision, stagedAt, state:'pending'|'posted'|'dismissed' } ] }.
  relayReconcilePending:   () => path.join(P.dataDir, 'relay_reconcile_pending.json'),
  // Full pre-change copy of relayReconcilePending, written by
  // relay_reconcile_apply.expireStalePending before it expires stale items.
  //   { savedAt, reason:'expire-by-age', doc }
  relayReconcilePendingBackup: () => path.join(P.dataDir, 'relay_reconcile_pending.backup.json'),
  // Relay write approval queue (src/writes/write-gate.js): addComment /
  // createWorkOrder commits awaiting explicit user approval. Shape:
  //   { items: [ { id, kind, origin, unit, workRequestId, payload, preview,
  //       hash, aiDrafted, createdAt, state:'pending'|'sent'|'failed'|
  //       'rejected'|'not-approved'|'expired', memoryOnly? } ] }.
  relayWritesPending:      () => path.join(P.dataDir, 'relay_writes_pending.json'),
  // Dedup ledger so the same gap-fill / dealer-ask isn't re-staged or re-posted
  // on every 5-min rescan. Keyed by equipmentId -> { lastGapSig, lastAskSig, lastAt }.
  relayReconcileLog:       () => path.join(P.dataDir, 'relay_reconcile_log.json'),
  // Fleet Action Board execution config (2026-10) — per-action MODE A/B switch.
  // MODE A (default, all false) = the "Do it" button deep-links into the
  // existing confirm-gated flow. MODE B (true) = one-click execute behind a
  // single YES confirm. Shape: { autoExecute: { <action_slug>: bool } }.
  fleetActionConfig:       () => path.join(P.dataDir, 'fleet_action_config.json'),
  // Canonical state (2026-10) — the ONE AI-reconciled authoritative state
  // record per unit, the single source of truth every reasoning surface reads.
  // No new UI; a few key fields are mirrored onto fleetData rows so existing
  // panels can read it. Two-tier: a cheap deterministic baseline is computed
  // for EVERY unit each sync, upgraded by the AI reconcile for the units that
  // need deeper reasoning (down/offsite/stale), bounded like the reconcile
  // pass. The AI reconciles conflicts (AAP vs Relay vs Offsite) and records
  // which source it trusted + confidence — there is no hardcoded precedence.
  // See src/orcha/canonical_state.js. Shape:
  //   { units: { <equipmentId>: { equipmentId, status, situation, nextStep,
  //       source, confidence, stale, waitingOn, flags:[], aiReconciled,
  //       updatedAt } }, updatedAt, lastReconcileAt }.
  canonicalState:          () => path.join(P.dataDir, 'canonical_state.json'),
  // WBR weekly metric history (2026-10) — rolling per-ISO-Monday-week snapshots
  // of the per-site + fleet-total DOWN metrics (assets down, by-fuel, location
  // split, per-vendor, PM-flagged, canonical status mix). Captured on the first
  // sync of each week (Monday boundary) + on Generate WBR, latest-wins per week.
  // Powers the WBR's real Prior-Week / Trailing-6-Week comparison + unit
  // movement, replacing the former "enter manually" placeholder. See
  // src/orcha/wbr_snapshot.js. Shape: { weeks: [ { week:'YYYY-Www', weekStart,
  //   capturedAt, total:SiteMetrics, sites:{key:SiteMetrics} } ], updatedAt }.
  wbrHistory:              () => path.join(P.dataDir, 'wbr_history.json'),
  // Cached AI analysis for the unit-detail History tab's per-breakdown records
  // (2026-10). Keyed so a breakdown's analysis is generated once and reused on
  // every panel open. See src/ipc/misc.js 'breakdown-history:get' +
  // src/orcha/repair-history.js buildBreakdowns. Shape:
  //   { bySig: { '<sig>': { analysis, at } },
  //     summaries: { '<equipmentId>': { summary, sigKey, at } } }.
  breakdownAnalysis:       () => path.join(P.dataDir, 'breakdown_analysis.json'),
  // RCA (Root Cause Analysis custom form) submissions made through the Relay
  // template API, keyed by AAP WR id — drives the History-tab "RCA done" check.
  // Shape: { '<workOrderId>': { equipmentId, at, responseId, source:'app'|'aap', mode } }
  rcaSubmissions:          () => path.join(P.dataDir, 'rca_submissions.json'),
  // Stage 16: the leader's fleet domicile-filter list, shared via the cluster
  // sync engine so a promoted standby pulls/shows the SAME fleet scope as the
  // desktop app (device-specific settings stay local; only this list crosses).
  clusterFleetFilter:      () => path.join(P.dataDir, 'cluster_fleet_filter.json'),
  // Zoom AI studio (flags zoom.*, default OFF; local only, never SQLite or cluster-synced).
  // Shape: { version:1, links: { [meetingKey]: { topic, startIso, kind:'meeting'|'recording', targets:[{kind:'unit'|'carrier', id, linkedAt}] } } }
  zoomLinks:               () => path.join(P.dataDir, 'zoom_links.json'),
  // Shape: { version:1, consentAt:null|ISO, items: { [meetingKey]: { transcriptSha256, source:'portal'|'import', segmentCount, summary:{keyPoints,actionItems,decisions}, dropped, createdAt } } }
  zoomSummaries:           () => path.join(P.dataDir, 'zoom_summaries.json'),
  // Shape: { version:1, presets:[Preset] } (Preset per src/zoom/studio/preset-schema.js)
  zoomStudioPresets:       () => path.join(P.dataDir, 'zoom_studio_presets.json'),
  // Shape: { version:1, items:[{ id, name, kind:'background'|'overlay'|'avatar', file, thumb, w, h, bytes, addedAt }] }
  zoomStudioLibrary:       () => path.join(P.dataDir, 'zoom_studio_library.json'),
  // Shape: { version:1, launcherPath:null|string, launcherConfirmed:{ [sha256(path)]: ISO }, lastPresetId:null|string }
  zoomStudioConfig:        () => path.join(P.dataDir, 'zoom_studio_config.json'),
  // Shape: { version:1, host, port, exePath:null|string, hintShown, owned:{ sceneUuid, inputUuid, createdByFleet }, recovery:null|{ prevScene, vcamByFleet, at } } (never a password)
  zoomStudioObs:           () => path.join(P.dataDir, 'zoom_studio_obs.json'),
  // Contact Book redesign: live OEM Dealer Locator (src/dealers/*).
  // Shape: { version:1, fetchedAt, data:{dealers,assignments,sites,lastUpdated}, counts:{map,lastUpdated,totalOpen,fetchedAt}|null } (validated copy, offline fallback). Device-local.
  dealerLocatorCache:      () => path.join(P.dataDir, 'dealer_locator_cache.json'),
  // Shape: { version:1, entries:{ [normAddr]: {lat,lng,label,at} | {miss:true,at} } } cap 500. Device-local.
  geocodeCache:            () => path.join(P.dataDir, 'geocode_cache.json'),
  // Shape: { version:1, picks:{ [unitId]: {dealerKey,name,setAt,journeyKey} } } cap 2000. Shared.
  dealerPicks:             () => path.join(P.dataDir, 'dealer_picks.json'),
  // Shape: { version:1, byKey:{ [dealerKey]: {on,st,stars,note,name,setAt} } } cap 2000. Shared.
  dealerFlags:             () => path.join(P.dataDir, 'dealer_flags.json'),
  // Shape: { version:1, capacity, lessBy, starsUp, tieMi, pickMaxAgeMin }. Shared.
  dealerSettings:          () => path.join(P.dataDir, 'dealer_settings.json'),
  // Shape: { [wb.path]: { siteId, driveId, itemId, name, resolvedAt } }. GRASP SharePoint id cache. Device-local.
  spGraspIds:              () => path.join(P.dataDir, 'sp-grasp-ids.json'),
  // Shape: { version:1, byFollowup:{ [id]: record } } cap 500. Shared.
  dealerPickResults:       () => path.join(P.dataDir, 'dealer_pick_results.json'),
  // Shape: { version:1, byVin:{ [VIN]: {fuel:'CNG'|'Diesel'|'EV'|null, raw, at, src:'AAP'|'VIN'} }, byAaid:{ [aaid]: {...} } } cap 5000 each, never expires (fuel does not change). Device-local.
  vinFuelCache:           () => path.join(P.dataDir, 'vin_fuel_cache.json'),
  // Shape: { version:1, bySite:{ [SITE]: { primary:{vendor,ruleName,autoAssignable,source:'VRE'|'RCA',unitId,area,at}|null, byArea:{ [AREA]:{vendor,ruleName,source,unitId,at} } } } } caps 500 sites / 20 areas. Shared.
  sitePrimaryVendors:     () => path.join(P.dataDir, 'site_primary_vendors.json'),
  // Shape: { version:1, legacyProfiles:{done,at,result}, manualLocks:{done,at,locked}, vendorWipe:{done,at,backupDir,removed,keptSlackIdVendors,kept:{slack,domicile,other}} }. One marker per one-time Contact Book migration step. Device-local (each host runs and verifies its own migration).
  contactsMigrationState: () => path.join(P.dataDir, 'contacts_migration_state.json'),
  // Shape: { version:1, ownTeamId, schema:{fetchedAt, ok, fields:[{id,label}]}, byTeam:{ [teamId]: {ok, name, domain, at} } } cap 300 teams. Device-local (each host asks Slack itself).
  slackTeamCache:         () => path.join(P.dataDir, 'slack_team_cache.json'),
  // Shape: { version:1, doneVersion, lastRunAt, lastResult:{total,done,failed,skipped} }. Guards the one automatic metadata backfill. Device-local.
  slackBackfillState:     () => path.join(P.dataDir, 'slack_backfill_state.json'),
  // Shape: { version:1, lastTickAt, lastResult:{due,checked,failed} }. Informational state of the 7-day re-check. Device-local.
  contactRecheckState:    () => path.join(P.dataDir, 'contact_recheck_state.json'),
  // Shape: { version:1, byId:{ [SLACKID]: { [72|192]: {url,hash,file,bytes,fetchedAt} | {url,failedAt,failCount} | {rejectedHost,url,failedAt,failCount} } } } cap 5000 ids. Photo files live in <dataDir>/avatars. Device-local.
  slackAvatarIndex:       () => path.join(P.dataDir, 'slack_avatar_index.json'),
};

function _resolvePath(name) {
  if (REGISTRY[name]) return REGISTRY[name]();
  // Bug B fix: absolute-path fallback removed.
  // If you need a new store, add it to REGISTRY above.
  throw new Error(`Unknown store: "${name}" — add it to REGISTRY in store/index.js`);
}

// ── Critical transactional state → SQLite ───────────────────────────────────
// These store keys hold exactly-once / lease / idempotency ledgers whose
// correctness depends on crash-atomic writes and race-free read-modify-write —
// guarantees the JSON file store cannot give (a crash mid-write can tear the
// whole document; a non-mutexed load→save can let two callers both "win").
//
// For these keys ONLY, load/save/exists/delete and update/updateAsync route
// through the built-in SQLite engine (store/sqlite_engine.js, backed by
// node:sqlite). The whole-document contract is preserved byte-for-byte: each
// key is one JSON document, now stored as one atomic row instead of a file. No
// caller changes; inbound-claim.js, scheduler/ledger.js, fas/executor.js and
// their tests keep calling store.* exactly as before.
//
// If the runtime lacks node:sqlite, the engine reports unavailable and we fall
// back to the JSON file store transparently — the app never hard-fails.
const SQLITE_KEYS = new Set([
  'schedulerLedger',
  'schedulerLedgerBackup_v1',
  'clusterLeadership',   // atomic CAS for the leadership lease / fencing token
  'fasInboundClaims',
  'fasIdempotency',
]);

let _sqlite = null;
function _engine() {
  if (_sqlite === null) {
    try { _sqlite = require('./sqlite_engine'); } catch (_) { _sqlite = false; }
  }
  return _sqlite || null;
}

// ── Post-write hook (dual-instance sync, Stage 9) ───────────────────────────
// A consumer (the cluster) can register a callback invoked AFTER every
// successful save(). This lets the leader auto-publish shared-operational key
// changes to the coordination event log WITHOUT every write call site knowing
// about the cluster — and WITHOUT the store taking a hard dependency on the
// cluster module (which would be a require cycle: cluster → store). The hook is
// best-effort and fully swallowed: a sync-publish failure must NEVER break a
// local store write. No-op until the cluster registers one (so the legacy
// single-host app is unaffected).
let _onWrite = null;
function setWriteHook(fn) { _onWrite = (typeof fn === 'function') ? fn : null; }
function _fireWriteHook(key) {
  if (!_onWrite) return;
  try { _onWrite(key); } catch (_) { /* never let sync break a write */ }
}

// ── Per-key write generation (Phase 8 worker isolation) ─────────────────────
// In-process, per-key monotonic counter bumped AFTER every successful write
// (save / update / updateAsync / delete). Lets canonical_runner detect that
// another writer committed to fleetData / canonicalState during an isolated
// worker's compute round-trip, so a stale worker result is discarded (§2.1 of
// the design). It is NOT persisted: a fresh process starts every key at 0. A
// throwing write never bumps (the bump follows the successful write only).
const _gen = new Map();
function _bump(key) { _gen.set(key, (_gen.get(key) || 0) + 1); }
function generation(key) { return _gen.get(key) || 0; }

// True when `name` should be served by SQLite AND the engine is actually
// available on this runtime. Any failure path falls back to JSON files.
function _useSqlite(name) {
  if (!SQLITE_KEYS.has(name)) return false;
  const eng = _engine();
  try { return !!(eng && eng.isAvailable()); } catch (_) { return false; }
}

// One-time import of a pre-existing JSON document into SQLite on first touch.
// If the key already has a SQLite row, this is a no-op. If a legacy JSON file
// exists and SQLite has no row yet, copy the JSON doc in (the JSON file is left
// in place as an automatic, untouched backup of the pre-migration state).
const _migratedKeys = new Set();
function _migrateJsonToSqlite(name) {
  if (_migratedKeys.has(name)) return;
  _migratedKeys.add(name);
  const eng = _engine();
  if (!eng) return;
  try {
    if (eng.hasDoc(name)) return; // already in SQLite
    const filePath = _resolvePath(name);
    if (!fs.existsSync(filePath)) return; // nothing to import
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return;
    let parsed;
    try { parsed = JSON.parse(raw); } catch (_) {
      // Try the .bak from the JSON store's own recovery path.
      const bak = filePath + '.bak';
      if (!fs.existsSync(bak)) return;
      try { parsed = JSON.parse(fs.readFileSync(bak, 'utf8')); } catch (_) { return; }
    }
    eng.writeDoc(name, parsed);
    logger.info('migrated transactional store "' + name + '" from JSON into SQLite');
  } catch (e) {
    logger.warn('migration of "' + name + '" into SQLite failed (keeping JSON): ' + e.message);
  }
}

/**
 * load(name, defaultValue?) — reads and parses JSON, returns default on any error
 */
function load(key, fallback) {
  if (_useSqlite(key)) {
    _migrateJsonToSqlite(key);
    try {
      const doc = _engine().readDoc(key);
      if (doc !== undefined) return doc;
      return fallback !== undefined ? fallback : null;
    } catch (e) {
      logger.warn('SQLite load("' + key + '") failed, falling back to JSON: ' + e.message);
      // fall through to the JSON path below
    }
  }
  const filePath = _resolvePath(key);
  if (!fs.existsSync(filePath)) return fallback !== undefined ? fallback : null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return fallback !== undefined ? fallback : null;
    return JSON.parse(raw);
  } catch (e) {
    // Corrupted JSON — try backup
    const bakPath = filePath + '.bak';
    if (fs.existsSync(bakPath)) {
      try { return JSON.parse(fs.readFileSync(bakPath, 'utf8')); } catch (_) {}
    }
    console.error('[store] Corrupted file:', filePath, e.message);
    return fallback !== undefined ? fallback : null;
  }
}

/**
 * save(name, data) — atomic write (write to .tmp then rename)
 */
function save(key, data) {
  if (_useSqlite(key)) {
    _migrateJsonToSqlite(key);
    try { _engine().writeDoc(key, data); _bump(key); _fireWriteHook(key); return; }
    catch (e) {
      logger.warn('SQLite save("' + key + '") failed, falling back to JSON: ' + e.message);
      // fall through to the JSON path below
    }
  }
  const filePath = _resolvePath(key);
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const tmpPath = filePath + '.tmp';
  const bakPath = filePath + '.bak';
  // BUG FIX (2026-07-14): load()'s corruption-recovery path below reads
  // `filePath + '.bak'` on a JSON parse failure, but until this fix NOTHING
  // in the codebase ever wrote a .bak file (confirmed via full-repo grep --
  // exactly one hit for ".bak" anywhere, the read side below). That fallback
  // was dead code giving false confidence: ANY corrupted store (fleetData,
  // notesStore, relayCache -- every store in REGISTRY) would silently fall
  // straight through to the caller's default value with zero chance of
  // recovery, no matter how recently it had been saved successfully.
  // Snapshot the last known-good file to .bak before each overwrite --
  // best-effort; if this fails (e.g. first-ever save) proceed with the write
  // anyway, there's simply no prior version yet to preserve.
  if (fs.existsSync(filePath)) {
    try { fs.copyFileSync(filePath, bakPath); } catch (_) {}
  }
  try {
    const json = JSON.stringify(data, null, 2);
    fs.writeFileSync(tmpPath, json, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    // Cleanup temp file on failure
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw e;
  }
  _bump(key);
  _fireWriteHook(key);
}

/**
 * update(name, mergeFn) — read-modify-write with merge function
 * mergeFn receives current value and returns new value.
 * NOTE: This synchronous version has no concurrency protection. For async
 * contexts where multiple callers may update the same store concurrently,
 * use updateAsync() below which serializes access per-store.
 */
function update(name, mergeFn, defaultValue = {}) {
  if (_useSqlite(name)) {
    _migrateJsonToSqlite(name);
    try {
      // Whole read-modify-write inside ONE IMMEDIATE transaction: crash-atomic
      // and serialized against concurrent writers by SQLite itself.
      const eng = _engine();
      return eng.tx(() => {
        const cur = eng.readDoc(name);
        const current = (cur === undefined) ? defaultValue : cur;
        const updated = mergeFn(current);
        eng.writeDoc(name, updated);
        _bump(name);
        return updated;
      });
    } catch (e) {
      logger.warn('SQLite update("' + name + '") failed, falling back to JSON: ' + e.message);
      // fall through to the JSON path below
    }
  }
  const current = load(name, defaultValue);
  const updated = mergeFn(current);
  save(name, updated);
  return updated;
}

// ── Phase 3: Per-store async mutex for safe concurrent updates ──────────────
// Simple promise-chain lock: each updateAsync() call for the same store key
// waits for the previous one to finish before entering read-modify-write.
// No external dependencies, no deadlock risk (each chain link always resolves).
const _locks = {};

/**
 * updateAsync(name, mergeFn, defaultValue?) — serialized read-modify-write
 * Same as update() but guarantees that concurrent callers for the SAME store
 * key are serialized (second caller waits for first to finish).
 * mergeFn may be sync or async (its return value is awaited).
 */
async function updateAsync(name, mergeFn, defaultValue = {}) {
  // Chain onto any pending operation for this store key
  const prev = _locks[name] || Promise.resolve();
  let release;
  _locks[name] = new Promise(resolve => { release = resolve; });

  try {
    await prev; // wait for prior operation to complete
    // For SQLite-backed transactional keys, the per-key mutex above already
    // serializes callers in-process, so we don't need to hold a DB transaction
    // open across the (possibly async) merge — which node:sqlite's synchronous
    // transaction API can't do anyway. load() reads from SQLite; the final
    // save() is a single atomic row write (crash-atomic). Non-SQLite keys keep
    // the original JSON read-modify-write.
    const current = load(name, defaultValue);
    const updated = await mergeFn(current);
    save(name, updated);
    return updated;
  } finally {
    release(); // unblock next waiter
  }
}

function exists(name) {
  if (_useSqlite(name)) {
    try {
      _migrateJsonToSqlite(name);
      if (_engine().hasDoc(name)) return true;
      // Not in SQLite yet — a legacy JSON file still counts as "exists".
    } catch (_) {}
  }
  try { return fs.existsSync(_resolvePath(name)); } catch (_) { return false; }
}

function del(name) {
  if (_useSqlite(name)) {
    try { _engine().deleteDoc(name); } catch (e) {
      logger.warn('SQLite delete("' + name + '") failed: ' + e.message);
    }
    // Also remove any legacy JSON file so a later fallback can't resurrect it.
  }
  try { fs.unlinkSync(_resolvePath(name)); } catch (_) {}
  _bump(name);
}

module.exports = { load, save, update, updateAsync, exists, delete: del, REGISTRY, SQLITE_KEYS, setWriteHook, generation };
