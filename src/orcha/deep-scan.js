'use strict';
/**
 * deep-scan.js -- Orcha Deep Scan: AI Truth Layer [V-C]
 *
 * Fixes (2026-07-01):
 *   - Filter uses lifecycleState + lifecycleReason (atsState does not exist on merged rows)
 *   - existingNotes reads row.savedNotes first (catches mid-session manual edits before store)
 *   - repairStatus + primaryComponent now extracted from AI response and saved to notesStore
 *   - on-demand IPC path (payload has no uptakeCount/relayCount) handled gracefully
 *   - Per-unit 45s timeout so one hung AI call cannot stall entire batch
 *   - fullConversation raised to 3500 chars (relay data is rich)
 *   - AI response format extended: REPAIR_STATUS + PRIMARY_COMPONENT + SUMMARY + NOTE
 */

const logger = require('../utils/logger')('deep-scan');
const store  = require('../store');
const crypto = require('crypto');
const repairHistory = require('./repair-history');
const { verifyOptsFor } = require('./verify');
const TT = require('./timeline-text');

const UNIT_TIMEOUT_MS = 180000;

// relay-extract §14.6: timeline fact gate + self-review time bounds. The deadline runs from
// _processUnit entry (offsite scrape + draft); it is enforced only around the review call.
const TL_DEADLINE_MS = 150000;
const TL_REVIEW_MIN_MS = 45000;
const TL_REVIEW_CALL_MS = 60000;
let _factsWarned = false;

// A unit carries an extracted fact block (relay-extract): the AI-output stage runs only then.
function _hasFactBlock(u) {
  return !!u && ['relayFacts', 'offsiteFacts'].some((k) => u[k] && typeof u[k] === 'object' && Array.isArray(u[k].facts));
}
function _localYmd(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// Fingerprint the work-order facts that define a unit's current repair event.
// Used to gate the repair-history write so we only log a NEW history entry when
// a unit's WO data actually changed (root cause diagnosed, WR closed, new WR,
// vendor change) — not on every 5-min sync. Cheap: no AI call, just a hash.
function _woFingerprint(row) {
  const parts = [
    row.workRequestId, row.alternativeId, row.vendor, row.serviceState,
    row.issueDetails, row.cause, row.correction, row.created, row.completed,
    (row._plannedWRData && row._plannedWRData.serviceState) || '',
    (row._secondaryWRs || []).map(w => (w.workRequestId || '') + w.serviceState).join('|'),
  ];
  return crypto.createHash('sha1').update(parts.map(p => String(p || '')).join('\u0001')).digest('hex').slice(0, 16);
}

// Fingerprint of EVERYTHING the AI timeline is built from (2026-10-28). If a
// unit's inputs are unchanged since its last successful build, the full scan
// skips it — the 20-min pass used to re-send every down unit to the AI and
// rewrite notesStore ~every 40s with no new information. Includes today's date
// so each unit is still rebuilt at least once a day.
function _aiInputSig(u, ns) {
  const secs = Array.isArray(u._secondaryWRs) ? u._secondaryWRs : [];
  const parts = [
    new Date().toISOString().slice(0, 10),
    u.workRequestId, u.lifecycleState, u.lifecycleReason, u.vendor, u.serviceState,
    u.fullConversation || u.lastConversation || u.conversation || '',
    (u._plannedWRData && u._plannedWRData.fullConversation) || '',
    secs.map((w) => (w.workRequestId || '') + '|' + (w.fullConversation || '')).join('\u0002'),
    u.offsiteShopEventUrl || u.asistSrUrl || '', u.asistNotes || '',
    JSON.stringify((ns && ns.manualEntries) || null), JSON.stringify((ns && ns.hiddenEntries) || null),
  ];
  // Only when present, so rows without DTNA estimate PDFs keep their existing signature.
  if (u.dtnaEstimateText) parts.push(u.dtnaEstimateText);
  return crypto.createHash('sha1').update(parts.map((p) => String(p || '')).join('\u0001')).digest('hex').slice(0, 16);
}

// Deterministic tail (2026-10-28): the prompt says gap ranges go only BETWEEN
// actual events, but the AI sometimes appends a trailing "MM/DD-MM/DD -
// [no update logged]" after the last real update and sometimes doesn't, so the
// end of the timeline flipped on every rebuild. Enforce the rule in code.
function _stripTrailingGapFillers(text) {
  if (!text) return text;
  const lines = String(text).split('\n');
  while (lines.length && (/^\s*$/.test(lines[lines.length - 1]) || /\[no (update|activity) logged\]\s*$/i.test(lines[lines.length - 1]))) {
    if (lines.length === 1) break; // never strip the only line
    lines.pop();
  }
  return lines.join('\n');
}

// The deterministic post-processing chain applied to every AI timeline before
// it is stored or shown: manual entries merged back, hidden entries removed,
// meta lines cleaned (Next:/CONFLICT/PM-overdue), sorted, gap ranges
// recomputed against real event days (timeline + raw source threads), and
// trailing gap fillers stripped. Stored manualEntries are never modified.
function _finishTimeline(text, ns, row) {
  const n = ns || {};
  return _stripTrailingGapFillers(TT.reconcileGapRanges(
    _sortTimelineChronologically(TT.cleanTimelineMeta(_filterHiddenEntries(_mergeManualEntries(text, n.manualEntries), n.hiddenEntries))),
    row ? TT.sourceEventMds(row) : []));
}

// Deep-scan base batch size (units processed in parallel per batch). History:
// 5 → 3 on 2026-08-24 when the claude-code pool was 3 workers. The relay's
// Claude pool is now relay.getClaudePoolSize() — default 1 (env
// FLEET_CLAUDE_POOL / persisted orchaConfig.claudePoolSize, clamped 1–5) —
// while the Orcha WS lane runs up to relay MAX_CONCURRENT (5) asks. So with
// Orcha up, 3 is fine; with Orcha DOWN every ask falls to Claude and a batch of
// 3 queues behind a single worker while each unit holds an offsite scrape
// window open. perf.deepScanMatchPool (default OFF) caps the batch to the
// Claude pool in that case — see deepScanBatchSize().
const DS_BATCH_SIZE = 3;

// Pure: effective batch size. Unchanged base unless the flag is on AND the
// Orcha lane is down; then min(base, poolSize), never below 1.
function deepScanBatchSize({ base = DS_BATCH_SIZE, matchPool, orchaUp, poolSize } = {}) {
  if (!matchPool || orchaUp) return base;
  const pool = Math.floor(Number(poolSize)) || 1;
  return Math.max(1, Math.min(base, pool));
}

// Post-processing: strip dollar amounts AI may have included despite instructions
function _stripCosts(text) {
  if (!text) return text;
  return text
    .replace(/\s*\$[\d,]+\.?\d*\s*/g, ' ')   // Remove $X,XXX.XX
    .replace(/\s+at\s+\.\s*/g, '. ')          // "approved at ." → "approved."
    .replace(/\s+at\s+under\s/g, ' under ')   // "approved at under" → "approved under"
    .replace(/\s{2,}/g, ' ')                   // collapse double spaces
    .replace(/ \./g, '.')                      // space before period
    .trim();
}

function _withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('unit timeout: ' + label)), ms)),
  ]);
}

/**
 * runOrchaDeepScan(mergedRows, opts)
 * @param {Array}  mergedRows - All merged unit rows (mutated in place)
 * @param {object} opts       - { pushData, pushStatus, payload, uptakeCount, relayCount }
 */
// Cached offsite (ASIST/DTNA) notes are trusted for this long; older or
// undated → the timeline build re-scrapes live. Opening a unit always fetches
// fresh notes and rebuilds that unit right away (relay:refresh-unit).
const OFFSITE_CACHE_FRESH_MS = 2 * 60 * 60 * 1000;
function isOffsiteCacheFresh(u, now) {
  const t = u && u.asistScrapedAt ? new Date(u.asistScrapedAt).getTime() : NaN;
  if (!Number.isFinite(t)) return false;
  return ((now || Date.now()) - t) < OFFSITE_CACHE_FRESH_MS;
}

// Write back ONLY the entries this run changed, on top of what's on disk now.
// A deep-scan holds its own in-memory copy of notesStore for minutes; saving
// that whole copy would silently undo a concurrent single-unit rebuild (or a
// user edit) made in the meantime.
function _saveChangedNotes(notesStore, changedIds) {
  if (!changedIds || !changedIds.size) return;
  const disk = store.load('notesStore', {}) || {};
  for (const id of changedIds) disk[id] = notesStore[id];
  store.save('notesStore', disk);
}

// Phase 7 durable jobs: fleet passes (opts.durableScope === 'fleet') get a
// durable handle when jobs.deepScan.durable is on; everything else (and every
// path with the flags off) gets the NOOP handle and runs exactly as before.
async function runOrchaDeepScan(mergedRows, opts) {
  const { NOOP_HANDLE } = require('../jobs');   // side-effect-free require
  const jobRef = { job: NOOP_HANDLE, resumeSkipped: 0 };
  try {
    const out = await _runOrchaDeepScanBody(mergedRows, opts, jobRef);
    jobRef.job.complete({ processed: out && out.processed, improved: out && out.improved, resumeSkipped: jobRef.resumeSkipped });
    return out;                                  // the body's own object, untouched
  } catch (e) {
    jobRef.job.fail(e);
    throw e;                                     // same error object as today
  }
}

async function _runOrchaDeepScanBody(mergedRows, opts, jobRef) {
  const { pushData, pushStatus, payload } = opts;
  const uptakeCount = opts.uptakeCount || 0;
  const relayCount  = opts.relayCount  || 0;

  // V-C: orcha_ws lives in src/scrapers/
  // Use relay.ask for deep-scan (reliable, proven connection)
    const relay = require('../orcha/relay');
    const askOrcha = async (prompt, o) => {
      try {
        // Gateway source tag: full-fleet scan = low; forced/on-demand unit = normal.
        const source = opts.aiSource || (opts.force ? 'deep_scan_unit' : 'deep_scan');
        // {timeoutMs} (timeline self-review only): bounded call via relay.runWithTimeout; the
        // draft call passes no options and is unchanged.
        // Quick verify (fail-closed: these results become stored facts). verifyOptsFor is {} when verify is off.
        const verifyOut = {};
        const vo = verifyOptsFor(relay, 'deep-scan', verifyOut);
        const text = (o && o.timeoutMs > 0 && typeof relay.runWithTimeout === 'function')
          ? await relay.runWithTimeout((sig) => relay.ask(prompt, { signal: sig, source, ...vo }), { timeoutMs: o.timeoutMs, timeoutResult: null, source })
          : await relay.ask(prompt, { source, ...vo });
        if (verifyOut.verify && verifyOut.verify.hold === true) return { ok: false, error: 'verify-hold' };
        return text ? { ok: true, text } : { ok: false, error: 'empty response' };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    };

  // Effective batch size (perf.deepScanMatchPool, Phase 2b). Any probe error
  // falls back to the unchanged base batch.
  let _matchPool = false;
  try { _matchPool = require('../config/perf-flags').load().deepScanMatchPool; } catch (_) {}
  const _orchaUp = (() => { try { return !!relay.getStatus().backends.orcha; } catch (_) { return true; } })();
  const _poolSize = (() => { try { return relay.getClaudePoolSize(); } catch (_) { return DS_BATCH_SIZE; } })();
  const batchSize = deepScanBatchSize({ matchPool: _matchPool, orchaUp: _orchaUp, poolSize: _poolSize });
  if (batchSize !== DS_BATCH_SIZE) {
    logger.info('[DS] batch size ' + batchSize + ' (Orcha down, Claude pool ' + _poolSize + ')');
  }

  // relay-extract: extraction flags (read once per run) and the per-run self-review budget.
  let _xf = null;
  try { _xf = require('../config/perf-flags').loadExtract(); } catch (_) { _xf = null; }
  const _tlRun = { flags: _xf, budget: _xf && _xf.aiOutput ? { left: _xf.reviewMaxPerRun } : null };

  const notesStore = store.load('notesStore', {});
  const _changedIds = new Set(); // units whose notesStore entry this run changed

  // Filter: units that need attention
  // Uses lifecycleState + lifecycleReason — atsState does not exist on merged rows
  const unitsToProcess = mergedRows.filter(u => {
    const lc     = (u.lifecycleState  || '').toLowerCase();
    const reason = (u.lifecycleReason || '').toLowerCase();
    if (lc.includes('unavail') || reason.includes('offsite')) return true;
    // FINAL-UPDATE PASS (2026-10): a unit the user just flipped to Active after
    // picking it up still needs ONE more timeline regeneration so the closing
    // "ready for pickup / picked up / repairs completed" update actually lands.
    // Include units with RECENT offsite activity (enriched within ~2 days) even
    // once they're Active. The timeline quality-guard + manual-entry merge keep
    // this from clobbering anything; it just lets the final line through.
    try {
      if (u.asistScrapedAt) {
        const ageMs = Date.now() - new Date(u.asistScrapedAt).getTime();
        if (Number.isFinite(ageMs) && ageMs < 2 * 24 * 60 * 60 * 1000) return true;
      }
    } catch (_) {}
    return false;
  });

  // SKIP UNCHANGED (2026-10-28): drop units whose AI inputs are identical to
  // their last successful build. Never skipped: forced single-unit rebuilds
  // (opening a unit), units with no stored timeline yet, and units whose offsite
  // notes are stale but live-scrapable (the live re-scrape may bring news).
  const _skipped = [];
  if (!opts.force) {
    for (let k = unitsToProcess.length - 1; k >= 0; k--) {
      const u = unitsToProcess[k];
      const ns = notesStore[u.equipmentId] || {};
      if (!ns.timeline || !ns._dsInputSig) continue;
      const offUrl = u.offsiteShopEventUrl || u.asistSrUrl || '';
      const liveScrapable = /decisiv\.net/i.test(offUrl) || /dtna\.my\.site\.com\/Servicetracker\/s\/case\//i.test(offUrl);
      if (liveScrapable && !isOffsiteCacheFresh(u)) continue;
      if (ns._dsInputSig === _aiInputSig(u, ns)) { _skipped.push(u.equipmentId); unitsToProcess.splice(k, 1); }
    }
    if (_skipped.length) logger.info('[DS] skipping ' + _skipped.length + ' unit(s) with unchanged inputs since their last build');
  }

  // Phase 7: durable fleet pass (NOOP unless jobs.deepScan.durable is on).
  if (unitsToProcess.length > 0 && opts.durableScope === 'fleet') {
    jobRef.job = require('../jobs').begin({ type: 'deepScan', scopeKey: 'fleet' });
  }
  const job = jobRef.job;
  let k = 0;                                   // declared before the if: fresh jobs use 0
  if (job.resumed) {
    for (let j = unitsToProcess.length - 1; j >= 0; j--) {
      const u = unitsToProcess[j];
      const id = u.equipmentId;
      if (job.isUnitPoisoned(id) || job.isUnitDone(id, _aiInputSig(u, notesStore[id] || {}))) { unitsToProcess.splice(j, 1); k++; }
    }
    jobRef.resumeSkipped = k;
    if (k) logger.info('[DS] resume job ' + job.jobId + ' attempt ' + job.attempt + ': skipping ' + k + ' unit(s) completed before restart');
  }
  job.setCheckpoint({ total: unitsToProcess.length + k, resumeSkipped: k });   // no-op on NOOP

  logger.info('Orcha Deep Scan: processing ' + unitsToProcess.length + ' units...');
  pushStatus('\uD83E\uDDE0 Orcha analyzing ' + unitsToProcess.length + ' units...');
  let improved = 0;

  // Process in batches of 5 with per-unit timeout
  // BUG FIX (2026-07-16): loop advanced by 2 but each batch below slices 5
  // units (i, i+5) — overlapping windows caused most units to be sent to
  // the AI 2-3x each (verified live: units 124124/39309/39351/892476/39582
  // each processed 3x in a single 42-unit scan, several others 2x). No
  // dedup guard exists in _processUnit(), so every repeat run re-did the
  // full work (including a real offsite scrape + AI call) for zero
  // benefit — the later duplicate result just silently overwrote the
  // earlier one in notesStore. Advancing by 5 (matching the slice window)
  // restores the non-overlapping batching the comment above intends.
  const allResults = []; // collect all settled results across batches for post-scan detection
  job.start();
  for (let i = 0; i < unitsToProcess.length; i += batchSize) {
    const batch   = unitsToProcess.slice(i, i + batchSize);
    // Phase 7: PRE-processing input signatures (only when durable).
    const inSig = job.durable
      ? new Map(batch.map(u => [u.equipmentId, _aiInputSig(u, notesStore[u.equipmentId] || {})]))
      : null;
    job.unitsStarted(batch.map(u => u.equipmentId));
    const results = await Promise.allSettled(
      batch.map(u => _processUnit(u, notesStore, askOrcha, _tlRun))
    );
    allResults.push(...results);

    for (const r of results) {
      if (r.status !== 'fulfilled' || !r.value) {
        if (r.status === 'rejected') logger.warn('Deep scan unit failed: ' + (r.reason && r.reason.message));
        continue;
      }
      const val = r.value;

      // Save to notesStore
      let isChanged = false;
      const ns = notesStore[val.equipmentId] || {};

      // Apply results to the live row (same degraded-response guard as the
      // notesStore save below — don't let a placeholder clobber a good row value).
      const _isPlaceholderRow = (s) => {
        const t = (s || '').trim().toLowerCase();
        return !t || t === '[no activity logged]' || t.startsWith('no issue details') || t.startsWith('no activity');
      };
      const row = mergedRows.find(x => x.equipmentId === val.equipmentId);
      if (row) {
        if (val.summary && (!_isPlaceholderRow(val.summary) || _isPlaceholderRow(row.issueSummary))) {
          row.issueSummary = val.summary; row.issue = val.summary;
        }
        if (val.timeline) {
          // AI regenerates the timeline purely from raw vendor/WO comments -- it has no
          // awareness of previously manually-added lines. Merge them back in so a rescan
          // never silently discards user-entered timeline entries (immutable truth).
          const _rowTl = _finishTimeline(_stripCosts(val.timeline), ns, row);
          if (!_isPlaceholderRow(_rowTl) || _isPlaceholderRow(row.repairTimeline)) {
            row.repairTimeline = _rowTl;
          }
        }
        if (val.correctedNotes)     row.savedNotes = val.correctedNotes;
        if (val.repairStatus)       row.savedRepairStatus = val.repairStatus;
        if (val.primaryComponent)   row.savedPrimaryComponent = val.primaryComponent;
        row._orchaProcessed   = true;
        row._orchaProcessedAt = new Date().toISOString();
        // relay-extract: mirrors follow the offsite blocks the live enrich just wrote.
        if (_xf && _xf.enabled && _hasFactBlock(row)) require('../repair-intel/wo-facts').refreshRowFacts(row, _xf);
      }

      if (val.correctedNotes && val.correctedNotes !== 'none') {
        const prevNote    = ns.notes || '';
        const noteChanged = val.correctedNotes.toLowerCase() !== prevNote.toLowerCase();
        if (!prevNote || noteChanged) {
          ns.notes             = val.correctedNotes;
          ns._lastAiCorrection = new Date().toISOString();
          if (!prevNote) ns._autoGenerated = true;
          isChanged = true;
          improved++;
        }
      }

      // Save timeline + issueSummary to notesStore
      // Merge AI-regenerated timeline with prior manual entries so a rescan never
      // silently drops user-entered lines (immutable truth).
      //
      // QUALITY GUARD (2026-08-24): a DEGRADED AI response (empty timeline, or the
      // "[no activity logged]" / "No issue details available" placeholders) must NOT
      // overwrite a previously SUBSTANTIVE stored timeline/summary. Observed live:
      // unit 39546 had a good "Halo system hose / Parts ordered" timeline (1575ch)
      // that a later 195-char degraded scan replaced with "No issue details
      // available." That is the real "bad data replacing good data" the user saw.
      // If the AI genuinely has nothing this cycle, keep the last good value.
      const _isPlaceholder = (s) => {
        const t = (s || '').trim().toLowerCase();
        return !t || t === '[no activity logged]' || t.startsWith('no issue details') || t.startsWith('no activity');
      };
      const _prevTl = ns.timeline || '';
      if (val.timeline) {
        const _merged = _finishTimeline(val.timeline, ns, row);
        // Only accept the new timeline if it is NOT a placeholder, OR the stored
        // one is already empty/placeholder too (nothing better to protect).
        if (!_isPlaceholder(_merged) || _isPlaceholder(_prevTl)) {
          // Pre-WR history: lines dated before the current WR's created day
          // would be lost when the new WR's timeline replaces this one.
          const _carried = TT.carryPriorHistory({ prevTimeline: _prevTl, prevPrior: ns.priorHistory || '', newTimeline: _merged, createdIso: (row && row.created) || '', hiddenEntries: ns.hiddenEntries });
          if (_carried && _carried !== (ns.priorHistory || '')) { ns.priorHistory = _carried; isChanged = true; }
          if (row && ns.priorHistory) row.priorHistory = ns.priorHistory;
          ns.timeline = _merged;
          isChanged = true;
        } else {
          logger.info('[DS] ' + val.equipmentId + ' — keeping prior substantive timeline; new AI result was a placeholder ("' + _merged.slice(0, 40) + '")');
        }
      }

      if (val.summary) {
        // Same guard for issueSummary: don't let "No issue details available" clobber a real one.
        if (!_isPlaceholder(val.summary) || _isPlaceholder(ns.issueSummary)) {
          ns.issueSummary = val.summary;
          isChanged = true;
        }
      }

      // repairStatus/primaryComponent: allow a FRESH AI value to update a prior
      // AI value, but never override one the USER explicitly set. Prior code used
      // `!ns.repairStatus` which blocked ALL updates once any value existed —
      // meaning a stale AI status could never be refreshed. Track user-set via
      // _userSetRepairStatus/_userSetPrimaryComponent flags (set elsewhere when
      // the user edits); absent the flag, a stored value is AI-owned and updatable.
      if (val.repairStatus && !ns._userSetRepairStatus) {
        if (ns.repairStatus !== val.repairStatus) { ns.repairStatus = val.repairStatus; isChanged = true; }
      }
      if (val.primaryComponent && !ns._userSetPrimaryComponent) {
        if (ns.primaryComponent !== val.primaryComponent) { ns.primaryComponent = val.primaryComponent; isChanged = true; }
      }

      // ── Automatic 3-month repair-history entry ──────────────────────────
      // Reuse the AI's already-computed one-line summary (val.summary is the
      // root-cause-rewritten issue — e.g. "check engine light" becomes
      // "Diagnosis: failed clutch actuator" once the vendor diagnoses it).
      // NO extra AI call. Gate on a WO fingerprint so we only append a new
      // history event when the unit's work-order data actually changed, not
      // every sync — otherwise the list would fill with duplicate lines.
      if (row && val.summary && !_isPlaceholder(val.summary)) {
        try {
          const fp = _woFingerprint(row);
          if (ns._repairRefineHash !== fp) {
            repairHistory.addEvent(val.equipmentId, {
              date: new Date().toISOString().split('T')[0],
              summary: val.summary,
              vendor: row.vendor || '',
              duration: row.workDuration || '',
              outcome: val.repairStatus || 'in-progress',
            });
            ns._repairRefineHash = fp;
            isChanged = true;
          }
        } catch (_hErr) {
          logger.warn('[DS] repair-history write failed for ' + val.equipmentId + ': ' + _hErr.message);
        }
      }

      // Record the inputs this successful build used (computed AFTER processing,
      // since a live offsite re-scrape may have refreshed asistNotes on the row).
      if (row && val.timeline) {
        const _sig = _aiInputSig(row, ns);
        if (ns._dsInputSig !== _sig) { ns._dsInputSig = _sig; isChanged = true; }
      }

      if (isChanged) { notesStore[val.equipmentId] = ns; _changedIds.add(val.equipmentId); }
    }

    // Persist INCREMENTALLY after each group of 5 (not only at end of batch).
    // Each unit's timeline is independent, so there's no reason a finished
    // unit's result should wait on the rest of the batch. The deep-scan AI
    // queue can stall on a slow Orcha backend (observed 2026-08-24: batch hung
    // at unit 9/32 for 10+ min); a save-only-at-end design would lose every
    // already-computed timeline in that stall. Saving per-group means results
    // reach disk (and the UI on next push) as soon as they're generated.
    try {
      _saveChangedNotes(notesStore, _changedIds);
      // Phase 7: "done" only once notes are persisted. Guarded so the flags-off
      // path never builds or dereferences anything (inSig is null there).
      if (job.durable && inSig) job.unitsSettled(batch.map((u, idx) => {
        const r = results[idx]; const id = u.equipmentId;
        if (r && r.status === 'fulfilled' && r.value) return { key: id, status: 'done', sig: r.value.timeline ? (inSig.get(id) || null) : null };
        return { key: id, status: 'failed' };
      }));
      // Never push an EMPTY rows array -- the renderer would REPLACE the whole
      // fleet with [] and zero the grid. Only push when we actually have rows.
      if (pushData && typeof pushData === 'function' && Array.isArray(mergedRows) && mergedRows.length) {
        // Stamp a FRESH syncedAt so the main-process _pushData stale-guard
        // (drops pushes older than the last) never rejects this enriched push.
        // Reusing the load-time payload.syncedAt made the deep-scan + Uptake
        // re-merge pushes get dropped behind each other, so the grid never got
        // the merged risk scores / PM (the priority drawer, on a different path,
        // did). now() keeps the latest enrichment winning.
        pushData({ ...payload, rows: mergedRows, syncedAt: new Date().toISOString(), _partial: 'deep-scan' });
      }
      logger.info('[DS] Incremental save after ' + Math.min(i + batchSize, unitsToProcess.length) + '/' + unitsToProcess.length + ' units');
    } catch (e) {
      logger.warn('[DS] Incremental save failed: ' + e.message);
    }
  }

  // Final save (idempotent — captures any last-group changes).
  _saveChangedNotes(notesStore, _changedIds);

  // ── Repair-complete detection ─────────────────────────────────────────────
  // After processing timelines, check each unit's latest entries for
  // completion signals. Notify the user immediately so they can flip the unit
  // back to available. Fires once per unit per day (localStorage gate) to
  // avoid repeat notifications on subsequent scan cycles.
  const REPAIR_DONE_RE = /\b(repair[s]?\s+(complete[d]?|finished|done)|ready\s+for\s+(pickup|release|return)|road[- ]?test(ed)?|release[d]?\s+(back\s+to|to)\s+(fleet|service|active)|complete[d]?\s+and\s+(ready|released)|flip(ped|ping)?\s+(to|back)\s+(a\/h|available|active)|unit\s+(returned|released|flipped)|work\s+complete[d]?)/i;
  const _today = new Date().toISOString().slice(0, 10);
  const _repairDoneUnits = [];
  // Repair timeline §11.2 (MF-2): the notice needs a credible completion. The Decisiv case cache is
  // read once per run; a sentence that only asks or reports a request is never a completed repair.
  const CE = require('../autopilot/completion-evidence');
  const FL = require('../autopilot/fu-ledger');
  let _dcCache = {};
  try { _dcCache = store.load('decisivCaseCache', {}) || {}; } catch (_) { _dcCache = {}; }
  const _estIdOf = (row) => {
    for (const u of [row.offsiteShopEventUrl, row.savedOffsiteUrl, row.asistSrUrl]) {
      const m = String(u || '').match(/https?:\/\/(?:volvopg\.asist|pssmfleet|paccarpg)\.decisiv\.net\/fleet\/estimates\/(\d+)/i);
      if (m) return m[1];
    }
    return '';
  };
  const _doneSentence = (s) => REPAIR_DONE_RE.test(s) && !CE.isAskSentence(s) && !/request(ed|ing)?|asked|awaiting|unconfirmed|whether/i.test(s);

  // ── Out-of-scope / needs dealer detection ─────────────────────────────────
  // Vendor says they can't do the work — unit needs re-routing. Immediate
  // action required (find another vendor or send to dealer).
  const OUT_OF_SCOPE_RE = /\b(out\s+of\s+scope|outside\s+(our|their|roadside)?\s*scope|cannot\s+(repair|complete|perform|diagnose)|unable\s+to\s+(repair|complete|perform|diagnose)|not\s+(equipped|capable|able)\s+to|beyond\s+(our|their)\s+(capability|scope)|need[s]?\s+to\s+go\s+to\s+(a\s+)?(dealer|oem|shop)|refer(red|ring)?\s+to\s+(dealer|oem)|send\s+to\s+(dealer|oem)|tow\s+to\s+(dealer|oem)|requires?\s+(dealer|oem)\s+(repair|service|diagnosis)|dealer\s+only|oem\s+only|not\s+a\s+roadside\s+(repair|service))/i;
  const _outOfScopeUnits = [];

  for (const r of allResults) {
    if (r.status !== 'fulfilled' || !r.value) continue;
    const val = r.value;
    const unitId = val.equipmentId;
    const row = mergedRows.find(x => x.equipmentId === unitId);
    if (!row) continue;

    // Check repair status field
    const status = (val.repairStatus || '').toLowerCase();
    const statusDone = /complete[d]?|finished|ready for (pickup|release|return)/i.test(status);

    // Check last 2 timeline lines for completion language
    const tl = (row.repairTimeline || '').trim();
    const lastLines = tl ? tl.split('\n').filter(Boolean).slice(-2).join(' ') : '';
    const timelineDone = lastLines.split(/(?<=[.!?;])\s+/).some(_doneSentence);
    const credible = (statusDone || timelineDone)
      && CE.completionCheck({ row, dcEntry: _dcCache[_estIdOf(row)] || null, notes: FL.parseNotes(row), now: Date.now() }).credible !== false;

    if (credible) {
      // De-dupe: only notify once per unit per day (uses notesStore field)
      const ns2 = notesStore[unitId] || {};
      if (ns2._repairDoneNotifDate === _today) continue;
      _repairDoneUnits.push({
        id: unitId,
        wr: row.workRequestId || '-',
        vendor: row.vendor || '?',
        site: row.domicileSite || '',
        signal: statusDone ? 'status: ' + (val.repairStatus || '') : lastLines.slice(-80),
      });
      // Mark notified today
      if (!notesStore[unitId]) notesStore[unitId] = {};
      notesStore[unitId]._repairDoneNotifDate = _today;
      _changedIds.add(unitId);
    }

    // Out-of-scope / needs dealer — check last 3 timeline lines
    const scopeLines = tl ? tl.split('\n').filter(Boolean).slice(-3).join(' ') : '';
    const isOutOfScope = OUT_OF_SCOPE_RE.test(scopeLines);
    if (isOutOfScope) {
      const ns3 = notesStore[unitId] || {};
      if (ns3._outOfScopeNotifDate !== _today) {
        _outOfScopeUnits.push({
          id: unitId,
          wr: row.workRequestId || '-',
          vendor: row.vendor || '?',
          site: row.domicileSite || '',
          signal: scopeLines.slice(-100),
        });
        if (!notesStore[unitId]) notesStore[unitId] = {};
        notesStore[unitId]._outOfScopeNotifDate = _today;
        _changedIds.add(unitId);
      }
    }
  }
  // Persist the once-per-day notification flags set just above.
  try { _saveChangedNotes(notesStore, _changedIds); } catch (_) {}

  // Send notifications for units detected as repair-complete
  if (_repairDoneUnits.length) {
    logger.info('Repair-complete detected: ' + _repairDoneUnits.map(u => u.id).join(', '));
    // Unified assistant notifier: de-dupe ledger, batching, in-app + Just Me only.
    try {
      require('./awareness/notifier').getNotifier().enqueue(_repairDoneUnits.map(_repairDoneNote));
    } catch (e) { logger.warn('Repair-done notifier enqueue failed: ' + e.message); }
  }

  // Send notifications for units detected as out-of-scope / needs dealer
  if (_outOfScopeUnits.length) {
    logger.info('Out-of-scope/needs-dealer detected: ' + _outOfScopeUnits.map(u => u.id).join(', '));
    try {
      require('./awareness/notifier').getNotifier().enqueue(_outOfScopeUnits.map(_outOfScopeNote));
    } catch (e) { logger.warn('Out-of-scope notifier enqueue failed: ' + e.message); }
  }

  if (improved > 0) {
    logger.info('Orcha corrected notes on ' + improved + ' units');
  }

  payload.rows = mergedRows;
  // Fresh syncedAt so this final enriched push isn't dropped by the stale-guard
  // behind an interleaved background push (Uptake re-merge / PM fill).
  payload.syncedAt = new Date().toISOString();
  // Never push an EMPTY rows array (would REPLACE the fleet with [] and zero the
  // grid). A 0-unit scan has nothing to push.
  if (Array.isArray(mergedRows) && mergedRows.length) {
    pushData(payload);
  }

  const t2 = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  pushStatus(
    '\u2705 Live \u00B7 ' + mergedRows.length + ' units \u00B7 ' +
    uptakeCount + ' Uptake \u00B7 ' + relayCount + ' Relay \u00B7 ' +
    '\uD83E\uDDE0 ' + unitsToProcess.length + ' AI \u00B7 ' + t2
  );
  logger.info('Deep Scan complete -- ' + unitsToProcess.length + ' summaries, ' + improved + ' notes corrected');

  return { processed: unitsToProcess.length, improved };
}

/**
 * _processUnit -- runs AI on a single unit, returns structured result
 */
async function _processUnit(u, notesStore, askOrcha, tlRun) {
  const _t0 = Date.now();
  const _xf = (tlRun && tlRun.flags) || null;
  const ns               = notesStore[u.equipmentId] || {};
  // Read existingNotes from the row first (reflects mid-session manual edits)
  // then fall back to what's in the store
  const existingNotes    = u.savedNotes || ns.notes || '';
  const repairStatus     = u.savedRepairStatus     || ns.repairStatus     || '';
  const primaryComponent = u.savedPrimaryComponent || ns.primaryComponent || '';
  // Strip page header — only send the Conversation section (comments) to AI
  let fullConv = u.fullConversation || u.lastConversation || u.conversation || '';
  const convoStart = fullConv.indexOf('Conversation');
  if (convoStart > 0) fullConv = fullConv.substring(convoStart);

  // Second (Planned) work order: PM Failed / Expired Inspection units can have
  // an open Unplanned WR (above, primary) AND an open Planned WR at the same
  // time (relay.js second-pass scrape -> u._plannedWRData). Both are active
  // repair threads with their own vendor conversations -- if we only ever feed
  // the AI the primary conversation, the Planned WR's updates never make it
  // into the timeline even though that work order is genuinely in progress.
  let plannedConv = '';
  if (u._plannedWRData && u._plannedWRData.fullConversation) {
    plannedConv = u._plannedWRData.fullConversation;
    const pStart = plannedConv.indexOf('Conversation');
    if (pStart > 0) plannedConv = plannedConv.substring(pStart);
    plannedConv = plannedConv.substring(0, 3500);
  }

  // Secondary work orders (multi-WR pass -> u._secondaryWRs): a unit can have
  // MORE than two open WRs (e.g. unit 39263: primary CBRE + secondary
  // "Volvo (ASIST)"). Each secondary WR is its own active repair thread with
  // its own vendor conversation. FIX (2026-08-17): these were never fed to the
  // timeline builder, so their notes/comments were silently dropped. Collect
  // each secondary WR's conversation so the AI sees ALL work orders' activity.
  const secondaryConvs = [];
  // The API path also lists the planned WO in _secondaryWRs; it is fed once above.
  const plannedFedId = plannedConv ? String(u._plannedWRData.workRequestId || '') : '';
  if (Array.isArray(u._secondaryWRs) && u._secondaryWRs.length) {
    u._secondaryWRs.forEach(function (w, idx) {
      if (plannedFedId && w && String(w.workRequestId || '') === plannedFedId) return;
      let sConv = (w && w.fullConversation) || '';
      if (!sConv) return;
      const sStart = sConv.indexOf('Conversation');
      if (sStart > 0) sConv = sConv.substring(sStart);
      sConv = sConv.substring(0, 3500);
      if (sConv.trim()) {
        secondaryConvs.push({
          label:  (w._wrType === 'planned' ? 'Planned #' : 'Unplanned #') + (idx + 2), // #2, #3... (primary=#1)
          vendor: w.vendor || 'vendor unknown',
          conv:   sConv,
        });
      }
    });
  }
  const hasSecondary = secondaryConvs.length > 0;

  // Offsite enrichment: if unit has a Decisiv URL, scrape vendor notes
  let offsiteText = '';
  // DTNA rows whose WR comments carry no case link: the unit's open cached case (unit-number join,
  // cache only), so the gate below treats it like any other offsite link.
  if (!(u.offsiteShopEventUrl || u.savedOffsiteUrl || u.asistSrUrl) && /FREIGHTLINER|DAIMLER/i.test(String(u.vendor || ''))) {
    try { require('../dtna/auto').applyCachedCase(u, { extract: !!(_xf && _xf.enabled) }); }
    catch (e) { logger.warn('[DS] DTNA cache join failed for ' + u.equipmentId + ' (' + (e && e.name) + ')'); }
  }
  const offsiteUrl = u.offsiteShopEventUrl || u.asistSrUrl || '';
  // PRIMARY source: the offsite page text already captured by relay.js Phase 3.6
  // (stored as asistNotes, ~8000ch). Prefer it — it's already on the row, so we
  // avoid a slow, failure-prone live re-scrape during the deep-scan. This is what
  // gives units whose only real update lives on the offsite dealer page (e.g.
  // 39546: RENTAL WR, no Relay comments, full Volvo ASIST estimate) a substantive
  // timeline instead of '[no activity logged]'.
  // Lowered gate (2026-10): a terse but critical status note like "Asset Ready.
  // REPAIRS ARE COMPLETED." must not be skipped. >10 chars is enough signal.
  // FRESHNESS (2026-10-27): cached notes are only trusted while they're recent.
  // Unit 320160's timeline said "no dealer update since 10/22" while ASIST had
  // 10/22, 10/26 and 10/27 updates — the cache was days old and was used
  // forever because it existed. Stale or undated cache → re-scrape live below
  // (falls back to the cache if the live scrape fails).
  const _cacheFresh = isOffsiteCacheFresh(u);
  const _canLive = !!(offsiteUrl && (/decisiv\.net/i.test(offsiteUrl) || /dtna\.my\.site\.com\/Servicetracker\/s\/case\//i.test(offsiteUrl)));
  const _cachedText = (u.asistNotes && u.asistNotes.trim().length > 10) ? u.asistNotes : '';
  if (_cachedText && (_cacheFresh || !_canLive)) {
    offsiteText = _cachedText.substring(0, 3000);
    logger.info('[DS] Offsite text from cached asistNotes for ' + u.equipmentId + ' | ' + offsiteText.length + 'ch' + (_cacheFresh ? '' : ' (stale, no live source)'));
  } else if (_cachedText) {
    logger.info('[DS] Cached asistNotes for ' + u.equipmentId + ' are stale (scraped ' + (u.asistScrapedAt || 'never') + ') — re-scraping live');
  }
  // LIVE: re-scrape when there's no usable (fresh) cached text.
  if (!offsiteText && offsiteUrl && /decisiv\.net/i.test(offsiteUrl)) {
    try {
      const { enrichVolvoAsist } = require('../scrapers/asist_enrich');
      const enrichResult = await enrichVolvoAsist(offsiteUrl);
      if (enrichResult && enrichResult.ok && enrichResult.offsiteText) {
        offsiteText = enrichResult.offsiteText.substring(0, 3000);
        u.asistNotes = enrichResult.offsiteText.slice(0, 8000); // keep the row's cache current
        u.asistScrapedAt = enrichResult.scrapedAt || new Date().toISOString();
        u.asistSource = enrichResult.source;
        u.asistLabel = enrichResult.bestLabel;
        u.asistSrUrl = enrichResult.bestUrl || offsiteUrl;
        // relay-extract: the live enrich's fact block, stage history and dealer fill.
        if (_xf && _xf.enabled) {
          if (enrichResult.offsiteFacts && Array.isArray(enrichResult.offsiteFacts.facts)) u.offsiteFacts = enrichResult.offsiteFacts;
          if (Array.isArray(enrichResult.offsiteStageHistory) && enrichResult.offsiteStageHistory.length) u.offsiteStageHistory = enrichResult.offsiteStageHistory;
          if (enrichResult.dealer && !u.dealerName) u.dealerName = enrichResult.dealer;
          if (enrichResult.dealerCode && !u.dealerCode) u.dealerCode = enrichResult.dealerCode;
        }
        // Case stage (Arrival..Ready) + detail, now read from Decisiv's API.
        // Previously never copied here, so the live path lost it (DTNA did).
        // ...or the API said the dealer set NO status yet (clears an old guess).
        if (enrichResult.offsiteStage || enrichResult.offsiteStageConfidence === 'api') {
          u.offsiteStage = enrichResult.offsiteStage || '';
          u.offsiteStageDetail = enrichResult.offsiteStageDetail || '';
          u.offsiteStageSince = enrichResult.offsiteStageSince || '';
          u._stageReadAt = new Date().toISOString(); // newer read wins on save
          // Dealer case just reached READY (API-confirmed) -> notify the
          // operator once (fresh, deduped, queued; never blocks the scan).
          if (u.offsiteStage === 'ready' && u.offsiteStageSince) {
            try { require('../scrapers/ready_pickup_notify').onStageUpdate(u); }
            catch (e) { logger.warn('[DS] stage-ready notify hook failed (non-fatal): ' + e.message); }
          }
        }
        logger.info('[DS] Offsite enriched (live) for ' + u.equipmentId + ' | ' + enrichResult.source + ' | ' + offsiteText.length + 'ch'
          + (enrichResult.offsiteStage ? ' | stage ' + enrichResult.offsiteStage + (enrichResult.offsiteStageDetail ? ' / ' + enrichResult.offsiteStageDetail : '') : ''));
      }
    } catch (e) {
      logger.warn('[DS] Offsite enrich failed for ' + u.equipmentId + ': ' + e.message);
    }
  }
  // DTNA (Daimler/Freightliner) Servicetracker: the case is read through the
  // session-gated Aura client (see dtna_enrich; signed out -> the cached case).
  // Same offsiteText/timeline path as Decisiv; feeds the AI timeline identically.
  if (!offsiteText && offsiteUrl && /dtna\.my\.site\.com\/Servicetracker\/s\/case\//i.test(offsiteUrl)) {
    try {
      const { enrichDtna } = require('../scrapers/dtna_enrich');
      const dr = await enrichDtna(offsiteUrl, { freshMs: OFFSITE_CACHE_FRESH_MS });
      if (dr && dr.ok && dr.offsiteText) {
        offsiteText = dr.offsiteText.substring(0, 3000);
        u.asistNotes = dr.offsiteText.slice(0, 8000); // keep the row's cache current
        u.asistScrapedAt = dr.scrapedAt || new Date().toISOString();
        u.asistSource = 'dtna';
        u.asistLabel = dr.bestLabel || 'DTNA Case';
        u.asistSrUrl = offsiteUrl;
        if (dr.offsiteStage) u.offsiteStage = dr.offsiteStage;
        if (dr.offsiteStageDetail) u.offsiteStageDetail = dr.offsiteStageDetail;
        if (dr.offsiteStageSince) u.offsiteStageSince = dr.offsiteStageSince;
        if (dr.dtnaCaseNumber) u.dtnaCaseNumber = dr.dtnaCaseNumber;
        // Extracted estimate-PDF context from the case cache (bounded; never logged). Rows without
        // estimate PDFs get no field; a stale one is cleared.
        if (dr.estimateText || u.dtnaEstimateText) u.dtnaEstimateText = dr.estimateText || '';
        // relay-extract: DTNA facts from the 20000-char raw thread (else the 8000-char text).
        if (_xf && _xf.enabled) {
          try {
            const b = require('../repair-intel/wo-extract').extractDtnaFeed(dr.rawThread || dr.offsiteText,
              { now: Date.now(), wrCreatedAt: (u.relayFacts && u.relayFacts.wrCreatedAt) || u.created, attachments: dr.attachments || [] });
            if (b && ((b.facts && b.facts.length) || (b.events && b.events.length))) u.offsiteFacts = b;
          } catch (e) { logger.warn('[DS] DTNA extract failed for ' + u.equipmentId + ' (' + (e && e.name) + ')'); }
        }
        logger.info('[DS] DTNA case enriched (live) for ' + u.equipmentId + ' | ' + offsiteText.length + 'ch');
      }
    } catch (e) {
      logger.warn('[DS] DTNA enrich failed for ' + u.equipmentId + ': ' + e.message);
    }
  }
  // Fresh cached notes skip the read above: still fill a missing DTNA case number (Vendor WO) and
  // case stage from the case cache (no network). Never blanks a value already on the row.
  if (offsiteUrl && /dtna\.my\.site\.com\/Servicetracker\/s\/case\//i.test(offsiteUrl) && (!u.dtnaCaseNumber || !u.offsiteStage || !u.dtnaEstimateText)) {
    try {
      const cid = require('../dtna/join').caseIdFromUrl(offsiteUrl);
      const ce = cid ? require('../dtna/store').get(cid) : null;
      if (ce && !u.dtnaCaseNumber && ce.caseNumber) u.dtnaCaseNumber = String(ce.caseNumber);
      if (ce && !u.dtnaEstimateText) {
        const et = require('../dtna/estimate-text').estimateContextText(ce);
        if (et) u.dtnaEstimateText = et;
      }
      if (ce && !u.offsiteStage && ce.offsiteStage) {
        u.offsiteStage = String(ce.offsiteStage);
        if (ce.caseStatus) u.offsiteStageDetail = String(ce.caseStatus);
        if (ce.stageSince) u.offsiteStageSince = String(ce.stageSince);
      }
    } catch (e) { logger.warn('[DS] DTNA cache fill failed for ' + u.equipmentId + ' (' + (e && e.name) + ')'); }
  }
  // Live re-scrape failed/unavailable → fall back to the (stale) cached notes
  // rather than building the timeline with no dealer notes at all.
  if (!offsiteText && _cachedText) {
    offsiteText = _cachedText.substring(0, 3000);
    logger.info('[DS] Live offsite refresh failed for ' + u.equipmentId + ' — using stale cached asistNotes (' + offsiteText.length + 'ch)');
  }
  const today = new Date().toLocaleDateString('en-US', { month: '2-digit', day: '2-digit' });

  // ── Reconciliation hint (spec §31) ──────────────────────────────────────────
  // The Relay↔Offsite reconcile engine already established a TRUSTED canonical
  // state for this unit (repairPhase, waitingOn, threadOfRecord, the open
  // question, and whether a human decision is pending). Feed that to the timeline
  // builder as GROUND TRUTH so it doesn't independently re-decide the phase from
  // scratch — it should write a timeline CONSISTENT with the reconciled state.
  // Best-effort + read-only: if there's no canonical record yet, the block is
  // empty and the builder works exactly as before.
  let reconcileHint = '';
  try {
    const canon = ((store.load('canonicalState', {}) || {}).units) || {};
    const rec = canon[u.equipmentId];
    if (rec && rec.aiReconciled) {
      const bits = [];
      if (rec.repairPhase && rec.repairPhase !== 'unknown') bits.push('repair phase = ' + rec.repairPhase);
      if (rec.waitingOnFine && rec.waitingOnFine !== 'unknown') bits.push('waiting on ' + rec.waitingOnFine);
      if (rec.threadOfRecordFine) bits.push('live conversation is in ' + rec.threadOfRecordFine);
      if (rec.awaitingReply) bits.push('OPEN QUESTION from vendor still owed an answer: "' + String(rec.awaitingReply).slice(0, 160) + '"');
      if (rec.decisionRequired) bits.push('a HUMAN DECISION is pending' + (rec.decisionQuestion ? ' (' + String(rec.decisionQuestion).slice(0, 160) + ')' : ''));
      if (bits.length) {
        reconcileHint =
          '\nRECONCILED CANONICAL STATE (trusted — the reconcile engine already determined this; make the timeline CONSISTENT with it, do NOT contradict it):\n' +
          '  ' + bits.join('; ') + '.\n';
      }
    }
  } catch (_) { /* no canonical record — proceed without the hint */ }

  // relay-extract §14.6: verified facts for the timeline (aiOutput on and a fact block present).
  const _todayYmd = _localYmd(Date.now());
  let _tl = null;
  if (_xf && _xf.aiOutput && _hasFactBlock(u)) {
    try {
      const O = require('../repair-intel/wo-fact-output');
      const fs = require('../repair-intel/wo-facts').buildFactSet(u, { today: _todayYmd });
      _tl = { O, fs, sheet: O.factSheet(fs, { budget: 4000, purpose: 'timeline', row: u }) };
    } catch (e) {
      _tl = null;
      if (!_factsWarned) { _factsWarned = true; logger.warn('[DS] fact set unavailable (' + (e && e.name) + '); timeline built without facts'); }
    }
  }

  const _promptHead =
    'You are Orcha, the AI brain for Fleet Operations. Generate the OFFICIAL repair timeline for unit ' + u.equipmentId + '.\n\n' +
    'PURPOSE:\n' +
    'This timeline is the official repair status report sent directly to business partners and management. Every line must be a professional coordinator update — NOT a message transcript. Write every entry in INTERNAL third-person status-log voice (e.g. "Requested updated parts ETA from dealer; response pending." / "Dealer submitted repair estimate; internal approval pending."). NEVER write vendor-facing language ("can you confirm...", "please advise") into the timeline.\n\n' +
    'VOICE:\n' +
    'Write as a fleet maintenance coordinator providing status updates to partners. Professional, concise, actionable. Each entry answers: what is the current repair state and what happens next.\n\n' +
    'CRITICAL RULES:\n' +
    '1. TRANSFORM raw messages into professional updates:\n' +
    '   "@TA Please update on repairs and provide ETC" → "Requested vendor repair progress and estimated completion. Pending vendor response."\n' +
    '   "NEED APPROVAL TO ORDER PARTS BETSY TA" → "Vendor requesting parts approval to proceed."\n' +
    '   "est approved $13,977.68" → "Estimate approved. Vendor authorized to proceed with repairs."\n' +
    '   "Called TA spoken with Christina said parts on order" → "Contacted vendor; parts remain on order. ETA pending."\n' +
    '   "UNIT IS IN BAY ALL PARTS ARE HERE SHOULD BE COMPLETED BY 07 01" → "All parts received. Unit in bay. Vendor estimates completion 07/01."\n' +
    '   "circling back for a quick new update" → "Follow-up requested from vendor. Pending response."\n' +
    '   "has this been completed TA" → "Requested completion confirmation from vendor. Pending response."\n' +
    '   "Dealer previously incorrectly labeled unit as ready for pick up. NOT ready." → "Dealer corrected prior ready-for-pickup status. Unit NOT ready. Awaiting further update."\n' +
    '   "unit is now ready for the pick up, Due to the holiday unit is closed. Needs to be picked up on 7/6" → "Unit confirmed ready for pickup. Scheduled pickup 07/06 (dealer closed for holiday)."\n' +
    '   "WE ARE CURRENTLY WAITING ON THE HOOD SHOCKS IN ADDITION TO THE REAR AIRBAGS" → "Vendor awaiting parts: hood shocks, rear airbags, rear shocks. Parts ETA 06/29."\n' +
    '   "SOURCING VENDOR FOR PAINTING OF HOOD" → "Vendor sourcing subcontractor for hood painting."\n' +
    '   "Failed AC Expansion Valve - Pending a parts eta from Peterbilt" → "Diagnosis: failed AC expansion valve. Parts ETA pending from dealer."\n' +
    '   "Parts now on hand" → "All parts received. Repairs to proceed."\n' +
    '   "Repair Order Completed by Technician" → "Repairs completed by technician."\n' +
    '   "Approved V2 $12,751.47. R360 reconditioning — hood, step fairing, camera, CEL diag" → "Revised estimate approved. Scope: hood, step fairing, camera, CEL diagnostic."\n\n' +
    '2. PROHIBITED — ZERO TOLERANCE (including ANY of these invalidates the entire output):\n' +
    '   - Dollar amounts ($), costs, prices, totals, invoice amounts\n' +
    '   - Personal names (first or last), usernames, login IDs\n' +
    '   - Phone numbers, email addresses\n' +
    '   - VINs, license plates, street addresses\n' +
    '   - Gate codes, POC contact info\n' +
    '   - Raw vendor signatures (e.g., "BETSY TA", "CHRISTINA", "MARK L TA")\n\n' +
    '3. ALLOWED in output:\n' +
    '   - Vendor company names: Amerit, Volvo, TA, Kooner, Freightliner, Kenworth, DCLI, Goodyear, Cox\n' +
    '   - Dealer location names: Bergey s Pennsauken, M&K Dunmore, Gabrielli Bloomsbury\n' +
    '   - Case/reference numbers: ASIST case, Salesforce case, estimate record IDs\n' +
    '   - Part names and repair actions\n' +
    '   - Domicile codes (ABE40, PHL40, etc.)\n' +
    '   - Dates and ETAs\n\n' +
    '4. SKIP entirely (do NOT create a timeline entry for):\n' +
    '   - "SM/NRA", "W/NRA", "NRA" (internal shorthand)\n' +
    '   - "afp pilot est", "afp pilot pv" (internal process codes)\n' +
    '   - "One-click Connect Number: ..." (system auto-generated)\n' +
    '   - "RelayGarage" alone or "Yard Location Update" (system artifacts)\n' +
    '   - "Added by [username]" (system metadata)\n' +
    '   - URL-only comments with no context (ASIST/Decisiv links)\n' +
    '   - "VRE OVERRIDE" entries (internal system action)\n' +
    '   - Repeated follow-ups on the same day with no new info (combine into one)\n\n' +
    '5. GAP DAYS:\n' +
    '   - Consolidate consecutive days with no activity into ONE range: "06/13-06/17 - [no update logged]"\n' +
    '   - Only show gap ranges between actual events\n' +
    '   - NEVER list individual "[no update logged]" days separately\n\n' +
    '6. SAME-DAY entries:\n' +
    '   - Multiple comments on the same day that relate to the same action → combine into ONE line\n' +
    '   - Different actions on the same day → separate lines with same date\n\n' +
    '7. ACCURACY:\n' +
    '   - NEVER invent or fabricate. Only write what is supported by actual comment text.\n' +
    '   - If a comment is unclear, extract only what is factually stated.\n' +
    '   - Include the MOST RECENT comments — they are the most important for current status.\n\n' +
    '7b. NO VENDOR COMMENTS YET (important):\n' +
    '   - If the conversation feed is empty or has no substantive comments, DO NOT output "[no activity logged]".\n' +
    '   - Instead build a baseline timeline from the known work-order facts provided above\n' +
    '     (WO Created date, current State/Status, vendor, and the work type/issue). Example:\n' +
    '       "MM/DD - Work order created with [vendor] for [work type]. [Current state]."\n' +
    '     then a gap-range line up to today if the created date is older, e.g. "MM/DD-MM/DD - Awaiting vendor update."\n' +
    '   - Use ONLY the WO facts given — do not invent comments or repair steps that were never stated.\n' +
    '   - Only fall back to "[no activity logged]" when there is NO WO created date AND no status at all.\n\n' +
    ((plannedConv || hasSecondary) ?
      '8. MULTIPLE ACTIVE WORK ORDERS:\n' +
      '   This unit has MORE THAN ONE open work order (the primary Unplanned WR conversation above' +
      (plannedConv ? ', an open Planned WR' : '') +
      (hasSecondary ? ', and ' + secondaryConvs.length + ' additional work order(s)' : '') +
      ' -- each with its own conversation below). Produce timeline entries for EVERY work order -- ' +
      'do not drop any. Prefix every entry with which WR it belongs to, e.g. "07/15 - [Unplanned] ' +
      'Requested vendor repair update." or "07/10 - [Planned] PM B service scheduled." Merge entries ' +
      'from ALL work orders into ONE chronological timeline sorted by date.\n\n' : '') +
    'ALSO PROVIDE:\n' +
    'REPAIR_STATUS: [current stage: Waiting for vendor | Appointment scheduled | Vehicle arrived | Under diagnosis | Diagnosis completed | Awaiting estimate | Awaiting approval | Parts ordered | Parts backordered | Parts received | Repair in progress | Road test | Quality inspection | Ready for pickup | Repair completed | Work order closed]\n' +
    'PRIMARY_COMPONENT: [exactly one: ENGINE/MOTOR SYSTEMS | CHASSIS | ELECTRICAL | CAB/CLIMATE CONTROL/INSTRUMENTATION | ACCESSORIES]\n' +
    'ISSUE: [One short sentence max 120 chars: the mechanical failure/complaint. NOT the repair status.]\n\n';
  // The exact data the model reads (the gate's evidence): SOURCE DATA through the offsite block.
  const sourceData =
    'SOURCE DATA:\n' +
    'Unit: ' + u.equipmentId + ' | Vendor: ' + (u.vendor || 'unassigned') + ' | Domicile: ' + (u.domicileSite || '--') + '\n' +
    'Lifecycle: ' + (u.lifecycleState || '--') + ' / ' + (u.lifecycleReason || '--') + '\n' +
    'Current Status: ' + (repairStatus || 'unknown') + ' | Component: ' + (primaryComponent || 'unknown') + '\n' +
    'WO Created: ' + (u.created || '--') + '\n' +
    (u.serviceState ? 'WO State: ' + u.serviceState + '\n' : '') +
    (u.issueDetails ? 'Issue: ' + u.issueDetails.substring(0, 300) + '\n' : '') +
    reconcileHint +
    '\nRELAY GARAGE CONVERSATION (Unplanned WR):\n' +
    (fullConv || '(no conversation)') + '\n\n' +
    (plannedConv ? 'RELAY GARAGE CONVERSATION (Planned WR -- ' + (u._plannedWRData.vendor || 'vendor unknown') + '):\n' + plannedConv + '\n\n' : '') +
    (hasSecondary ? secondaryConvs.map(function (s) {
      return 'RELAY GARAGE CONVERSATION (' + s.label + ' WR -- ' + s.vendor + '):\n' + s.conv + '\n\n';
    }).join('') : '') +
    (offsiteText ? 'OFFSITE/VENDOR NOTES (Decisiv/ASIST):\n' + offsiteText + '\n\n' : '') +
    (u.dtnaEstimateText ? 'DTNA ESTIMATE PDFs (extracted text, dealer-supplied):\n' + String(u.dtnaEstimateText).substring(0, 3000) + '\n\n' : '');
  if (_tl) {
    try {
      _tl.ctx = _tl.O.factContext(_tl.fs, { promptText: sourceData, sheetText: _tl.sheet.text, rowDates: _tl.sheet.rowDates, today: _todayYmd });
    } catch (e) {
      _tl = null;
      if (!_factsWarned) { _factsWarned = true; logger.warn('[DS] fact gate unavailable (' + (e && e.name) + '); timeline built without facts'); }
    }
  }
  const _factBlock = _tl ? _tl.sheet.text + '\n' + _tlRuleLines(_tl.O) + '\n' : '';

  const prompt = _promptHead + sourceData + _factBlock +
    'RESPOND IN EXACTLY THIS FORMAT (no markdown, no backticks):\n' +
    'REPAIR_STATUS: [stage]\n' +
    'PRIMARY_COMPONENT: [component]\n' +
    'ISSUE: [description]\n' +
    'TIMELINE:\n' +
    'MM/DD - [professional update]\n' +
    'MM/DD - [professional update]\n' +
    '...\n';

  const res = await askOrcha(prompt);
  if (!res || !res.ok || !res.text) return null;

  const text = res.text;
  logger.info('[DS] Unit ' + u.equipmentId + ' | resp ' + text.length + 'ch | has TIMELINE: ' + text.includes('TIMELINE:') + ' | first100: ' + text.substring(0, 100).replace(/\n/g, '|'));

  const repairStatusMatch     = text.match(/REPAIR_STATUS:\s*(.+?)(?=\n|$)/i);
  const primaryComponentMatch = text.match(/PRIMARY_COMPONENT:\s*(.+?)(?=\n|$)/i);
  const summaryMatch          = text.match(/ISSUE:\s*([^\n]+)/i);
  const timelineMatch         = text.match(/TIMELINE:\s*([\s\S]+?)(?=\nNOTE:|$)/i);
  const noteMatch             = text.match(/NOTE:\s*([\s\S]+)/i);

  const stripMd = s => s ? s.replace(/^\*{1,2}\s*/, '').replace(/\s*\*{1,2}$/, '').trim() : s;

  let parsedRepairStatus     = stripMd(repairStatusMatch    ? repairStatusMatch[1].trim()    : null);
  let parsedPrimaryComponent = stripMd(primaryComponentMatch ? primaryComponentMatch[1].trim() : null);
  let summary                = stripMd(summaryMatch         ? summaryMatch[1].trim()         : null);
  // Issue summary must be SHORT (1-2 sentences, max 200 chars) - it's the quick description, not the timeline
  if (summary && summary.length > 150) summary = summary.substring(0, 150).replace(/\s\S*$/, '').trim();
  let timeline               = timelineMatch ? timelineMatch[1].trim() : null;
  let correctedNotes         = stripMd(noteMatch            ? noteMatch[1].trim()            : null);

  // Validate PRIMARY_COMPONENT against known list
  const VALID_PC = ['ENGINE/MOTOR SYSTEMS', 'CHASSIS', 'ELECTRICAL', 'CAB/CLIMATE CONTROL/INSTRUMENTATION', 'ACCESSORIES'];
  if (parsedPrimaryComponent) {
    const up = parsedPrimaryComponent.toUpperCase();
    parsedPrimaryComponent = VALID_PC.includes(up) ? up : null;
  }

  // relay-extract §14.6: gate ISSUE / NOTE / TIMELINE against the prompt data + verified facts,
  // then the always-on self-review. Runs BEFORE the fallback NOTE, so a dropped ISSUE can never
  // become a NOTE; the fallback below is built from the gated summary and is not re-gated.
  let tlGate = null;
  let _noteDropped = false;
  if (_tl && _tl.ctx) {
    const g = await _gateTimelineOutput(u, _tl, { summary, correctedNotes, timeline }, askOrcha, {
      sourceData, today: _todayYmd, t0: _t0, rounds: _xf.reviewRounds, budget: tlRun && tlRun.budget,
      prevTimeline: ns.timeline || '',
    });
    _noteDropped = !!correctedNotes && !g.correctedNotes;
    summary = g.summary;
    correctedNotes = g.correctedNotes;
    timeline = g.timeline;
    tlGate = g.tlGate;
    const nDrops = Object.values(tlGate.drops).reduce((a, b) => a + b, 0);
    logger.info('[DS] tlGate ' + u.equipmentId + ' state=' + tlGate.state + ' drops=' + nDrops + ' ratio=' + tlGate.ratio
      + ' rounds=' + tlGate.rounds + ' self=' + tlGate.selfQuestions + ' skipped=' + (tlGate.reviewSkipped || '-')
      + ' qa=' + tlGate.qaAnswered + '/' + tlGate.qaUnanswered + ' qaDrops=' + tlGate.qaDrops
      + (tlGate.restored > 0 ? ' restored=' + tlGate.restored : ''));
  }

  // Enforce note length cap
  // If no explicit NOTE but we have SUMMARY, generate note from it
  if (!correctedNotes && summary && !_noteDropped) {
    const today = new Date().toLocaleDateString('en-US', { month: '2-digit', day: '2-digit' });
    correctedNotes = today + ' - ' + summary;
  }
  if (correctedNotes && correctedNotes.length > 300) correctedNotes = correctedNotes.substring(0, 300).trim();

    // Cap the timeline length, but keep the MOST RECENT entries. The old code
    // did `substring(0, 2000)` which kept the OLDEST 2000 chars and silently
    // dropped the newest — so a long multi-week / multi-WR repair (e.g. 321950,
    // whose conversation runs to the current week) had its latest activity
    // chopped off, making the stored timeline look stale even though the scan
    // ran. Raised the cap to 6000 (a full multi-WO repair needs the room) and,
    // when trimming is still needed, drop whole OLD lines from the top and keep
    // the recent tail, with a marker so it's clear earlier history was trimmed.
    const TIMELINE_MAX = 6000;
    if (timeline && timeline.length > TIMELINE_MAX) {
      const _lines = timeline.split('\n');
      while (_lines.length > 1 && _lines.join('\n').length > TIMELINE_MAX - 40) {
        _lines.shift(); // drop oldest line first (timeline is chronological)
      }
      timeline = '(earlier history trimmed)\n' + _lines.join('\n');
    }

  return {
    equipmentId:      u.equipmentId,
    summary,
    correctedNotes,
    timeline,
    repairStatus:     parsedRepairStatus,
    primaryComponent: parsedPrimaryComponent,
    existingNotes,
    ...(tlGate ? { tlGate } : {}),
  };
}

// ── relay-extract timeline AI-output stage (§14.3.3, §14.5, §14.6) ─────────────
function _tlRuleLines(O) {
  return 'FACT RULES:\n- ' + O.RULE_LINES.all + '\n- ' + O.RULE_LINES.timeline +
    '\n- A timeline line may end with [F<n>,...] naming the VERIFIED FACTS ids it uses.\n';
}

const _stripMdTl = (s) => (s ? s.replace(/^\*{1,2}\s*/, '').replace(/\s*\*{1,2}$/, '').trim() : s);
function _shortIssue(s) {
  let t = _stripMdTl(s);
  if (t && t.length > 150) t = t.substring(0, 150).replace(/\s\S*$/, '').trim();
  return t || null;
}

// FINAL of a review round -> { summary, note, timeline } | null (no timeline lines).
function _parseTlFinal(final) {
  const t = String(final || '');
  const tm = t.match(/TIMELINE:\s*([\s\S]+?)(?=\nNOTE:|$)/i);
  const timeline = tm ? tm[1].trim() : '';
  if (!timeline) return null;
  const sm = t.match(/ISSUE:\s*([^\n]+)/i);
  const nm = t.match(/NOTE:\s*([\s\S]+)/i);
  return { summary: sm ? _shortIssue(sm[1].trim()) : null, note: nm ? _stripMdTl(nm[1].trim()) : null, timeline };
}

function _tlReviewPrompt(u, O, sheet, sourceData, cur, removals, asked) {
  const rem = (removals || []).slice(0, 12).map((r) => String(r.line || r.text || '').slice(0, 60) + ' \u00b7 ' + r.code);
  return [
    'You are Orcha, the AI brain for Fleet Operations. Review and correct the OFFICIAL repair timeline you drafted for unit ' + u.equipmentId + '.',
    'ROLE / RULES: internal third-person coordinator voice. One line per event, "MM/DD - <professional update>"; consolidate days with no activity into one gap range "MM/DD-MM/DD - [no update logged]" only between events. No dollar amounts or costs, no personal names, phone numbers, email addresses or VINs. Never invent anything.',
    O.RULE_LINES.all,
    O.RULE_LINES.timeline,
    '',
    sheet.text,
    '',
    sourceData,
    'YOUR DRAFT (after fact check):',
    'ISSUE: ' + (cur.summary || '(removed by the fact check)'),
    'TIMELINE:',
    cur.lines.length ? cur.lines.join('\n') : '(no line survived the fact check)',
    '',
    'FACT-CHECK REMOVED (line \u00b7 code):',
    rem.length ? rem.join('\n') : '(none)',
    '',
    O.buildReviewSection(asked),
    '',
    O.REVIEW_FORMAT,
    'FINAL format (no markdown, no backticks):',
    'ISSUE: [one short sentence: the mechanical failure/complaint]',
    'TIMELINE:',
    'MM/DD - [professional update]',
    '...',
  ].join('\n');
}

function _padMdDs(md) {
  return String(md || '').split('/').map((x) => x.padStart(2, '0')).join('/');
}

// Gate the draft, run the review loop, apply the timeline merge rule. Counts only in tlGate.
async function _gateTimelineOutput(u, tl, out, askOrcha, o) {
  const O = tl.O;
  const ctx = tl.ctx;
  const drops = {};
  const field = (s, dropped, label) => {
    if (!s) return s || null;
    const g = O.gateText(s, ctx);
    if (g.ok) return s;
    if (dropped) dropped.push({ line: label + ': ' + s, code: g.code });
    return null;
  };
  const dDrafts = [];
  const summary = field(out.summary, dDrafts, 'ISSUE');
  const note = field(out.correctedNotes, dDrafts, 'NOTE');
  const g0 = O.gateTimeline(out.timeline || '', ctx, { today: o.today });
  const removals0 = dDrafts.concat(g0.dropped);
  for (const d of removals0) drops[d.code] = (drops[d.code] || 0) + 1;
  const kept0 = g0.contentLines - g0.dropped.length;
  const minKeep = Math.max(1, Math.floor(0.5 * g0.contentLines));
  const draft = { lines: g0.kept, rejected: g0.ratio > 0.5 || kept0 <= 0, replaced: false, summary, note };
  const questions = O.buildQuestions(tl.fs, { consumer: 'timeline', today: o.today, removals: removals0, row: u });
  const rv = await O.reviewLoop({
    ask: askOrcha, sheet: tl.sheet, ctx, draft, removals: removals0, questions,
    rounds: o.rounds, deadline: o.t0 + TL_DEADLINE_MS, minMs: TL_REVIEW_MIN_MS, callMaxMs: TL_REVIEW_CALL_MS, budget: o.budget || null,
    buildPrompt: (sheet, cur, removals, asked) => _tlReviewPrompt(u, O, sheet, o.sourceData, cur, removals, asked),
    parse: _parseTlFinal,
    gateEntries: (p, c) => {
      const dropped = [];
      const s = field(p.summary, dropped, 'ISSUE');
      const n = field(p.note, dropped, 'NOTE');
      const g = O.gateTimeline(p.timeline, c, { today: o.today });
      return { dropped: dropped.concat(g.dropped), kept: g.kept, ratio: g.ratio, keptContent: g.contentLines - g.dropped.length, summary: s, note: n };
    },
    merge: (cur, gf) => {
      const next = Object.assign({}, cur);
      if (gf.ratio <= 0.5 && gf.keptContent >= minKeep) { next.lines = gf.kept; next.rejected = false; next.replaced = true; }
      if (gf.summary) next.summary = gf.summary;
      if (gf.note) next.note = gf.note;
      return next;
    },
  });
  const cur = rv.cur;
  // Review skipped (deadline/budget/ai-*): nothing rewrote the gate-dropped
  // lines, so that day would read as a false "no update" gap. Restore the
  // previous build's line for each dropped day the draft has no line for, if
  // it still passes the same gate.
  let restored = [];
  if (!cur.replaced && rv.reviewSkipped && g0.dropped.length && o.prevTimeline && !cur.rejected) {
    const mdOf = (l) => { const p = TT.LINE_RE.exec(String(l || '').trim()); return p ? { md: _padMdDs(p[1]), body: p[4] } : null; };
    const droppedMds = new Set(g0.dropped.map((d) => mdOf(d.line)).filter(Boolean).map((p) => p.md));
    const keptMds = new Set(cur.lines.map(mdOf).filter(Boolean).map((p) => p.md));
    const prevCandidates = String(o.prevTimeline).split('\n').filter((l) => {
      const p = mdOf(l);
      return p && droppedMds.has(p.md) && !keptMds.has(p.md) && !TT.GAP_BODY_RE.test(p.body.trim());
    });
    if (prevCandidates.length) {
      const gp = O.gateTimeline(prevCandidates.join('\n'), ctx, { today: o.today });
      restored = gp.kept.filter((l) => { const p = mdOf(l); return p && !TT.GAP_BODY_RE.test(p.body.trim()); });
      if (restored.length) cur.lines = cur.lines.concat(restored);
    }
  }
  const timeline = !cur.rejected && cur.lines.length ? cur.lines.join('\n') : null;
  const tlGate = {
    state: timeline == null ? 'rejected' : (cur.replaced ? 'reviewed' : 'ok'),
    drops, ratio: Math.round(g0.ratio * 100) / 100, rounds: rv.rounds, selfQuestions: rv.selfQuestions,
    reviewSkipped: rv.reviewSkipped || null, qaAnswered: rv.qa.answered.length, qaUnanswered: rv.qa.unanswered.length, qaDrops: rv.qa.qaDrops,
  };
  if (restored.length > 0) tlGate.restored = restored.length;
  return { summary: cur.summary || null, correctedNotes: cur.note || null, timeline, tlGate };
}

/**
 * _mergeManualEntries -- merges user/manually-confirmed timeline lines back into
 * an AI-regenerated timeline. The deep-scan AI prompt only sees raw vendor/WO
 * comments, so it has zero awareness of previously manually-added lines --
 * without this merge, every rescan would silently discard them.
 *
 * A manual entry is skipped only if its text (date prefix stripped) already
 * appears verbatim in the freshly generated AI timeline; otherwise it is
 * appended as-is (never reworded, never removed).
 */
function _mergeManualEntries(aiTimeline, manualEntries) {
  if (!Array.isArray(manualEntries) || !manualEntries.length) return aiTimeline;
  const aiLower = (aiTimeline || '').toLowerCase();
  const missing = manualEntries.filter(function (e) {
    const textPart = String(e || '').replace(/^\d{2}\/\d{2}\s*[-\u2013]\s*/, '').trim().toLowerCase();
    return textPart.length > 0 && !aiLower.includes(textPart);
  });
  if (!missing.length) return aiTimeline;
  return (aiTimeline ? aiTimeline.trim() + '\n' : '') + missing.join('\n');
}

/**
 * _sortTimelineChronologically -- deterministic MM/DD sort of a timeline block.
 *
 * The AI is instructed to merge all work orders into one chronological
 * timeline, but that is only an instruction -- with 2-3 interleaved work
 * orders (and manual entries appended at the end by _mergeManualEntries) the
 * actual order can drift. This enforces true chronological order regardless of
 * what the model or the manual-merge produced.
 *
 * Rules:
 *  - Each line is expected to start with "MM/DD" (optionally a range
 *    "MM/DD-MM/DD"). Sort by the FIRST date on the line, oldest -> newest.
 *  - Year-agnostic: the data spans one rolling year, so a month far in the
 *    future relative to "now" is treated as the PRIOR year (e.g. in Jan, a
 *    "12/28" entry sorts before "01/03"). This keeps a Dec->Jan wrap correct.
 *  - Lines with no parseable date (headers, wrapped continuation lines) keep
 *    their position relative to the dated line above them (stable attach).
 *  - Stable within the same date (preserves same-day ordering from the AI).
 */
function _sortTimelineChronologically(timelineText) {
  if (!timelineText || typeof timelineText !== 'string') return timelineText;
  const rawLines = timelineText.split('\n');
  const now = new Date();
  const curMonth = now.getMonth() + 1; // 1-12

  // Group each dated line with any following non-dated continuation lines.
  const dateRe = /^\s*(\d{1,2})\/(\d{1,2})/;
  const groups = [];
  let cur = null;
  for (const line of rawLines) {
    const m = line.match(dateRe);
    if (m) {
      cur = { mm: parseInt(m[1], 10), dd: parseInt(m[2], 10), lines: [line], idx: groups.length };
      groups.push(cur);
    } else if (cur) {
      cur.lines.push(line); // continuation of the previous dated entry
    } else {
      // Leading non-dated line (rare) -- keep as its own group, sorts first.
      groups.push({ mm: -1, dd: -1, lines: [line], idx: groups.length });
    }
  }
  if (groups.length <= 1) return timelineText;

  const sortKey = (g) => {
    if (g.mm < 1) return -Infinity; // undated leading lines first
    // Future month relative to now => previous year (Dec->Jan wrap).
    const yearOffset = g.mm > curMonth + 1 ? -1 : 0;
    return (now.getFullYear() + yearOffset) * 10000 + g.mm * 100 + g.dd;
  };

  const sorted = groups
    .map((g, i) => ({ g, i }))
    .sort((a, b) => {
      const ka = sortKey(a.g), kb = sortKey(b.g);
      if (ka !== kb) return ka - kb;
      return a.i - b.i; // stable: preserve original order for same date
    })
    .map(x => x.g.lines.join('\n'));

  return sorted.join('\n');
}


/**
 * _timelineEntrySignature -- normalizes a timeline line to its comparable
 * "text body" form: date prefix stripped, trimmed, lowercased. This is the
 * exact same normalization _mergeManualEntries() already uses for its
 * duplicate check, extracted here so hide/edit can share one definition of
 * "same entry" instead of drifting out of sync with two regexes.
 */
function _timelineEntrySignature(line) {
  return String(line || '').replace(/^\d{2}\/\d{2}\s*[-\u2013]\s*/, '').trim().toLowerCase();
}

/**
 * _filterHiddenEntries -- strips any timeline line whose text-body signature
 * (date-stripped, case-insensitive) matches a signature in hiddenEntries.
 * This is the counterpart to _mergeManualEntries(): where that function
 * guarantees a manual line ALWAYS survives regeneration, this one guarantees
 * a hidden line NEVER resurfaces after regeneration -- covering both a
 * user-hidden AI-generated line (which the AI could regenerate verbatim or
 * near-verbatim from the same underlying vendor comment next sync) and a
 * user-hidden manual line.
 *
 * Must be applied to the FINAL merged timeline (i.e. after
 * _mergeManualEntries), not just the raw AI output, so a hidden entry that
 * also happens to be in manualEntries[] is correctly suppressed too.
 */
function _filterHiddenEntries(timelineText, hiddenEntries) {
  if (!Array.isArray(hiddenEntries) || !hiddenEntries.length) return timelineText;
  if (!timelineText) return timelineText;
  const hiddenSigs = new Set(hiddenEntries.map(_timelineEntrySignature).filter(Boolean));
  if (!hiddenSigs.size) return timelineText;
  const lines = timelineText.split('\n').filter(function (line) {
    return !hiddenSigs.has(_timelineEntrySignature(line));
  });
  return lines.join('\n');
}

// ── Single-unit rebuild ───────────────────────────────────────────────────────
// Rebuild ONE unit's timeline now (e.g. right after its offsite/WR data was
// refreshed on open). Pushes the row as a partialMerge so the grid is never
// replaced by a 1-row list. One rebuild per unit at a time.
const _unitRebuilds = new Set();
async function rebuildUnitTimeline(row, opts) {
  opts = opts || {};
  const id = row && String(row.equipmentId || '').trim();
  if (!id || _unitRebuilds.has(id)) return { ok: false, skipped: id ? 'in-progress' : 'no-unit' };
  _unitRebuilds.add(id);
  try {
    const push = typeof opts.pushData === 'function'
      ? (p) => opts.pushData({ rows: (p && p.rows) || [row], partialMerge: true, _partial: 'timeline-rebuild' })
      : null;
    // force: an explicit single-unit rebuild (unit opened / inputs changed) must never be skipped.
    await runOrchaDeepScan([row], { pushData: push, pushStatus: opts.pushStatus || (() => {}), payload: {}, force: true });
    return { ok: true, timeline: row.repairTimeline || '' };
  } finally {
    _unitRebuilds.delete(id);
  }
}

// Detected unit -> unified notifier note (design §D6). 'ready-maybe' is shared
// with the change digest's P1b key so a weak text signal never claims the
// API-confirmed 'ready-api' key.
function _repairDoneNote(u) { return {
  key: `${u.id}|ready-maybe|${u.wr}`, unit: u.id, wr: u.wr, family: 'ready-maybe', icon: '✅', title: 'Repair done?',
  text: `${u.id} repair looks complete (${String(u.signal).slice(0, 80)}). Verify and flip to Available.`,
  source: 'deep-scan', severity: 'high' }; }
function _outOfScopeNote(u) { return {
  key: `${u.id}|out-of-scope|${u.wr}`, unit: u.id, wr: u.wr, family: 'out-of-scope', icon: '⚠️', title: 'Needs re-routing',
  text: `${u.id} needs re-routing (vendor says out of scope). Consider dealer/OEM.`,
  source: 'deep-scan', severity: 'medium' }; }

module.exports = { runOrchaDeepScan, rebuildUnitTimeline, deepScanBatchSize, DS_BATCH_SIZE, isOffsiteCacheFresh, OFFSITE_CACHE_FRESH_MS, _mergeManualEntries, _filterHiddenEntries, _timelineEntrySignature, _stripTrailingGapFillers, _aiInputSig, _repairDoneNote, _outOfScopeNote,
  _processUnit, TL_DEADLINE_MS, TL_REVIEW_MIN_MS, TL_REVIEW_CALL_MS,
  _finishTimeline, cleanTimelineMeta: TT.cleanTimelineMeta, reconcileGapRanges: TT.reconcileGapRanges,
  sourceEventMds: TT.sourceEventMds, carryPriorHistory: TT.carryPriorHistory };
