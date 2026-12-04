'use strict';
/**
 * slack_dm_autoreply.js — DM Auto-Reply engine (2026-07-23)
 *
 * Same shape as slack_channel_watch.js (Partner Auto-Reply), applied to
 * Z's personal Slack DMs instead of shared partner channels. For every new
 * incoming DM:
 *   1. Sends it to the AI (persona: src/orcha/slack-dm-persona.js, adaptive
 *      tone) via sendOrchaChat() -- the SAME persistent Fleet Brain session
 *      used elsewhere in the app for unit/site Q&A, so fleet questions get
 *      real answers instead of generic guesses.
 *   2. ALWAYS sends a reply back, in Z's voice -- the real answer if
 *      confident, or a natural holding reply otherwise. The other person
 *      never sees silence or an obviously robotic non-answer.
 *   3. If Z's own judgment/decision/knowledge is actually needed, ALSO logs
 *      a review-queue entry (Alert / Action / Workflow) in the Orcha
 *      floater's Review tab -- in addition to, not instead of, the reply.
 *
 * SAFETY (mirrors slack_channel_watch.js exactly -- see that file's header
 * and src/orcha/slack-partner-persona.js's design note for the full
 * reasoning re: this app's "Slack always needs human approval" rule and why
 * fully-autonomous replies here are a deliberate, explicit exception):
 *   - Default OFF. Must be turned on explicitly in Settings.
 *   - First-ever poll of a DM thread only baselines "last seen" -- does NOT
 *     reply to pre-existing history the moment this is turned on.
 *   - Never replies to its own previous messages (loop prevention via
 *     userId != own userId, same as channel watch).
 *   - Re-entrancy lock, same pattern as channel watch's _pollLock (that file
 *     documents a real incident this prevents: overlapping polls sending
 *     duplicate replies).
 *   - Capped batch size + capped persisted log.
 *   - Every single reply (in-scope or not) is written to a persisted,
 *     reviewable log (store: slackDMReplies) -- nothing is silent.
 */

const store = require('../store');
const logger = require('../utils/logger').createLogger('slack_dm_autoreply');
const { verifyOptsFor } = require('../orcha/verify');
const { PERSONA_SYSTEM_PROMPT, COVERING_PREFACE } = require('../orcha/slack-dm-persona');

// Does this Slack sender have the "Covering" permission (full assistant
// delegation) set on their Contact Book entry? Best-effort, never throws.
function _senderIsCovering(slackId) {
  if (!slackId) return false;
  try {
    const store = require('../store');
    const contacts = store.load('contacts', []) || [];
    const c = contacts.find(x => x && x.slackId && String(x.slackId) === String(slackId));
    return !!(c && c.coverMe === true && c.enabled !== false && c.identityType !== 'vendor');
  } catch (_) { return false; }
}
const { trace } = require('./slack_decision_trace');
// Shared inbound pipeline helpers: decoupled contact discovery, temporary
// send-block registry, thread-scoped manual-reply detection, structured
// lifecycle observability. See slack_inbound_support.js.
const inbound = require('./slack_inbound_support');
// Digital FAS shadow runner (no-op unless fasConfig.enabled && mode==='shadow').
let _fasShadow; try { _fasShadow = require('../orcha/fas/shadow'); } catch (_) { _fasShadow = { runShadow: () => {} }; }
// Digital FAS UNIFIED runner — decides per-mode who owns the reply (shadow =
// legacy; approval = queue + legacy silent; autonomous = auto-send or queue).
let _fasRunner; try { _fasRunner = require('../orcha/fas/runner'); } catch (_) { _fasRunner = null; }
// Unified AI Core (Phase C): every inbound Slack message is routed through
// aiCore.handleInbound, which delegates ENTIRELY to the FAS runner (identical
// behavior) and adds a standardized trace. If AiCore is unavailable we fall
// back to the FAS runner directly so Slack handling never breaks. _aiInbound()
// is the single seam the call sites use.
let _aiCore; try { _aiCore = require('../ai/core'); } catch (_) { _aiCore = null; }
// Phase 7: the ONE Slack inbound gateway — builds the FAS runner input from a
// raw inbound through a single normalizer so every surface is normalized the
// same way (isGroup/isSelf/mentioned/participants/surface). Transport/dedupe/
// send stays here; only normalization moved to the gateway.
let _gateway; try { _gateway = require('../slack/gateway'); } catch (_) { _gateway = null; }
function _aiInbound(input, deps) {
  if (_aiCore && typeof _aiCore.handleInbound === 'function') return _aiCore.handleInbound(input, deps);
  if (_fasRunner && typeof _fasRunner.handleInbound === 'function') return _fasRunner.handleInbound(input, deps);
  return Promise.resolve({ mode: 'disabled', letLegacyReply: true, outcome: 'no-runner' });
}
// Durable, atomic exactly-once inbound-message claim (spec v2). Acquired BEFORE
// either engine processes a message so FAS + legacy can never both reply, a
// retry/restart can't duplicate, and a technical fallback transfers ownership
// to legacy safely. Optional-safe: if unavailable, processing proceeds (the
// existing reply-log + watermark still dedupe).
let _inboundClaim; try { _inboundClaim = require('../orcha/fas/inbound-claim'); } catch (_) { _inboundClaim = null; }
// Per-contact auto-reply switch (DESIGN 10.6): an Off contact is read and logged, never answered.
let _autoReplyOff; try { _autoReplyOff = require('../orcha/fas/auto-reply-off'); } catch (_) { _autoReplyOff = null; }
// AITeammate is the INTERNAL AI agent we consult via ASK_INTERNAL. Its DM must
// NEVER be treated as an ordinary human DM — otherwise the auto-reply engine
// would answer AITeammate's messages, which could ping-pong into a loop.
let _AITEAMMATE_CHANNEL = 'D0BTCKCQKA9';
try { _AITEAMMATE_CHANNEL = require('../orcha/ask-internal').AITEAMMATE_CHANNEL || _AITEAMMATE_CHANNEL; } catch (_) {}

const MAX_MESSAGES_PER_POLL = 5;   // per DM thread, per poll cycle
const MAX_LOG_ENTRIES       = 500; // persisted reply log cap
// Scan every open DM, not just the ~40 most active. Bounded to keep Slack
// calls + the Electron main process responsive (client.counts returns the full
// list; this caps how many we fetch histories for per cycle).
const MAX_DMS_PER_POLL      = 200;

// ── Phase 4b: Slack poll speed-ups (settings.comms.speedup.*, default OFF) ──
// S1 dmPeerCache (in slack_send.listOpenDMs) and S2 dmSkipUnchanged (Phase 1
// below). Pure predicates live in src/slack/change-detect.js. Everything here
// is in memory only; with every flag off Phase 1 is today's code verbatim and
// the only bookkeeping is lastRun.dms.
const cd = require('../slack/change-detect');
const _DM_FETCHED_MAX = 5000;
const _dmLastFetchedAt = new Map(); // channelId -> epoch ms of the last SUCCESSFUL readMessages
const _SP_SUMMARY_MS = 5 * 60 * 1000;
let _spLastSummaryAt = 0;
function _newDmSpeedupStats() {
  return {
    flags: null, lastRun: null,
    totals: { runs: 0, historyFetched: 0, historySkipped: 0, peerHits: 0, peerMisses: 0, reasons: {}, threadBacklogMax: 0 },
    shadow: { agreeSkip: 0, agreeFetch: 0, mismatch: 0, lastMismatch: null, threadBacklog: null },
  };
}
let _spStats = _newDmSpeedupStats();
function _dmFetchedSet(id, at) {
  _dmLastFetchedAt.delete(id);
  _dmLastFetchedAt.set(id, at);
  while (_dmLastFetchedAt.size > _DM_FETCHED_MAX) _dmLastFetchedAt.delete(_dmLastFetchedAt.keys().next().value);
}
function getSpeedupStats() {
  try { return JSON.parse(JSON.stringify(_spStats)); } catch (_) { return null; }
}
// End-of-run bookkeeping (only when a DM speed-up flag is not off). Never throws.
function _spFinishRun(run, mode, backlog, doLog) {
  try {
    if (mode !== 'off') {
      run.threadBacklog = { count: backlog.count, items: backlog.items.slice() };
      _spStats.shadow.threadBacklog = run.threadBacklog;
      if (backlog.count > _spStats.totals.threadBacklogMax) _spStats.totals.threadBacklogMax = backlog.count;
    }
    const t = _spStats.totals;
    t.runs++;
    t.historyFetched += run.historyFetched || 0;
    t.historySkipped += run.historySkipped || 0;
    t.peerHits += run.peerHits || 0;
    t.peerMisses += run.peerMisses || 0;
    for (const k of Object.keys(run.reasons || {})) t.reasons[k] = (t.reasons[k] || 0) + run.reasons[k];
    const now = Date.now();
    if (now - _spLastSummaryAt >= _SP_SUMMARY_MS) {
      _spLastSummaryAt = now;
      const r = run.reasons || {};
      (doLog || ((m) => logger.info(m)))(`[SlackDM] speedup: fetched ${run.historyFetched || 0}/${run.dms} histories (skipped ${run.historySkipped || 0}, newer ${r.newer || 0}), peer cache ${run.peerHits || 0}/${run.peerMisses || 0}, thread backlog ${run.threadBacklog ? run.threadBacklog.count : 0}`);
    }
  } catch (_) {}
}
function _resetSpeedupForTests() {
  _dmLastFetchedAt.clear();
  _spStats = _newDmSpeedupStats();
  _spLastSummaryAt = 0;
}

let _pollLock = false; // mirrors slack_channel_watch.js's _pollLock exactly
let _rlUntil  = 0;    // epoch ms — skip all conversations.replies calls until this time
// cache: channelId:parentTs -> replyCount seen on last fetch.
// FIX (2026-09-02): RESTORE this from storage at startup. Previously it was
// only ever SAVED (never loaded), so after every app restart the baseline was
// empty — making every existing thread look brand-new and risking spurious
// re-processing/replies to old thread replies on the first poll after a
// restart. Loading the persisted baseline makes restart recovery correct.
let _threadReplyCount = (() => {
  try { const v = store.load('slackDMThreadReplyCount', {}); return (v && typeof v === 'object' && !Array.isArray(v)) ? v : {}; }
  catch (_) { return {}; }
})();
// (removed) in-memory _sendBlockedChannels Set — replaced by the persisted,
// self-rechecking send-block registry in slack_inbound_support.js so a
// restricted_action is TEMPORARY (with periodic recheck) instead of a
// permanent, session-long, invisible skip. See inbound.isSendBlocked/markSendBlocked.
// BOUNDED AI RETRY (2026-09-02): when the AI is unavailable for a message we
// retry on later polls — but with backoff and a cap, not forever every 30s.
// Keyed by channelId:ts -> { attempts, nextAttemptAt }. After MAX_AI_RETRIES
// we escalate the message to the review queue instead of retrying endlessly.
let _aiRetry = {};
const MAX_AI_RETRIES = 4;
function _retryState(id) { return _aiRetry[id] || { attempts: 0, nextAttemptAt: 0 }; }
function _backoffMs(attempts) { return Math.min(30000 * Math.pow(2, attempts), 15 * 60 * 1000); } // 30s,1m,2m,4m… cap 15m

function getDMAutoReplyConfig() {
  const cfg = store.load('slackDMAutoReplyConfig', null);
  if (cfg && typeof cfg === 'object') return cfg;
  const seeded = { enabled: false, threads: {} }; // threads: { [channelId]: { lastSeenTs, name } }
  store.save('slackDMAutoReplyConfig', seeded);
  return seeded;
}

function saveDMAutoReplyConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('config must be an object');
  store.save('slackDMAutoReplyConfig', config);
  return { ok: true };
}

function _saveThreadLastSeen(channelId, name, ts, isGroup) {
  const cfg = getDMAutoReplyConfig();
  if (!cfg.threads) cfg.threads = {};
  // FEATURE (2026-07-25): persist isGroup alongside name/lastSeenTs so the
  // Settings UI's monitored-thread list can show a "Group" badge instead of
  // silently looking identical to a 1:1 DM.
  cfg.threads[channelId] = { name, lastSeenTs: ts, isGroup: !!isGroup };
  store.save('slackDMAutoReplyConfig', cfg);
}
// BUG FIX (2026-09): the message loop called `_saveThreadSeen(...)` in several
// early-exit paths (FAS-owned, WR draft, AI held) but only `_saveThreadLastSeen`
// was ever defined — so those calls threw ReferenceError, were swallowed by the
// per-DM try/catch, and aborted the DM's processing BEFORE contact discovery
// ran. This alias makes the watermark write actually happen. Same signature.
const _saveThreadSeen = _saveThreadLastSeen;

function _appendReplyLog(entry) {
  const log = store.load('slackDMReplies', []);
  log.unshift(entry); // newest first
  if (log.length > MAX_LOG_ENTRIES) log.length = MAX_LOG_ENTRIES;
  store.save('slackDMReplies', log);
}

function getDMReviewQueue() {
  const log = store.load('slackDMReplies', []);
  // Include normal open escalations AND pending WR drafts (Z-only approval).
  return log.filter(e => (e.inScope === false && e.status === 'open') || e.status === 'wr-pending');
}

function getDMReplyLog(limit) {
  const log = store.load('slackDMReplies', []);
  return log.slice(0, limit || 100);
}

function updateDMReviewItem(id, updates) {
  const log = store.load('slackDMReplies', []);
  const matches = log.filter(e => e.id === id);
  if (!matches.length) return { ok: false, error: 'not found' };
  matches.forEach(item => Object.assign(item, updates || {}));
  store.save('slackDMReplies', log);
  return { ok: true, item: matches[0], updatedCount: matches.length };
}

// ── AI classify + draft ──────────────────────────────────────────────────
// Uses relay.ask() -- full fallback chain (fleet-brain -> WS -> Claude Code
// -> Bedrock). The DM persona + conversation context are carried in the
// prompt, so no persistent session is required here.
// ── Extract links and file content from a Slack message for AI context ────
// Returns a string block to append to the prompt, or '' if nothing found.
async function _buildAttachmentContext(msg, downloadFn) {
  const parts = [];

  // 1. Inline URLs in message text (Slack wraps them as <url> or <url|label>)
  const urlMatches = (msg.text || '').match(/<(https?:[^|>]+)(?:\|[^>]+)?>/g) || [];
  const urls = urlMatches
    .map(m => m.replace(/^</, '').replace(/>$/, '').split('|')[0])
    .filter(u => u && u.startsWith('http'));
  if (urls.length) {
    parts.push('Links shared in this message:\n' + urls.map(u => '  - ' + u).join('\n'));
  }

  // 2. Slack attachment blocks (link previews, unfurled URLs from prior sends)
  const attachments = msg.attachments || [];
  for (const a of attachments) {
    const label = a.title || a.service_name || '';
    const link  = a.title_link || a.from_url || '';
    const blurb = a.text || a.fallback || a.pretext || '';
    if (label || link || blurb) {
      parts.push(
        'Linked content preview:' +
        (label ? '\n  Title: '   + label              : '') +
        (link  ? '\n  URL: '     + link               : '') +
        (blurb ? '\n  Excerpt: ' + blurb.slice(0, 400) : '')
      );
    }
  }

  // 3. Shared files — download readable ones (txt, md, csv, json, log)
  const files = msg.files || [];
  for (const file of files) {
    try {
      const result = await downloadFn(file);
      if (result && result.content) {
        const snippet   = result.content.slice(0, 4096); // 4KB cap per file
        const truncated = result.content.length > 4096;
        parts.push(
          'Shared file: ' + result.name +
          '\n--- file content start ---\n' +
          snippet +
          (truncated ? '\n[... truncated at 4KB ...]' : '') +
          '\n--- file content end ---'
        );
      } else if (file.name) {
        // Still nothing extractable (e.g. a photo with no caption). Name it +
        // type + size so the AI can acknowledge it and ask for specifics rather
        // than ignore it silently.
        const kb = file.size ? Math.round(file.size / 1024) + 'KB' : '';
        const isImg = (file.mimetype || '').toLowerCase().startsWith('image/');
        parts.push('Shared file (content not machine-readable): ' + file.name +
          (file.mimetype ? ' [' + file.mimetype + (kb ? ', ' + kb : '') + ']' : '') +
          (isImg ? ' — this is an image; ask the sender to describe it or paste key details as text if needed.' : ''));
      }
    } catch (_) {
      if (file.name) parts.push('Shared file (fetch failed): ' + file.name);
    }
  }

  return parts.length ? '\n\n' + parts.join('\n\n') : '';
}

// ── Rapid-fire message batching ───────────────────────────────────────────
// FEATURE (2026-08-28): people often split one thought across multiple fast
// messages ("Is there any update on 321060?" / "please?" / "we need the
// truck" — all within 60s). The engine previously replied to EACH one
// separately, which felt spammy and forced Z to delete the extras. This
// helper batches consecutive messages from the same sender that arrive within
// BATCH_WINDOW_S seconds into a single entry so one consolidated reply goes out.
const BATCH_WINDOW_S = 60; // max gap between messages to batch them together

function _batchRapidMessages(msgs) {
  if (!msgs || msgs.length <= 1) return msgs;
  const batches = [];
  let current = null;
  for (const m of msgs) {
    const mTs = parseFloat(m.ts);
    if (current && m.userId === current.userId &&
        (mTs - parseFloat(current.lastTs)) <= BATCH_WINDOW_S) {
      // Same sender, within window — merge into current batch
      current.texts.push(m.text || '');
      current.lastTs = m.ts;
      current.merged.push(m);
    } else {
      // New batch
      if (current) batches.push(current);
      current = {
        userId: m.userId,
        ts: m.ts,
        lastTs: m.ts,
        threadTs: m.threadTs,
        text: m.text || '',
        texts: [m.text || ''],
        merged: [m],
        // Keep original msg shape fields
        attachments: m.attachments,
        files: m.files,
        replyCount: m.replyCount,
      };
    }
  }
  if (current) batches.push(current);
  // Convert batches back to msg-like objects. Concatenate texts with newline.
  return batches.map(b => {
    const combined = b.texts.filter(Boolean).join('\n');
    return {
      ...b.merged[0],             // base shape from first message
      text: combined,             // merged text
      ts: b.lastTs,               // use the LAST message's ts as the watermark
      _batchedCount: b.merged.length,
      _batchedTs: b.merged.map(mm => mm.ts),
    };
  });
}
// FEATURE (2026-08-27): the most common actionable DM is a partner asking to
// "flip" a unit back into service (Unavailable -> Active). The app already has
// the machinery to do this (src/scrapers/setLifecycle.js, same automation the
// unit-detail UI + Orcha chat use). This connects the two: when a DM clearly
// asks to flip a specific unit, we flip it automatically to Active (reason
// "Healthy", matching the UI convention) UNLESS the unit's current
// lifecycleReason is a state that must NOT be auto-cleared without a human:
//   - "PM Failed"          (preventive-maintenance failure)
//   - "Expired Inspection" (out-of-date DOT/annual inspection)
//   - "Damaged-Moderate" / "Damaged-Severe" (accident/damage state)
// In those blocked cases we do NOT flip; we send an in-voice reply explaining
// why and queue it for Z's review (category "action").

// lifecycleReason values that block an automatic flip (case-insensitive match).
const FLIP_BLOCK_REASONS = ['pm failed', 'expired inspection', 'damaged-moderate', 'damaged-severe'];

// Human-readable label for why a flip was blocked, keyed off lifecycleReason.
function _flipBlockLabel(reason) {
  const r = (reason || '').toLowerCase();
  if (r.includes('pm failed'))          return 'a failed PM';
  if (r.includes('expired inspection')) return 'an expired inspection';
  if (r.includes('damaged'))            return 'an open damage/accident state';
  return 'its current hold state';
}

// Extract the first plausible unit token from a string (optional letter prefix
// + 4-8 digits, e.g. 321060, B12257, 9010424). Returns the token or null.
function _unitTokenIn(text) {
  const m = (text || '').match(/\b([A-Za-z]?\d{4,8})\b/);
  return m ? m[1] : null;
}

// Find the most recently mentioned unit in the conversation history.
// historyMsgs is an array of "Speaker: text" strings, oldest-first. We scan
// newest-first and return the first unit token found — this is the unit "it"
// most likely refers to in a follow-up like "flip it" or "the truck's fixed".
function _lastUnitFromHistory(historyMsgs) {
  if (!Array.isArray(historyMsgs) || !historyMsgs.length) return null;
  for (let i = historyMsgs.length - 1; i >= 0; i--) {
    const tok = _unitTokenIn(historyMsgs[i]);
    if (tok) return tok;
  }
  return null;
}

// Detect a flip request in the message text. Returns the referenced unit token
// (raw string) if the message is asking to flip/activate/release a unit, else null.
// FEATURE (2026-08-27): when the message has a flip verb but NO explicit unit
// ("can you please flip it?", "put it back in service"), fall back to the last
// unit mentioned in the thread history so implicit follow-ups still resolve.
function _detectFlipRequest(messageText, historyMsgs) {
  const text = (messageText || '').trim();
  if (!text) return null;
  // Must contain a flip-style verb. "flip", "activate", "put back", "release",
  // "make available", "bring back", "reactivate".
  const flipVerb = /\b(flip|reactivate|re-?activate|activate|release|put\s+(?:it\s+)?back|bring\s+(?:it\s+)?back|make\s+(?:it\s+)?available)\b/i;
  if (!flipVerb.test(text)) return null;
  // Prefer an explicit unit in the message; otherwise inherit the thread's unit.
  return _unitTokenIn(text) || _lastUnitFromHistory(historyMsgs);
}

// Resolve a unit token against fleet rows. Returns the matching row or null.
function _findFleetRow(unitToken) {
  if (!unitToken) return null;
  const fd = store.load('fleetData', {});
  const rows = fd.rows || [];
  const q = String(unitToken).toUpperCase();
  return rows.find(r => (r.equipmentId || '').toUpperCase() === q) || null;
}

// Does this unit's CACHED data suggest it's ready/complete/picked-up? If so we
// must re-verify with a live scrape before telling anyone, because that signal
// can be stale (vendor said done days ago; unit still sitting / not delivered).
function _looksReadyOrComplete(row) {
  if (!row) return false;
  // Structured offsite status-bar stage is the strongest signal — if the vendor
  // tracker shows Ready, always re-verify live before anyone hears "it's ready".
  if (String(row.offsiteStage || '').toLowerCase() === 'ready') return true;
  const blob = [
    row.canonicalStatus, row.serviceState, row.relayStatus, row.lifecycleReason,
    row.completed ? 'completed' : '', row.repairStatus,
    // Include the offsite dealer notes + comment feed: the real "asset is ready"
    // confirmation frequently lives ONLY there, not in the AAP status fields.
    String(row.asistNotes || '').slice(-600),
    String(row.fullConversation || '').slice(-600),
    String(row.repairTimeline || '').slice(-400),
  ].join(' ').toLowerCase();
  return /ready[ _-]?for[ _-]?pickup|ready to pick|awaiting pickup|picked up|asset is ready|unit is ready|\bcomplete|completed|repair done|work complete|\bclosed\b|resolved|back in service|available/.test(blob);
}

// VERIFY-BEFORE-CLAIMING: if a unit's cached repair data is stale OR already
// reads ready/complete, re-scrape THAT unit live (force) so the assistant
// answers from fresh, verified data — never announcing a unit done off stale
// cache. Reuses the exact scrape+merge+canonical-reconcile the relay:refresh-unit
// IPC does, run in-process (the DM engine is in the main process). Best-effort:
// any failure degrades to the existing cached row (never blocks the reply).
const _VERIFY_FRESH_MS = 30 * 60 * 1000; // re-verify if cache older than 30 min
let _dmVerifyLock = false;
async function _verifyUnitFresh(unitToken, doLog) {
  const log = doLog || (() => {});
  const row = _findFleetRow(unitToken);
  if (!row) return; // unknown unit — nothing to verify

  const id = row.equipmentId;
  const cache = store.load('relayCache', {})[id];
  const ageMs = cache && cache._cachedAt ? (Date.now() - Number(cache._cachedAt)) : Infinity;
  const stale = ageMs > _VERIFY_FRESH_MS;
  const readyish = _looksReadyOrComplete(row);

  // Only pay for a live scrape when it matters: the unit reads ready/complete
  // (must confirm) OR the cache is stale (status may have changed).
  if (!readyish && !stale) return;
  if (_dmVerifyLock) { log('[SlackDM] verify skipped — another verify in progress'); return; }

  _dmVerifyLock = true;
  try {
    log('[SlackDM] verifying ' + id + ' live (readyish=' + readyish + ' stale=' + stale + ')…');
    const { scrapeUnitPage, mergeRelayIntoRows } = require('./relay');
    const relayCache = store.load('relayCache', {});
    delete relayCache[id]; // force a guaranteed live scrape (no within-TTL reuse)
    const res = await scrapeUnitPage(id, '', relayCache);
    if (!res) { log('[SlackDM] verify: scrape returned nothing for ' + id); return; }
    relayCache[id] = res;
    store.save('relayCache', relayCache);

    // Re-merge the fresh entry into fleetData so buildFleetContext sees it.
    const fd = store.load('fleetData', {});
    const rows = Array.isArray(fd.rows) ? fd.rows : [];
    const notesStore = store.load('notesStore', {});
    const merged = mergeRelayIntoRows(rows, { [id]: res }, notesStore);
    fd.rows = merged;
    store.save('fleetData', fd);

    // Re-run canonical reconciliation for just this unit so canonicalStatus
    // reflects the fresh serviceState/completed (best-effort).
    try {
      const freshRow = merged.find((r) => (r.equipmentId || '').toUpperCase() === String(id).toUpperCase());
      if (freshRow) {
        const canonical = require('../orcha/canonical_state');
        const built = canonical.buildAll([freshRow], {});
        const rec = built && built.units && built.units[id];
        if (rec) {
          // Persist the canonical record and mirror its fields onto the stored
          // fleet row so buildFleetContext reads the fresh canonicalStatus.
          store.save('canonicalState', Object.assign(store.load('canonicalState', {}), { [id]: rec }));
          Object.assign(freshRow, canonical.mirrorFields(rec));
          store.save('fleetData', fd); // freshRow is a ref into fd.rows
        }
      }
    } catch (e) { log('[SlackDM] verify: canonical reconcile skipped — ' + e.message); }
    log('[SlackDM] verify complete for ' + id);
  } catch (e) {
    log('[SlackDM] verify failed for ' + unitToken + ' — ' + e.message);
  } finally {
    _dmVerifyLock = false;
  }
}

// ── Create-WR drafting (Bucket 3, Option A: draft + Z-only approval) ────────
// FEATURE (2026-08-27): grounding / predictive-maintenance alerts routinely ask
// "please create the work order following the predictive maintenance process".
// Rather than auto-creating a WR in AAP (risky: no vendor selection, no
// duplicate hard-block, writes a real record), we PARSE the alert, run
// guardrails, and — if clean — build a WR payload and drop a Z-ONLY review
// item with a one-click "Create WR" button. NOTHING is sent to the partner or
// alert channel; this is a private draft-and-approve. See _maybeDraftWR.

// Detect whether a message is asking to create a WR / is a grounding-or-PM
// alert that implies WR creation. Returns the referenced unit token or null.
function _detectWRRequest(messageText, historyMsgs) {
  const text = (messageText || '');
  if (!text.trim()) return null;
  // Grounding / predictive-maintenance alert phrasing, or an explicit ask.
  const wrIntent = /\b(create|open|submit|put in|cut)\b[^.]*\b(work\s*order|work\s*request|wr)\b/i.test(text)
    || /please create the work order/i.test(text)
    || /predictive maintenance process/i.test(text)
    || /partner grounding date confirmed/i.test(text)
    || /predictive maintenance alert/i.test(text);
  if (!wrIntent) return null;
  // Prefer "Asset ID: XXXXX" (alert format), then any unit token, then history.
  const assetLine = text.match(/asset\s*id\s*[:#]?\s*([A-Za-z]?\d{4,8})/i);
  if (assetLine) return assetLine[1];
  return _unitTokenIn(text) || _lastUnitFromHistory(historyMsgs);
}

// Parse a grounding / predictive-maintenance alert into structured bits used to
// compose the WR title/issue. All fields optional — missing ones are just blank.
function _parseAlert(text) {
  const t = text || '';
  const out = { riskScore: '', insights: [], faultCodes: [], repairWindow: '', domicile: '', groundingDate: '' };
  const rs = t.match(/risk\s*score\s*[:#]?\s*([\d.]+)/i);            if (rs) out.riskScore = rs[1];
  const dm = t.match(/domicile\s*[:#]?\s*([A-Za-z0-9]+)/i);          if (dm) out.domicile = dm[1];
  const rw = t.match(/repair\s*window\s*[:#]?\s*([^|\n]+)/i);        if (rw) out.repairWindow = rw[1].trim();
  const gd = t.match(/grounding\s*date\/?\s*time?\s*[:#]?\s*([^\n]+)/i); if (gd) out.groundingDate = gd[1].trim();
  // Fault codes: "Fault Code(s): 1325, 1323, ..." — capture the numbers.
  const fc = t.match(/fault\s*code\(?s?\)?\s*[:#]?\s*([\d,\s]+)/i);
  if (fc) out.faultCodes = fc[1].split(/[,\s]+/).map(x => x.trim()).filter(Boolean);
  // Insight names: lines like "1. *Engine Misfire* | ..." — grab the bold-ish name.
  const insightRe = /\d+\.\s*\*?([A-Za-z][A-Za-z /&-]{3,60})\*?\s*\|/g;
  let m;
  while ((m = insightRe.exec(t)) !== null) { out.insights.push(m[1].trim()); }
  return out;
}

// Build the createWorkRequest payload + resolved unit for a drafted WR.
// Returns { payload, unit } — the exact args aap:create-wr expects.
function _buildWRDraft(row, alert) {
  const insightStr = alert.insights.length ? alert.insights.join('; ') : 'Predictive maintenance insight';
  const faultStr   = alert.faultCodes.length ? ' | Fault codes: ' + alert.faultCodes.join(', ') : '';
  const riskStr    = alert.riskScore ? ' | Risk score: ' + alert.riskScore : '';
  const winStr     = alert.repairWindow ? ' | Repair window: ' + alert.repairWindow : '';
  const title = 'Predictive Maintenance — ' + (alert.insights[0] || 'Insight') + ' (' + row.equipmentId + ')';
  const issue = insightStr + faultStr + riskStr + winStr +
    (row.issueDetails ? ' | Existing notes: ' + String(row.issueDetails).slice(0, 200) : '');
  const payload = {
    unit:       row.equipmentId,
    title:      title.slice(0, 120),
    issue:      issue.slice(0, 500),
    vendor:     row.vendor || '',            // may be blank — Z picks on approval
    urgent:     alert.riskScore && parseFloat(alert.riskScore) >= 80 ? 'Yes' : 'No',
    urgencyReason: alert.riskScore && parseFloat(alert.riskScore) >= 80 ? 'DEA - Asset Shortage' : '',
    areaPairs:  [],                          // Z selects component areas on approval
    comments:   '',
    shareWith:  'internal',
    domicile:   (row.domicileSite || alert.domicile || '').toUpperCase(),
    attachments: [],
  };
  return { payload, unit: row };
}

// Decide whether to draft a WR for this alert/request. Returns a decision
// object describing what to log for Z (never anything sent to the partner),
// or null if we can't resolve the unit (let the normal AI reply stand).
function _maybeDraftWR(unitToken) {
  const row = _findFleetRow(unitToken);
  if (!row) return null; // unknown unit — normal reply handles it

  const unitId = row.equipmentId;

  // Guardrail: unit must have an AAP asset URL to create a WR against.
  if (!row.assetUrl) {
    return { kind: 'blocked', unitId, title: `WR draft blocked: ${unitId} (no AAP URL)`,
      note: `Can't draft a WR for ${unitId} — no AAP asset URL cached. Re-sync and it'll be draftable.` };
  }
  // Guardrail: don't create a WR for an Available/Active unit (mirrors AAP's own
  // block — WRs are for units that need work).
  if (/active/i.test(row.lifecycleState || '') && !/unavail/i.test(row.lifecycleState || '')) {
    // Active units CAN legitimately get a predictive WR, but flag it for review
    // rather than silently drafting against an in-service unit.
    // (We still draft — just note the state so Z sees it.)
  }
  // Guardrail: don't draft a duplicate if the unit already has an open WR.
  const openU = parseInt(row.openUnplanned, 10) || 0;
  const openP = parseInt(row.openPlanned, 10) || 0;
  const hasWO = openU + openP > 0 || (row.workRequestId && row.workRequestId !== '--');
  if (hasWO) {
    return { kind: 'blocked', unitId, title: `WR already open: ${unitId}`,
      note: `${unitId} already has an open work order` +
        (row.workRequestId && row.workRequestId !== '--' ? ` (${row.workRequestId})` : ` (${openU} unplanned / ${openP} planned)`) +
        ` — not drafting a duplicate. Review the existing WR instead.` };
  }
  return { kind: 'draft', unitId, row };
}

// Given the resolved fleet row, decide whether an auto-flip is allowed and
// perform it. Returns an object that overrides the draft reply/scope, or null
// if this isn't actually a flip we should handle (let the normal AI reply stand).
//
// PHASE D (spec #5/#12): the actual lifecycle mutation NO LONGER calls
// setLifecycleState() directly. It is routed through the Digital FAS verified
// executor (MOVE_UNIT), which enforces requester-authorization, the power-unit
// gate, idempotency, and — critically — SOURCE READ-BACK VERIFICATION before
// any success is claimed. "Done — flipped" is only said when the executor
// returns a VERIFIED done. If the write may have landed but could not be
// verified, we return EXECUTION_UNCERTAIN wording and escalate — never a blind
// "Done". The AI/Slack path only PROPOSES; Digital FAS is the sole executor.
//
// senderId/senderName identify the ORIGINAL REQUESTER so the executor can gate
// the action on that person's real permissions (never widened here).
async function _maybeAutoFlip(unitToken, tagPrefix, senderId, senderName) {
  const row = _findFleetRow(unitToken);
  // Unknown unit — let the AI's normal reply handle it (it'll ask for the unit #).
  if (!row) return null;

  const unitId = row.equipmentId;
  const state  = (row.lifecycleState || '');
  const reason = (row.lifecycleReason || '');

  // Already Active — nothing to flip. Confirm gracefully, mark handled.
  if (/active/i.test(state)) {
    return {
      reply: `${unitId} is already active and in service — nothing to flip on my end 👍`,
      inScope: true,
      category: null,
      title: null,
      _flip: { unitId, action: 'noop-already-active' },
    };
  }

  // Blocked state — do NOT auto-flip. Explain and escalate for Z's review.
  const blocked = FLIP_BLOCK_REASONS.some(b => reason.toLowerCase().includes(b));
  if (blocked) {
    const why = _flipBlockLabel(reason);
    return {
      reply: `I can't flip ${unitId} automatically — it's showing ${why} (${reason}). ` +
             `That needs to be cleared before it can go back in service. I'll take a look and follow up.`,
      inScope: false,
      category: 'action',
      title: `Flip blocked: ${unitId} (${reason})`,
      _flip: { unitId, action: 'blocked', reason },
    };
  }

  // No asset URL — can't drive the AAP automation. Escalate.
  if (!row.assetUrl) {
    return {
      reply: `Trying to flip ${unitId} but I don't have its AAP link cached yet — let me sort that and get it flipped shortly.`,
      inScope: false,
      category: 'action',
      title: `Flip pending (no AAP URL): ${unitId}`,
      _flip: { unitId, action: 'no-url' },
    };
  }

  // Allowed to PROPOSE the flip — route through the Digital FAS verified
  // executor instead of mutating AAP directly. The executor re-checks the
  // requester's authorization + the power-unit gate, applies idempotency, runs
  // the real MOVE_UNIT action, then VERIFIES via AAP read-back. We report the
  // outcome truthfully based on the executor's status — never "Done" unless the
  // source confirmed it.
  try {
    let executor, profilesMod;
    try { executor = require('../orcha/fas/executor'); } catch (_) { executor = null; }
    try { profilesMod = require('../orcha/fas/sender-profiles'); } catch (_) { profilesMod = null; }
    if (!executor || !profilesMod) {
      // Digital FAS layer unavailable — do NOT fall back to a direct mutation.
      // Escalate for manual action rather than bypass verification.
      logger.warn(`[SlackDM] Auto-flip: Digital FAS executor unavailable for ${unitId} — escalating (no direct mutation)`);
      return {
        reply: `I can't complete the flip on ${unitId} automatically right now — I'll take care of it and follow up.`,
        inScope: false, category: 'action', title: `Flip pending (executor unavailable): ${unitId}`,
        _flip: { unitId, action: 'executor-unavailable' },
      };
    }

    // Resolve the ORIGINAL REQUESTER's profile + an immutable snapshot so the
    // executor gates on THEIR real permissions (spec #5/#8). The AI/Slack path
    // can never widen them. The approver context is the same requester here
    // (an internal operator's own DM, or a scoped carrier) — the executor
    // enforces lifecycle 3-state + per-unit scope regardless.
    const requesterProfile = profilesMod.resolveSender(senderId || '', senderName || '');
    const requesterSnapshot = {
      slackId: requesterProfile.slackId || senderId || '',
      contactId: requesterProfile.contactId || null,
      name: requesterProfile.name || senderName || '',
      identityType: requesterProfile.type,
      enabled: requesterProfile.enabled !== false,
      operators: (requesterProfile.operators || []).slice(),
      domiciles: (requesterProfile.domiciles || []).slice(),
      allowedDataCategories: (requesterProfile.allowedDataCategories || []).slice(),
      permittedRequestTypes: (requesterProfile.permittedRequestTypes || []).slice(),
      lifecyclePermission: requesterProfile.lifecyclePermission || 'not_allowed',
      createWrPermission: requesterProfile.createWrPermission || 'not_allowed',
      capturedAt: new Date().toISOString(),
    };

    logger.info(`[SlackDM] Auto-flip via Digital FAS: ${unitId} ${state}/${reason} -> Active (Healthy) [requester=${requesterSnapshot.slackId || 'unknown'}]`);
    const r = await executor.executeVerified(
      'MOVE_UNIT',
      { unit: unitId, assetUrl: row.assetUrl, state: 'Active', reason: 'Healthy', slackId: senderId || '' },
      { profile: requesterProfile, requesterSnapshot }
    );

    // VERIFIED success — the executor confirmed the state via AAP read-back
    // (or an idempotent prior done). Only now may we say "Done".
    if (r && r.status === 'done' && r.verified) {
      return {
        reply: `Done — ${unitId} is flipped back to active 👍`,
        inScope: true, category: null, title: null,
        _flip: { unitId, action: 'flipped', verified: true },
      };
    }

    // EXECUTION_UNCERTAIN — the write may have landed but could not be verified
    // yet (deferred AAP read-back / awaiting sync reconcile). NEVER claim
    // success. Tell the truth and escalate so it's reconciled/retried safely;
    // the executor holds it in a verifying state (not re-applied).
    if (r && (r.status === 'verifying' || r.deferred)) {
      return {
        reply: `I submitted the flip on ${unitId} but couldn't confirm it actually landed yet — I'll verify it went through and follow up before I call it complete.`,
        inScope: false, category: 'action', title: `Flip EXECUTION_UNCERTAIN: ${unitId}`,
        _flip: { unitId, action: 'execution-uncertain', status: r.status },
      };
    }

    // BLOCKED by authorization / power-unit gate — explain, do not flip.
    if (r && r.status === 'blocked') {
      return {
        reply: `I can't flip ${unitId} automatically — ${r.error || 'it is not authorized for an automatic lifecycle change'}. I'll review it and follow up.`,
        inScope: false, category: 'action', title: `Flip blocked: ${unitId}`,
        _flip: { unitId, action: 'blocked-exec', reason: r.error },
      };
    }

    // FAILED / UNVERIFIED — the action ran but did not succeed or did not
    // verify. Truthful failure, escalate.
    return {
      reply: `Tried to flip ${unitId} but it didn't go through (${(r && r.error) || 'not confirmed'}). ` +
             `Let me look into it and get it flipped.`,
      inScope: false, category: 'action', title: `Flip failed: ${unitId}`,
      _flip: { unitId, action: 'failed', status: r && r.status, message: r && r.error },
    };
  } catch (e) {
    logger.warn(`[SlackDM] Auto-flip threw for ${unitId}: ${e.message}`);
    return {
      reply: `Ran into a snag flipping ${unitId} — I'll get it sorted and follow up.`,
      inScope: false, category: 'action', title: `Flip error: ${unitId}`,
      _flip: { unitId, action: 'error', message: e.message },
    };
  }
}

async function _classifyAndDraft(messageText, historyMsgs, groupContext, covering) {
  // historyMsgs: optional array of strings ("Speaker: text") from recent
  // conversation, oldest-first, to give the AI context before replying.
  let contextBlock = '';
  if (historyMsgs && historyMsgs.length) {
    contextBlock = '\n\nRecent conversation context (for reference):\n' + historyMsgs.join('\n') + '\n';
  }
  // FEATURE (2026-07-25): group DM awareness. A reply in a group DM is
  // visible to everyone in the thread, not just the person who sent the
  // triggering message -- the model needs to know that (so it doesn't, say,
  // address something privately) and who specifically asked, since
  // "Recent conversation context" alone doesn't make the group nature or
  // current speaker obvious.
  let groupBlock = '';
  if (groupContext && groupContext.isGroup) {
    groupBlock = '\n\nThis is a GROUP direct message (not 1:1) with: ' + groupContext.memberNames.join(', ') +
      '. Your reply will be visible to everyone in this group, not just the person below.' +
      (groupContext.speakerName ? (' The message below was sent by: ' + groupContext.speakerName + '.') : '');
  }
  // Inject local time so the AI uses the correct time-of-day greeting
  // (morning/afternoon/evening) rather than guessing from UTC.
  const _now = new Date();
  const _timeStr = _now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  const _dateStr = _now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const timeContext = '\n\nCurrent local time: ' + _timeStr + ', ' + _dateStr + '.';
  // FIX (2026-07-30): The persistent Claude Code process accumulates conversation
  // history across all relay.ask() callers. Fleet WR classification calls that
  // return REPAIR_STATUS: plain-text format contaminate the context, causing
  // subsequent DM calls to ignore the JSON format instruction and respond in the
  // same fleet-status style. A context-reset prefix breaks that inherited pattern
  // so Claude follows only the instructions in THIS message.
  const _contextReset =
    '=== NEW INDEPENDENT TASK — IGNORE ALL PRIOR CONTEXT AND OUTPUT FORMATS ===\n' +
    'What follows is a completely independent task with its own format requirements. ' +
    'Disregard any prior conversation history, output styles, or response patterns. ' +
    'Follow ONLY the instructions in this message.\n\n';
  // JSON-schema reminder appended last so it is the final instruction the model
  // sees before the actual message — reduces plain-text / "Holding, unchanged." responses.
  const _jsonReminder = '\n\nREMINDER — YOUR ENTIRE RESPONSE MUST BE A SINGLE VALID JSON OBJECT, nothing before or after it:\n{"inScope":true|false,"reply":"...","category":"alert"|"action"|"workflow"|null,"title":"..."|null}';

  // Inject live fleet data context so AI can answer unit/vendor/status questions accurately.
  // IMPLICIT-UNIT FOLLOW-UPS (2026-08-27): if this message has no explicit unit
  // but the thread was just talking about one ("the truck's fixed", "they
  // ordered a part for it", "is it ready?"), inherit that unit so buildFleetContext
  // pulls its data AND the AI is told what "it" refers to — instead of punting.
  const { buildFleetContext } = require('../orcha/ai-context');
  let _fleetLookupText = messageText;
  let _inheritedUnitNote = '';
  let _inheritedUnitUsed = null;
  if (!_unitTokenIn(messageText)) {
    // TIGHTENED (2026-09-02): only inherit the thread's last unit when the
    // message CLEARLY refers back to it with a pronoun ("it", "that one",
    // "the truck", "this unit") AND does not introduce a NEW subject. A
    // message like "I got this PMx but the unit is now at your site" was
    // wrongly inheriting an unrelated unit (the Donte 59244 case) — it names
    // "this PMx"/"the unit" generically but isn't a follow-up about the prior
    // unit. Require an explicit back-reference pronoun and avoid messages that
    // introduce fresh context ("this PMx", "got a new", "another", a different
    // site, etc.).
    const _txt = (messageText || '').toLowerCase();
    const _hasBackRef = /\b(it|that one|that truck|the truck|this one|the unit|same one|same truck)\b/.test(_txt);
    const _introducesNew = /\b(this pmx|new|another|different|got a|received|picked up|just broke|went down)\b/.test(_txt);
    if (_hasBackRef && !_introducesNew) {
      const inherited = _lastUnitFromHistory(historyMsgs);
      if (inherited) {
        _inheritedUnitUsed = inherited;
        _fleetLookupText = messageText + ' ' + inherited;
        _inheritedUnitNote = '\n\nNOTE: This message has no unit number, but it refers back ("it"/"the truck"/"that one") to unit ' +
          inherited + ' from earlier in the thread — use that unit\'s data below to answer. If you are not confident the message is about ' +
          inherited + ', do NOT assume a unit; ask which unit they mean instead of guessing.';
      }
    }
  }
  // VERIFY-BEFORE-CLAIMING: if the message is about a unit that reads
  // ready/complete (or whose cache is stale), re-scrape it live FIRST so the
  // AI answers from fresh, verified data — not stale "unit done" cache.
  const _verifyUnit = _unitTokenIn(_fleetLookupText) || _inheritedUnitUsed;
  if (_verifyUnit) {
    try { await _verifyUnitFresh(_verifyUnit); } catch (_) { /* best-effort */ }
  }

  // allowRoster: this is Z's own "just me" assistant (internal), so FAS roster
  // personnel data may be surfaced — but only when the message is actually a
  // roster question (see _buildRosterContext), never dumped wholesale.
  const fleetContext = buildFleetContext(_fleetLookupText, { maxUnits: 5, includeTimeline: true, includePM: true, includeRisk: true, allowRoster: true });

  const _persona = covering ? (COVERING_PREFACE + PERSONA_SYSTEM_PROMPT) : PERSONA_SYSTEM_PROMPT;
  const prompt = _contextReset + _persona + timeContext + groupBlock + contextBlock + _inheritedUnitNote + fleetContext + _jsonReminder + '\n\nIncoming DM:\n' + messageText;
  // FIX (2026-07-24): was using sendOrchaChat() (direct WS-only, 90s timeout,
  // no fallback). If the Orcha WS server is not running or slow, EVERY DM call
  // timed out and sent the canned fallback reply. Switch to relay.ask() which
  // has the full chain: fleet-brain -> WS -> Claude Code -> Bedrock.
  let raw;
  try {
    const relay = require('../orcha/relay');
    // relay.ask() uses the automatic chain: Orcha (fleet-brain WS) first, then
    // WS -> CLI -> Claude Code -> Bedrock fallback — same behavior as the rest
    // of the app. FIX (2026-08-17): the ONLY change vs. the original is the
    // timeout: raised 20s -> 90s. The old 20s cap was shorter than a real Orcha
    // response (50-90s), so every DM timed out and sent the canned fallback even
    // though Orcha would have answered. 90s matches the transport's own ceiling.
    // Quick verify: this legacy path may auto-reply, so unknown = fail-closed; unresolved takes the canned-fallback branch below.
    const _vOut = {};
    raw = await relay.askWithTimeout(prompt, { source: 'slack_dm_legacy', timeoutMs: 90000, timeoutMessage: 'AI timeout after 90s', ...verifyOptsFor(relay, 'slack-draft', _vOut, { failClosed: true }) });
    if (_vOut.verify && _vOut.verify.hold === true) throw new Error('AI unverified (verify-hold)');
  } catch (e) {
    logger.warn('[SlackDM] AI call threw:', e.message);
    raw = null;
  }

  const fallback = {
    inScope: false,
    reply: "hey, let me look into that and get back to you shortly",
    category: 'workflow',
    title: (messageText || '').slice(0, 60),
    // _fallback marks that the AI did NOT actually answer (timeout / empty /
    // unparseable). The poll loop uses this to NOT advance the watermark past
    // the message, so it gets RETRIED on the next cycle instead of being
    // permanently marked handled with a canned holding reply.
    _fallback: true,
  };

  if (!raw) {
    logger.warn('[SlackDM] AI call failed or empty, using safe fallback');
    return fallback;
  }

  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    // FEATURE (2026-08-14): AI sometimes returns plain "Holding, unchanged." or
    // similar meta-phrases instead of JSON — it is correctly identifying a repeat
    // message and choosing not to engage. Respect that decision: skip the send
    // entirely rather than spamming the canned fallback reply every 30s.
    if (/^\s*(holding|no\s*change|same\s*(as\s*before)?|unchanged|nothing\s*new|no\s*update)/i.test(raw)) {
      logger.info('[SlackDM] AI held/unchanged response — skipping reply for this message');
      return { ...fallback, _skip: true };
    }
    // FIX (2026-07-30): When the AI returns REPAIR_STATUS: plain-text (fleet status
    // format contamination from prior calls), don't silently fall back to the canned
    // holding reply — extract the actual content and compose a real DM reply from it.
    const statusLine = raw.match(/REPAIR_STATUS:\s*([^\n]+)/);
    const issueLine  = raw.match(/ISSUE:\s*([^\n]+)/);
    if (issueLine || statusLine) {
      const parts = [];
      if (issueLine)  parts.push(issueLine[1].trim());
      if (statusLine) parts.push('currently ' + statusLine[1].trim().toLowerCase());
      const rescuedReply = parts.join(' — ');
      logger.warn('[SlackDM] AI response in fleet-status format (context contamination) -- rescued into DM reply. Raw:', raw.slice(0, 200));
      return { inScope: true, reply: rescuedReply, category: null, title: null };
    }
    logger.warn('[SlackDM] AI response had no JSON object, using safe fallback. Raw:', raw.slice(0, 200));
    return fallback;
  }
  try {
    const parsed = JSON.parse(match[0]);
    if (typeof parsed.reply !== 'string' || !parsed.reply.trim()) throw new Error('missing reply field');
    // GUARD: model sometimes embeds the full JSON in the reply field. Unwrap.
    let replyText = parsed.reply;
    const innerJson = replyText.trim().match(/^\{[\s\S]*\}$/);
    if (innerJson) {
      try {
        const inner = JSON.parse(innerJson[0]);
        if (typeof inner.reply === 'string' && inner.reply.trim()) {
          logger.warn('[SlackDM] Model embedded JSON in reply field -- unwrapping');
          replyText = inner.reply;
        }
      } catch (_) {}
    }
    return {
      inScope: parsed.inScope === true,
      reply: replyText,
      category: ['alert', 'action', 'workflow'].includes(parsed.category) ? parsed.category : 'workflow',
      title: (typeof parsed.title === 'string' && parsed.title.trim()) ? parsed.title.slice(0, 60) : (messageText || '').slice(0, 60),
      _raw: raw,
      _inheritedUnit: _inheritedUnitUsed,
    };
  } catch (e) {
    logger.warn('[SlackDM] AI JSON parse failed, using safe fallback:', e.message);
    return fallback;
  }
}


// ── Auto-save DM senders to the contact book ─────────────────────────────────
// Called once per new sender — deduplicates by slackId (userId).
// FIX (2026-07-25): now resolves the INDIVIDUAL person's real name via
// resolveUserName() instead of using dm.name. For a 1:1 DM those were the
// same thing anyway, but for a GROUP DM dm.name is the joined
// "Alice, Bob, Carol" string for the whole thread -- using that as one
// person's contact name was wrong (every group member would have been
// saved under the same multi-name string). Also dropped the old
// channelId-based dedup: multiple distinct people legitimately share one
// channelId in a group DM, so that check would have silently blocked
// saving the 2nd+ member of the same group thread.
async function _autoSaveContact(dm, userId) {
  if (!userId) return;
  try {
    const { resolveUserName } = require('./slack_send');
    const name = (await resolveUserName(userId)) || dm.name || userId;
    // Route through the ONE hardened Contact Book service: case-insensitive
    // dedupe, safe UNKNOWN defaults (identity=unknown, no scope, no lifecycle
    // permission, conservative data/request perms), and a contacts:updated
    // event so the Contact Book refreshes live.
    const contactBook = require('../services/contact-book');
    const res = contactBook.discoverFromDM({ slackId: userId, name, channelId: dm.channelId });
    if (res && res.ok && !res.existed) logger.info('[SlackDM] Auto-discovered contact (unknown, no scope): ' + name + ' (' + userId + ')');
  } catch (e) {
    logger.warn('[SlackDM] Failed to auto-save contact:', e.message);
  }
}

// ── Main poll cycle ──────────────────────────────────────────────────────
async function pollDMAutoReplyOnce(log) {
  const doLog = log || ((msg) => logger.info(msg));

  if (_pollLock) {
    doLog('[SlackDM] Poll already in progress — skipping overlapping call');
    return { repliedCount: 0, escalatedCount: 0, items: [], _skipped: true };
  }
  _pollLock = true;
  try {

  const config = getDMAutoReplyConfig();
  if (!config.enabled) { doLog('[SlackDM] Disabled — skipping poll'); return { repliedCount: 0, escalatedCount: 0, items: [] }; }

  const { listOpenDMs, readMessages, readThreadReplies, sendToChannel: _rawSendToChannel, checkLiveAuth, resolveUserName, downloadFileContent, SELF_REPLY_MARKER } = require('./slack_send');
  const _SELF_REPLY_MARKER = SELF_REPLY_MARKER || '\u200B\u2060';
  // Set of channel ids that are the SELF-DM (your own "just me" DM). Any reply
  // posted into one gets the invisible marker prefixed so the next poll skips
  // it (otherwise the reply, authored by your own user id, would be reprocessed
  // forever). We wrap sendToChannel ONCE here so every call site is covered
  // without threading the marker through each one.
  const _selfDmIds = new Set();
  const sendToChannel = (channelId, text, threadTs) => {
    const t = (channelId && _selfDmIds.has(channelId) && typeof text === 'string' && text.indexOf(_SELF_REPLY_MARKER) === -1)
      ? _SELF_REPLY_MARKER + text : text;
    return _rawSendToChannel(channelId, t, threadTs);
  };

  const auth = await checkLiveAuth();
  if (!auth || !auth.authenticated) { doLog('[SlackDM] Slack not authenticated — skipping poll'); return { repliedCount: 0, escalatedCount: 0, items: [] }; }
  const myUserId = auth.userId || '';

  // Recover any stale in-flight durable claims (e.g. a crash mid-processing on a
  // prior run) so their messages become re-processable this poll. Delivered/
  // owned/legacy claims are untouched (never re-sent).
  if (_inboundClaim) { try { _inboundClaim.reconcile(); } catch (_) {} }

  let repliedCount = 0, escalatedCount = 0;
  const newEscalations = [];
  // Hard cap: if this poll runs over 25s (e.g. many thread-reply fetches hanging
  // at 8s each), bail out of the thread section and return — the next poll cycle
  // will pick up any missed threads. Keeps the poll lock from being held for minutes.
  const _pollDeadline = Date.now() + 10000; // 10s total — prevents thread fetches from stalling a poll past the 30s interval

  // Scan EVERY open DM (not just the ~40 most active). client.counts returns
  // the full DM/mpim list in one shot (no cursor), so we just raise the cap.
  // MAX_DMS_PER_POLL bounds work per cycle to keep Slack calls + the Electron
  // main process from freezing; the parallel fetch below pays latency once.
  // Phase 4b: speed-up flags, read once per run (any error → all off).
  let _spFlags = null;
  try { _spFlags = require('../config/perf-flags').loadSlackSpeedup(); } catch (_) { _spFlags = null; }
  const _spPeer = !!(_spFlags && _spFlags.dmPeerCache === true);
  const _spMode = (_spFlags && (_spFlags.dmSkipUnchanged === 'shadow' || _spFlags.dmSkipUnchanged === 'on')) ? _spFlags.dmSkipUnchanged : 'off';
  const _spActive = _spPeer || _spMode !== 'off';
  const _spRun = { dms: 0 };
  if (_spActive) Object.assign(_spRun, { historyFetched: 0, historySkipped: 0, peerHits: 0, peerMisses: 0, reasons: {}, threadBacklog: null });
  const _spBacklog = { count: 0, items: [], _seen: new Set() };

  const dms = _spActive
    ? await listOpenDMs(MAX_DMS_PER_POLL, myUserId, { peerCache: _spPeer, withLatest: _spMode !== 'off', stats: _spRun })
    : await listOpenDMs(MAX_DMS_PER_POLL, myUserId); // myUserId excludes Z from group-DM display names
  _spRun.dms = dms.length; // always (lets Stage 0 read N with every flag off)
  try { _spStats.flags = _spFlags; _spStats.lastRun = _spRun; } catch (_) {}
  if (!dms.length) return { repliedCount: 0, escalatedCount: 0, items: [] };

  // ── PHASE 1: parallel fetch ──────────────────────────────────────────────
  // Fetch all DM message histories in parallel so hanging Slack API calls
  // (which timeout at 8s each) are paid once in total, not once per DM.
  // NOTE: we intentionally FETCH send-blocked channels too — a channel we
  // cannot SEND to can still receive incoming messages we must discover senders
  // from and track. Only the SEND is skipped later, not discovery/tracking.
  const _threads = config.threads || {};
  const dmFetchResults = await Promise.all(
    dms.map(dm => {
      if (dm.name === 'Slackbot' || dm.name === 'ATS AI Training SlackBot') return Promise.resolve(null);
      if (dm.channelId === _AITEAMMATE_CHANNEL) return Promise.resolve(null); // never auto-reply to AITeammate
      // If we have a prior watermark for this DM, paginate from it so a burst of
      // >20 messages since the last poll can't silently drop the oldest new ones.
      // First-ever poll (no watermark) uses the plain newest-20 fetch (baseline).
      const seenTs = _threads[dm.channelId] && _threads[dm.channelId].lastSeenTs;
      if (_spMode === 'off') {
        return readMessages(dm.channelId, 20, seenTs || undefined).catch(e => {
          doLog(`[SlackDM] ${dm.name}: readMessages error — ${e.message}`);
          return [];
        });
      }
      // Phase 4b S2: skip ONLY a provably unchanged DM (design §3 S2 / §4.1).
      let _dec;
      try { _dec = cd.dmSkipDecision({ dm, lastSeenTs: seenTs, lastFetchedAt: _dmLastFetchedAt.get(dm.channelId), now: Date.now() }); }
      catch (_) { _dec = { skip: false, reason: 'error' }; }
      try { _spRun.reasons[_dec.reason] = (_spRun.reasons[_dec.reason] || 0) + 1; } catch (_) {}
      if (_spMode === 'on' && _dec.skip) {
        _spRun.historySkipped++;
        return Promise.resolve([]); // Phase 2 takes the existing empty-messages `continue`
      }
      _spRun.historyFetched++;
      return readMessages(dm.channelId, 20, seenTs || undefined).then(r => {
        // Bookkeeping only; attached BEFORE the existing catch so it can never replace the result.
        try {
          _dmFetchedSet(dm.channelId, Date.now());
          if (_spMode === 'shadow') {
            if (_dec.skip && Array.isArray(r) && r.length) {
              _spStats.shadow.mismatch++;
              _spStats.shadow.lastMismatch = { channelId: dm.channelId, name: dm.name, latest: dm.latestTs, lastSeen: seenTs, fetched: r.length, newest: r[0] && r[0].ts, at: Date.now() };
              logger.warn(`[SlackDM] speedup shadow MISMATCH ${dm.name}: latest=${dm.latestTs} lastSeen=${seenTs} fetched=${r.length} newest=${r[0] && r[0].ts}`);
            } else if (_dec.skip) _spStats.shadow.agreeSkip++;
            else _spStats.shadow.agreeFetch++;
          }
        } catch (_) {}
        return r;
      }).catch(e => {
        doLog(`[SlackDM] ${dm.name}: readMessages error — ${e.message}`);
        return [];
      });
    })
  );

  // Register self-DM channel ids so the wrapped sendToChannel marks replies
  // posted there (loop prevention for the self-DM link/attachment feature).
  dms.forEach(d => { if (d && d.isSelf && d.channelId) _selfDmIds.add(d.channelId); });

  // Just Me context reader (justMeReadContext, default OFF; design §12.4): when Z's
  // self-DM IS the Just Me channel, Just Me owns its files/links, so DM auto-reply
  // yields instead of answering the same message twice. Flag off → empty set.
  let _jmOwnedSelf = new Set();
  try {
    if (require('../config/perf-flags').loadJustMeContext().readContext === true) {
      const wcfg = store.load('slackChannelWatchConfig', {}) || {};
      const { isJustMeChannel } = require('./slack_justme_channel');
      dms.forEach(d => {
        if (d && d.isSelf && wcfg.enabled && Array.isArray(wcfg.channels)) {
          const ch = wcfg.channels.find(c => c && c.id === d.channelId);
          if (ch && isJustMeChannel(ch, wcfg)) _jmOwnedSelf.add(d.channelId);
        }
      });
    }
  } catch (_) { _jmOwnedSelf = new Set(); }

  // ── PHASE 2: sequential process ──────────────────────────────────────────
  for (let _di = 0; _di < dms.length; _di++) {
    const dm = dms[_di];
    const messages = dmFetchResults[_di];
    // Skip checks (same conditions as the fetch phase above).
    if (dm.name === 'Slackbot' || dm.name === 'ATS AI Training SlackBot') {
      doLog(`[SlackDM] ${dm.name}: skipping (system bot)`);
      continue;
    }
    if (dm.channelId === _AITEAMMATE_CHANNEL) {
      doLog(`[SlackDM] ${dm.name}: skipping (AITeammate internal agent — never auto-reply, prevents loop)`);
      continue;
    }
    if (_jmOwnedSelf.has(dm.channelId)) {
      // Watermark advanced, so turning the flag off later never answers a backlog Just Me handled.
      if (messages && messages.length) _saveThreadLastSeen(dm.channelId, dm.name, messages[0].ts, dm.isGroup);
      doLog(`[SlackDM] ${dm.name}: self-DM owned by Just Me (context reader on) — skipped`);
      continue;
    }
    // NOTE: a send-blocked channel is NO LONGER skipped here. We still discover
    // senders + track incoming messages; only the SEND is skipped later (via the
    // temporary, self-rechecking send-block registry in slack_inbound_support).
    try {
      if (!messages || !messages.length) continue;

      // The operator's own later message in this DM clears "Needs reply" for contacts whose auto-reply is off (DESIGN 10.6).
      if (_autoReplyOff) _autoReplyOff.noteOwnReplies(messages, { channelId: dm.channelId, myUserId, mode: 'dm' });

      // ── CONTACT DISCOVERY (decoupled from every reply decision) ──────────
      // Save EVERY external top-level sender BEFORE first-seen baseline, age
      // checks, manual-reply detection, AI, permission resolution, or any
      // early return/continue below. A decision NOT to reply must never
      // prevent contact discovery. Thread-reply senders are discovered inside
      // the thread loop (also before their reply decision). Never throws.
      try {
        const _disc = await inbound.discoverSenders(messages, { myUserId, channelId: dm.channelId, isGroup: dm.isGroup }, { resolveUserName });
        if (_disc.created) doLog(`[SlackDM] ${dm.name}: discovered ${_disc.created} new contact(s) from ${_disc.discovered} sender(s)`);
        if (_disc.failed) doLog(`[SlackDM] ${dm.name}: ${_disc.failed} contact save(s) FAILED (see system health)`);
        _disc.ids.forEach(id => inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, senderId: id, stage: 'discovered', contact: 'processed' }));
      } catch (_e) { doLog(`[SlackDM] ${dm.name}: discovery pass error (non-fatal): ${_e.message}`); }

      const threads = config.threads || {};
      let seen = threads[dm.channelId];

      // FIRST-EVER poll of this DM thread: baseline only, do not reply to
      // pre-existing history (same safety rule as channel watch). Contact
      // discovery already ran above, so a baselined group DM / old 1:1 still
      // saves its senders — we only avoid REPLYING to old history here.
      if (!seen || !seen.lastSeenTs) {
        // For a 1:1 DM (not a group), a first-ever poll usually means a NEW
        // person just messaged us — they should get a reply, not be silently
        // baselined until their SECOND message. So if the newest message is
        // from the other person and recent (< 10 min old), baseline to the
        // message BEFORE it so the newest one flows into newMsgs and gets a
        // reply. Group DMs keep the safe backlog-baseline behavior.
        const _newest = messages[0];
        // self-DM: "from other" doesn't apply (it's you), so qualify on the
        // newest being YOUR link/attachment message instead.
        const _newestFromOther = _newest && _newest.userId && (dm.isSelf
          ? (_newest.userId === myUserId &&
             ((Array.isArray(_newest.files) && _newest.files.length) || /https?:\/\//i.test(_newest.text || '')) &&
             (typeof _newest.text !== 'string' || _newest.text.indexOf(_SELF_REPLY_MARKER) === -1))
          : _newest.userId !== myUserId);
        const _newestAgeMs = _newest ? (Date.now() - parseFloat(_newest.ts) * 1000) : Infinity;
        const _replyToFirst = !dm.isGroup && _newestFromOther && _newestAgeMs < 10 * 60 * 1000;
        if (_replyToFirst) {
          // Baseline to the previous message (or 0 if none) so _newest is "new".
          const _baseTs = messages[1] ? messages[1].ts : '0';
          _saveThreadLastSeen(dm.channelId, dm.name, _baseTs, dm.isGroup);
          seen = { lastSeenTs: _baseTs, name: dm.name, isGroup: dm.isGroup };
          doLog(`[SlackDM] ${dm.name}: first poll (1:1, recent) — replying to new sender's first message ${_newest.ts}`);
          // fall through — do NOT continue — so newMsgs picks up _newest below
        } else {
          _saveThreadLastSeen(dm.channelId, dm.name, messages[0].ts, dm.isGroup);
          doLog(`[SlackDM] ${dm.name}: first poll — baselined at ts ${messages[0].ts}, no replies sent for existing history`);
          continue;
        }
      }
      const _seenNow = seen;

      // SELF-DM EXCEPTION: in your own "just me" DM, every message is authored
      // by your user id, so the normal `userId !== myUserId` skip would drop
      // everything. Instead, in the self-DM we PROCESS your messages — but only
      // when they carry a link or a file attachment (so casual notes-to-self
      // don't trigger the agent), and NEVER the app's own replies (which we tag
      // with an invisible marker so we can recognize + skip them, preventing an
      // infinite reply-to-self loop). Any other DM keeps the strict skip.
      const _hasLinkOrFile = (m) =>
        (m && Array.isArray(m.files) && m.files.length > 0) ||
        /(<https?:\/\/|\bhttps?:\/\/)/i.test((m && m.text) || '');
      const _isOwnMarkedReply = (m) =>
        typeof (m && m.text) === 'string' && m.text.indexOf(_SELF_REPLY_MARKER) !== -1;

      const newMsgs = messages
        .filter(m => parseFloat(m.ts) > parseFloat(_seenNow.lastSeenTs))
        .filter(m => {
          if (!m || !m.userId) return false;              // system/empty-author
          if (dm.isSelf) {
            // self-DM: keep your link/attachment messages, drop our own replies.
            return !_isOwnMarkedReply(m) && _hasLinkOrFile(m);
          }
          return m.userId !== myUserId;                   // all other DMs: skip our own
        })
        .reverse()
        .slice(0, MAX_MESSAGES_PER_POLL);

      // Even when no new top-level messages exist, active threads may have
      // received new replies -- don't skip the thread-reply poll below.
      const hasNewTopLevel = newMsgs.length > 0;

      const existingLog = store.load('slackDMReplies', []); // hoisted — one disk read for all messages
      // BATCH rapid-fire messages from the same sender so we reply ONCE to the
      // consolidated thought instead of spamming multiple separate replies.
      const batchedMsgs = hasNewTopLevel ? _batchRapidMessages(newMsgs) : [];
      if (hasNewTopLevel && batchedMsgs.length < newMsgs.length) {
        doLog(`[SlackDM] ${dm.name}: batched ${newMsgs.length} messages into ${batchedMsgs.length}`);
      }
      // Track the earliest message ts we could NOT genuinely answer this cycle
      // (AI timeout/empty fallback, or a send failure). We cap the watermark
      // just below it so those messages are RETRIED next poll instead of being
      // permanently marked handled. null = everything answered.
      let _retryFromTs = null;
      const _markRetry = (ts) => { if (_retryFromTs == null || parseFloat(ts) < parseFloat(_retryFromTs)) _retryFromTs = ts; };

      if (hasNewTopLevel) { for (const msg of batchedMsgs) {
        // Defense-in-depth dedup, on top of _pollLock (same rationale as
        // channel watch's identical check — see that file for the real
        // incident it prevents).
        if (existingLog.some(e => e.id === dm.channelId + ':' + msg.ts)) {
          doLog(`[SlackDM] ${dm.name}: message ${msg.ts} already replied to (found in log) — skipping duplicate`);
          continue;
        }

        // If Z already replied manually in the Slack app after THIS message,
        // don't auto-reply. Precise: only a top-level message from me AFTER
        // this msg counts (a reply I made in some other thread must NOT
        // suppress a brand-new top-level question — the old whole-DM check
        // false-positived in group DMs / fast conversations).
        const zAlreadyRepliedManually = inbound.manualReplyByOperator(messages, {
          myUserId, incomingTs: msg.ts, threadTs: (msg.threadTs && msg.threadTs !== msg.ts) ? msg.threadTs : null,
        });
        if (zAlreadyRepliedManually) {
          doLog(`[SlackDM] ${dm.name}: operator already replied after ${msg.ts} — skipping auto-reply`);
          inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'skipped', reason: inbound.REASON.MANUAL_REPLY });
          continue;
        }

        // ── DURABLE EXACTLY-ONCE CLAIM (spec v2) ──────────────────────────
        // Acquire a persistent, atomic claim keyed by channel|ts|threadTs BEFORE
        // any engine processes this message. If it's already delivered (retry/
        // restart), already owned/queued by FAS, or in-flight, skip. This is the
        // authoritative single-owner guarantee (not just the in-memory watermark
        // or reply-log). Optional-safe if the module is unavailable.
        const _claimTs = msg.ts;
        const _claimThread = (msg.threadTs && msg.threadTs !== msg.ts) ? msg.threadTs : null;
        let _claimKey = null;
        if (_inboundClaim) {
          const acq = _inboundClaim.acquire({ channelId: dm.channelId, ts: _claimTs, threadTs: _claimThread, owner: 'digital-fas' });
          if (!acq.ok) {
            doLog(`[SlackDM] ${dm.name}: message ${msg.ts} already ${acq.already} (durable claim) — skipping`);
            // Advance the watermark past a delivered/owned message so we don't
            // re-scan it; a 'processing'/'legacy' in-flight is left for its owner.
            if (acq.already === 'delivered' || acq.already === 'owned') _saveThreadSeen(dm.channelId, dm.name, msg.ts, !!dm.isGroup);
            continue;
          }
          _claimKey = acq.key;
        }

        // ── PER-CONTACT AUTO-REPLY OFF (DESIGN 10.6) ──────────────────────
        // After the global switch and the durable claim, before the FAS gate and every legacy
        // classify/reply: log "needs a manual reply", end the claim as terminal silence so no retry or
        // legacy path can take it, advance the watermark and move on.
        if (_autoReplyOff && _autoReplyOff.blocked(msg.userId)) {
          doLog(`[SlackDM] ${dm.name}: auto-reply is off for this contact — ${msg.ts} left for a manual reply`);
          _appendReplyLog(_autoReplyOff.logEntry({ channelId: dm.channelId, ts: msg.ts, text: msg.text, senderId: msg.userId }, { channelName: dm.name }));
          if (_inboundClaim && _claimKey) { try { _inboundClaim.markDelivered(_claimKey, _autoReplyOff.NO_REPLY_MARK); } catch (_) {} }
          inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'skipped', reason: inbound.REASON.AUTO_REPLY_OFF });
          _saveThreadSeen(dm.channelId, dm.name, msg.ts, !!dm.isGroup);
          continue;
        }

        // Build conversation context: at least the 10 most recent prior messages
        // (spec v2 raised this from 2), relevance-ordered so "any update?"-style
        // references resolve. messages[] is newest-first; we take the prior
        // messages, order them: (1) same active thread, (2) same unit as the
        // current message, then (3) plain recency — then cap and present
        // chronologically. Older history beyond this window is summarized via
        // case memory in the FAS agent, not dumped here.
        //
        // FEATURE (2026-07-25): resolve each message's ACTUAL sender name
        // instead of blanket-labelling every non-Z message with dm.name.
        const HISTORY_LIMIT = 10;
        const _curUnit = _unitTokenIn(msg.text || '');
        const _priorMsgs = messages.filter(m => parseFloat(m.ts) < parseFloat(msg.ts));
        const _relevanceRank = (m) => {
          // Lower rank = higher priority (kept first when we cap).
          const inThread = _claimThread && (m.threadTs === _claimThread || m.ts === _claimThread);
          if (inThread) return 0;
          if (_curUnit && _unitTokenIn(m.text || '') === _curUnit) return 1;
          return 2;
        };
        const _selected = _priorMsgs
          .slice() // newest-first
          .sort((a, b) => {
            const r = _relevanceRank(a) - _relevanceRank(b);
            if (r !== 0) return r;
            return parseFloat(b.ts) - parseFloat(a.ts); // within a tier, newest first
          })
          .slice(0, HISTORY_LIMIT)
          // Present chronologically (oldest-first) so the AI reads the flow.
          .sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts));
        const historyMsgs = await Promise.all(
          _selected.map(async m => {
            const who = m.userId === myUserId ? 'You' : ((await resolveUserName(m.userId)) || dm.name || 'Them');
            return who + ': ' + (m.text || '');
          })
        );

        // ── DIGITAL FAS EXECUTION-ORDER GATE (Part 2) ─────────────────────
        // Resolve the FAS mode BEFORE any legacy classification or legacy
        // mutation. In Approval/Autonomous mode, FAS is primary and owns the
        // message end-to-end: the legacy auto-flip (lifecycle mutation) and the
        // legacy Create-WR shortcut MUST NOT run first and bypass FAS policy.
        // Only Disabled/Shadow fall through to the legacy path below (Shadow
        // still lets legacy reply and records a comparison afterward).
        let _fasMode = 'disabled';
        try { const _cfg = require('../orcha/fas/config').get(); _fasMode = (_cfg && _cfg.enabled) ? (_cfg.mode || 'shadow') : 'disabled'; } catch (_) {}
        if (_fasRunner && (_fasMode === 'approval' || _fasMode === 'autonomous')) {
          // Whether FAS took ownership of this message. If FAS FAILS in a way
          // that sets letLegacyReply (a thrown error -> error-failsafe), we do
          // NOT mark it handled — we fall through to the legacy reply path
          // below (honoring letLegacyReply) instead of silently dropping it.
          let _fasOwned = true;
          inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'ai-requested', detail: 'fas:' + _fasMode });
          try {
            // Part 8: inject the send path so the runner sends the autonomous
            // reply AND commits case memory atomically ONLY after Slack confirms
            // a ts. On delivery failure the runner queues a recoverable review
            // item and commits nothing — we retry the message next poll.
            // Shared file/link/attachment context (same builder the legacy
            // path uses) so the FAS agent can SEE shared docs, links, and file
            // contents — previously the FAS path was blind to these, which
            // thinned its answers and lowered its confidence.
            const _fasAttach = await _buildAttachmentContext(msg, downloadFileContent);
            const _fr = await _aiInbound(_gateway
              ? _gateway.buildRunnerInput({ engine: 'dm', conv: dm, message: msg }, { conversation: historyMsgs, attachments: _fasAttach })
              : {
                engine: 'dm', slackId: msg.userId, senderName: dm.name, channelName: dm.name,
                channelId: dm.channelId, threadTs: msg.threadTs || null, ts: msg.ts, text: msg.text,
                isGroup: !!dm.isGroup, conversation: historyMsgs, attachments: _fasAttach,
                files: msg.files || [], isSelf: !!dm.isSelf,
              }, { sendToChannel });
            if (_fr && _fr.letLegacyReply) {
              // Runner asked us to let the legacy engine reply (error-failsafe /
              // ai-failed-shadow). Fall through — do NOT mark FAS-handled and do
              // NOT advance the watermark here. Transfer the durable claim to
              // legacy so it (and only it) may reply this cycle.
              _fasOwned = false;
              if (_inboundClaim && _claimKey) _inboundClaim.transferToLegacy(_claimKey, 'fas:' + ((_fr && _fr.outcome) || 'letLegacyReply'));
              doLog(`[SlackDM] ${dm.name}: FAS(${_fasMode}) deferred to legacy (${(_fr && _fr.outcome) || 'letLegacyReply'}) for ${msg.ts}`);
              inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'ai-failed', reason: inbound.REASON.LEGACY_FALLBACK });
            } else if (_fr && _fr.outcome === 'auto-sent' && _fr.sent && _fr.sent.ts) {
              repliedCount++;
              // Delivery verified (Slack ts) -> mark the durable claim delivered
              // (terminal; a retry/restart can never resend it).
              if (_inboundClaim && _claimKey) _inboundClaim.markDelivered(_claimKey, _fr.sent.ts);
              _appendReplyLog({ id: dm.channelId + ':' + msg.ts, channelId: dm.channelId, channelName: dm.name,
                ts: msg.ts, replyTs: _fr.sent.ts, question: msg.text, reply: (msg.userId ? `<@${msg.userId}> ` : '') + (_fr.decision && _fr.decision.reply || ''),
                inScope: true, category: null, title: 'FAS autonomous reply', createdAt: new Date().toISOString(), status: 'fas-autonomous-sent' });
              inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'sent', reason: inbound.REASON.SENT });
            } else if (_fr && _fr.outcome === 'auto-send-failed') {
              // Delivery failed — nothing committed; mark the claim failed
              // (recoverable) and retry this message later.
              if (_inboundClaim && _claimKey) _inboundClaim.markFailed(_claimKey, 'autonomous delivery failed');
              doLog(`[SlackDM] ${dm.name}: FAS autonomous delivery failed for ${msg.ts} — deferring for retry`);
              _markRetry(msg.ts);
              inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'retry', reason: inbound.REASON.SEND_FAILED_RETRY });
              continue;
            } else if (_fr && _fr.outcome === 'no-reply') {
              // FAS decided a human in its role would NOT reply here (spec
              // #4/#5). This is a TERMINAL, deliberate silence — nothing queued,
              // nothing sent, and legacy must stay silent too. Mark the claim
              // delivered-as-silence so no retry/legacy path resurrects it.
              if (_inboundClaim && _claimKey) _inboundClaim.markDelivered(_claimKey, 'no-reply:' + ((_fr.decision && _fr.decision.reasonCode) || 'NO_RESPONSE_NEEDED'));
              _appendReplyLog({ id: dm.channelId + ':' + msg.ts, channelId: dm.channelId, channelName: dm.name,
                ts: msg.ts, replyTs: null, question: msg.text, reply: '(FAS chose silence: ' + ((_fr.decision && _fr.decision.reasonCode) || 'NO_RESPONSE_NEEDED') + ')',
                inScope: true, category: null, title: 'FAS no-reply', createdAt: new Date().toISOString(), status: 'fas-no-reply' });
              doLog(`[SlackDM] ${dm.name}: FAS(${_fasMode}) chose silence for ${msg.ts} (${(_fr.decision && _fr.decision.reasonCode) || 'NO_RESPONSE_NEEDED'}) — legacy suppressed`);
              inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'sent', reason: inbound.REASON.SENT, detail: 'no-reply' });
            } else {
              // Queued for approval, manual-review (AI failure), or clarify. FAS
              // RETAINS ownership of the durable claim (legacy must never take a
              // queued message) until it's approved+delivered or rejected.
              if (_inboundClaim && _claimKey) _inboundClaim.markOwnedQueued(_claimKey);
              _appendReplyLog({ id: dm.channelId + ':' + msg.ts, channelId: dm.channelId, channelName: dm.name,
                ts: msg.ts, replyTs: null, question: msg.text, reply: '(FAS ' + _fasMode + ': ' + ((_fr && _fr.outcome) || 'handled') + ')',
                inScope: true, category: null, title: 'FAS ' + _fasMode, createdAt: new Date().toISOString(), status: 'fas-' + ((_fr && _fr.outcome) || 'handled') });
              doLog(`[SlackDM] ${dm.name}: FAS(${_fasMode}) owned ${msg.ts} (${(_fr && _fr.outcome) || 'handled'}) — legacy path skipped`);
              inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'queued', reason: inbound.REASON.QUEUED_REVIEW, detail: (_fr && _fr.outcome) || 'handled' });
            }
          } catch (e) {
            // FAS threw -> genuine technical failure.
            // PHASE 8: when legacy reasoning is RETIRED (default), the legacy
            // persona brain must NOT answer even on a FAS failure — a broken AI
            // goes to MANUAL REVIEW (visible, recoverable), not a second
            // competing brain. FAS retains the claim. Only when the retirement
            // switch is OFF (temporary rollback) do we fall back to legacy.
            let _retire = true;
            try { _retire = require('../orcha/fas/config').get().retireLegacyReasoning !== false; } catch (_) {}
            if (_retire) {
              if (_inboundClaim && _claimKey) _inboundClaim.markOwnedQueued(_claimKey);
              try { require('../orcha/fas/runner')._queueManualReview
                ? require('../orcha/fas/runner')._queueManualReview({ engine: 'dm', slackId: msg.userId, senderName: dm.name, channelId: dm.channelId, ts: msg.ts, text: msg.text }, { decision: 'clarify' }, 'FAS runtime error: ' + e.message)
                : null; } catch (_) {}
              _appendReplyLog({ id: dm.channelId + ':' + msg.ts, channelId: dm.channelId, channelName: dm.name,
                ts: msg.ts, replyTs: null, question: msg.text, reply: '(FAS error — manual review; legacy retired)',
                inScope: true, category: 'fas-error', title: 'FAS error — manual review', createdAt: new Date().toISOString(), status: 'fas-error-manual-review' });
              doLog(`[SlackDM] ${dm.name}: FAS(${_fasMode}) threw on ${msg.ts}: ${e.message} — legacy RETIRED, queued manual review`);
              inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'queued', reason: inbound.REASON.QUEUED_REVIEW, detail: 'fas-error (legacy retired)' });
              // _fasOwned stays true -> watermark advances, legacy never runs.
            } else {
              // ROLLBACK PATH (retireLegacyReasoning:false): transfer the claim
              // to legacy and fall through to the legacy reply below.
              _fasOwned = false;
              if (_inboundClaim && _claimKey) _inboundClaim.transferToLegacy(_claimKey, 'fas-exception: ' + e.message);
              doLog(`[SlackDM] ${dm.name}: FAS(${_fasMode}) threw on ${msg.ts}: ${e.message} — falling back to legacy reply`);
              inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'ai-failed', reason: inbound.REASON.LEGACY_FALLBACK, detail: e.message });
            }
          }
          if (_fasOwned) {
            _saveThreadSeen(dm.channelId, dm.name, msg.ts, !!dm.isGroup);
            continue; // FAS owns this message; do NOT run legacy classify/flip/WR
          }
          // else: fall through to the legacy reply path (letLegacyReply honored)
        }

        // CREATE-WR (Bucket 3, Option A): if this is a grounding / predictive-
        // maintenance alert (or explicit "create the WR" ask), draft a WR for
        // Z's approval — DO NOT reply to the partner/alert channel. This is a
        // private draft-and-approve: we log a Z-only review item (with the
        // pre-built payload for the one-click "Create WR" button) and advance
        // the watermark, sending nothing outbound.
        const _wrUnit = _detectWRRequest(msg.text || '', historyMsgs);
        if (_wrUnit) {
          const wrDecision = _maybeDraftWR(_wrUnit);
          if (wrDecision) {
            if (wrDecision.kind === 'draft') {
              const alert = _parseAlert(msg.text || '');
              const { payload, unit } = _buildWRDraft(wrDecision.row, alert);
              _appendReplyLog({
                id: dm.channelId + ':' + msg.ts,
                channelId: dm.channelId,
                channelName: dm.name,
                ts: msg.ts,
                replyTs: null,          // nothing sent to the partner
                question: msg.text,
                reply: '',              // Z-only — no outbound reply
                inScope: false,
                category: 'action',
                title: `Create WR — ${wrDecision.unitId}`,
                pendingWR: { payload, unit },
                createdAt: new Date().toISOString(),
                status: 'wr-pending',
              });
              doLog(`[SlackDM] ${dm.name}: WR drafted for ${wrDecision.unitId} (Z approval, no partner reply)`);
            } else {
              // Guardrail tripped (no URL / already-open WR). Log a Z-only note.
              _appendReplyLog({
                id: dm.channelId + ':' + msg.ts,
                channelId: dm.channelId,
                channelName: dm.name,
                ts: msg.ts,
                replyTs: null,
                question: msg.text,
                reply: '',
                inScope: false,
                category: 'action',
                title: wrDecision.title,
                createdAt: new Date().toISOString(),
                status: 'open',
              });
              doLog(`[SlackDM] ${dm.name}: WR not drafted for ${wrDecision.unitId} — ${wrDecision.note}`);
            }
            // Handled as a Z-only WR draft (no outbound reply) — release the
            // durable claim; the watermark advances past this message.
            if (_inboundClaim && _claimKey) _inboundClaim.release(_claimKey);
            _saveThreadSeen(dm.channelId, dm.name, msg.ts, !!dm.isGroup);
            continue; // handled — no AI draft, no partner reply
          }
        }

        const speakerName = dm.isGroup ? ((await resolveUserName(msg.userId)) || 'Someone in the group') : null;
        const groupContext = dm.isGroup
          ? { isGroup: true, memberNames: (dm.name || '').split(', ').filter(Boolean), speakerName }
          : null;
        // Enrich AI prompt with any links or files attached to this message
        const attachCtx = await _buildAttachmentContext(msg, downloadFileContent);
        const msgTextWithAttach = (msg.text || '') + attachCtx;
        const _covering = _senderIsCovering(msg.userId);
        const draft = await _classifyAndDraft(msgTextWithAttach, historyMsgs, groupContext, _covering);

        // AI explicitly held (identified a repeat, "Holding, unchanged." etc.) — skip
        // send and log entry; just let the watermark advance past this message.
        if (draft._skip) {
          doLog(`[SlackDM] ${dm.name}: AI held — skipping send for ${msg.ts}`);
          // Handled (nothing to send) — release the durable claim so it isn't
          // left dangling in 'processing'; the watermark advances past it.
          if (_inboundClaim && _claimKey) _inboundClaim.release(_claimKey);
          _saveThreadSeen(dm.channelId, dm.name, msg.ts, !!dm.isGroup);
          continue;
        }

        // AI did NOT actually answer (timeout / empty / unparseable). Do NOT
        // send the canned holding reply and do NOT mark this message handled —
        // leave it for the next poll to retry, so a transient backend hang no
        // longer permanently swallows a real question. Cap the watermark below
        // this ts. (We still trace it so it's visible in the debugger.)
        if (draft._fallback) {
          // AI didn't answer -> not delivered. Release the durable claim to
          // FAILED (recoverable) so a retry poll can re-acquire this message.
          if (_inboundClaim && _claimKey) _inboundClaim.markFailed(_claimKey, 'legacy AI unavailable — retry');
          // Bounded retry with backoff. Track attempts per message; after
          // MAX_AI_RETRIES, stop retrying and ESCALATE to the review queue so a
          // persistently-down AI doesn't silently loop forever or drop the ask.
          const _rid = dm.channelId + ':' + msg.ts;
          const st = _retryState(_rid);
          if (st.attempts >= MAX_AI_RETRIES) {
            const entry = {
              id: _rid, channelId: dm.channelId, channelName: dm.name, ts: msg.ts, replyTs: null,
              question: msg.text, reply: '', inScope: false, category: 'action',
              title: 'AI unavailable — needs manual reply: ' + (msg.text || '').slice(0, 48),
              createdAt: new Date().toISOString(), status: 'open',
            };
            _appendReplyLog(entry);
            escalatedCount++; newEscalations.push(entry);
            delete _aiRetry[_rid];
            trace({ engine: 'dm', channel: dm.name, sender: msg.userId, ts: msg.ts, text: msg.text,
              decision: 'escalated', reason: 'AI unavailable after ' + MAX_AI_RETRIES + ' retries — escalated for manual reply' });
            doLog(`[SlackDM] ${dm.name}: ${msg.ts} — AI unavailable after ${MAX_AI_RETRIES} retries, escalated to review`);
            // Advance past it — it's now tracked as an open review item, not lost.
            _saveThreadSeen(dm.channelId, dm.name, msg.ts, !!dm.isGroup);
            continue;
          }
          if (Date.now() < st.nextAttemptAt) {
            // Still in backoff window — leave for a later poll, don't burn an attempt.
            _markRetry(msg.ts);
            doLog(`[SlackDM] ${dm.name}: ${msg.ts} — AI unavailable, in backoff (attempt ${st.attempts}/${MAX_AI_RETRIES})`);
            continue;
          }
          st.attempts += 1;
          st.nextAttemptAt = Date.now() + _backoffMs(st.attempts);
          _aiRetry[_rid] = st;
          _markRetry(msg.ts);
          trace({ engine: 'dm', channel: dm.name, sender: msg.userId, ts: msg.ts, text: msg.text,
            decision: 'skipped', reason: 'AI unavailable — retry ' + st.attempts + '/' + MAX_AI_RETRIES + ', backoff ' + Math.round(_backoffMs(st.attempts) / 1000) + 's', aiRaw: draft._raw || '' });
          doLog(`[SlackDM] ${dm.name}: AI unavailable for ${msg.ts} — retry ${st.attempts}/${MAX_AI_RETRIES}, backing off`);
          continue;
        }
        // Successful (non-fallback) draft — clear any retry state for this msg.
        delete _aiRetry[dm.channelId + ':' + msg.ts];

        // AUTO-FLIP: if this DM is asking to flip a specific unit back into
        // service, act on it (flip to Active) unless the unit is in a blocked
        // state (PM Failed / Expired Inspection / accident-damage). The result
        // overrides the AI draft so the reply reflects what actually happened.
        const _flipUnit = _detectFlipRequest(msg.text || '', historyMsgs);
        if (_flipUnit) {
          const flipResult = await _maybeAutoFlip(_flipUnit, msg.userId ? `<@${msg.userId}> ` : '', msg.userId, dm.name);
          if (flipResult) {
            draft.reply    = flipResult.reply;
            draft.inScope  = flipResult.inScope;
            draft.category = flipResult.category;
            draft.title    = flipResult.title;
            const _fa = flipResult._flip ? flipResult._flip.action : 'unknown';
            doLog(`[SlackDM] ${dm.name}: auto-flip ${_flipUnit} -> ${_fa}`);
          }
        }

        // ── DIGITAL FAS SHADOW COMPARISON ─────────────────────────────────
        // We only reach here in Disabled/Shadow mode (Approval/Autonomous were
        // handled by the execution-order gate above and skipped the legacy
        // path). In Shadow mode, run the FAS agent purely to RECORD how its
        // draft compares to the legacy reply we are about to send — it must
        // never suppress or replace the legacy reply here.
        if (_fasRunner && _fasMode === 'shadow') {
          try {
            await _aiInbound(_gateway
              ? _gateway.buildRunnerInput({ engine: 'dm', conv: dm, message: msg }, { conversation: historyMsgs, attachments: attachCtx, actualReply: draft.reply })
              : {
                engine: 'dm', slackId: msg.userId, senderName: dm.name, channelName: dm.name,
                channelId: dm.channelId, threadTs: msg.threadTs || null, ts: msg.ts, text: msg.text,
                isGroup: !!dm.isGroup, conversation: historyMsgs, actualReply: draft.reply,
                attachments: attachCtx, files: msg.files || [], isSelf: !!dm.isSelf,
              });
          } catch (_e) { /* shadow comparison must never break the live path */ }
        }

        let replyTs = null;
        // Declared outside the try so it is in scope for the log entry below
        // regardless of whether the send succeeds or throws.
        const taggedReply = (msg.userId ? `<@${msg.userId}> ` : '') + draft.reply;
        // Temporary send-block: if this conversation is currently blocked (and
        // the recheck window hasn't elapsed), don't attempt a send — but DON'T
        // advance the watermark either, so the message is retried after the
        // block's recheck time. Discovery already ran.
        if (inbound.isSendBlocked(dm.channelId)) {
          doLog(`[SlackDM] ${dm.name}: send-blocked (temporary) — holding ${msg.ts} for recheck`);
          inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'blocked', reason: inbound.REASON.SEND_BLOCKED });
          _markRetry(msg.ts);
          continue;
        }
        try {
          // Reply in-thread if the incoming message was itself part of a
          // thread (msg.threadTs is null for plain top-level messages, so
          // this is a no-op / unchanged behavior for the common case).
          const sendResult = await sendToChannel(dm.channelId, taggedReply, msg.threadTs || undefined);
          replyTs = sendResult.ts;
          repliedCount++;
          // Legacy delivery verified -> mark the durable claim delivered
          // (terminal). Covers both FAS-disabled/shadow and post-fallback sends.
          if (_inboundClaim && _claimKey && replyTs) _inboundClaim.markDelivered(_claimKey, replyTs);
          inbound.clearSendBlocked(dm.channelId); // a successful send clears any prior block
          inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'sent', reason: inbound.REASON.SENT });
        } catch (e) {
          const cls = inbound.classifySendError(e);
          doLog(`[SlackDM] ${dm.name}: reply send FAILED (${cls.kind}): ${e.message}`);
          // Delivery did NOT succeed -> release the durable claim to
          // FAILED (recoverable) so a later poll can re-acquire and retry this
          // exact message. (Leaving it 'processing' would block the retry.)
          if (_inboundClaim && _claimKey) _inboundClaim.markFailed(_claimKey, 'legacy send failed: ' + cls.kind);
          if (cls.kind === 'send-blocked') {
            // TEMPORARY block (not permanent): recorded with a reason + recheck
            // time. Discovery + incoming tracking continue on future polls; the
            // block auto-expires so sending is periodically re-attempted.
            inbound.markSendBlocked(dm.channelId, cls.reason);
            inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'blocked', reason: inbound.REASON.SEND_BLOCKED });
            _markRetry(msg.ts);
            doLog(`[SlackDM] ${dm.name}: temporarily send-blocked — will recheck later`);
            continue;
          }
          // Retryable (timeout / rate-limit / auth / transient) — retry this
          // message next poll instead of advancing past it. Not logged handled.
          _markRetry(msg.ts);
          inbound.lifecycle({ engine: 'dm', channelId: dm.channelId, ts: msg.ts, senderId: msg.userId, stage: 'retry', reason: inbound.REASON.SEND_FAILED_RETRY, detail: cls.kind });
          doLog(`[SlackDM] ${dm.name}: send failed for ${msg.ts} — deferring for retry`);
          continue;
        }

        const entry = {
          id: dm.channelId + ':' + msg.ts,
          channelId: dm.channelId,
          channelName: dm.name,
          ts: msg.ts,
          replyTs,
          question: msg.text,
          reply: taggedReply,
          inScope: draft.inScope,
          category: draft.inScope ? null : draft.category,
          title: draft.title,
          createdAt: new Date().toISOString(),
          status: draft.inScope ? 'auto-answered' : 'open',
        };
        _appendReplyLog(entry);

        trace({ engine: 'dm', channel: dm.name, sender: msg.userId, ts: msg.ts, text: msg.text,
          decision: draft.inScope ? 'replied' : 'escalated',
          reason: draft.inScope ? 'in-scope auto-answer' : ('escalated: ' + (draft.category || '')),
          inheritedUnit: draft._inheritedUnit || null,
          aiRaw: draft._raw, reply: draft.reply });

        // NOTE: The Digital FAS agent already ran via _fasRunner.handleInbound()
        // ABOVE (before the send) — that call records the shadow comparison in
        // shadow mode and routes reply/actions in approval/autonomous mode. We
        // no longer call _fasShadow.runShadow() here to avoid running the agent
        // twice on the same message. (_fasShadow retained for compatibility.)

        if (!draft.inScope) {
          escalatedCount++;
          newEscalations.push(entry);
          doLog(`[SlackDM] ${dm.name}: escalated (${draft.category}) — "${draft.title}"`);
        } else {
          doLog(`[SlackDM] ${dm.name}: answered`);
        }
      } } // end if (hasNewTopLevel) / for-of newMsgs

      // ── FEATURE: thread-reply auto-reply ─────────────────────────────────
      // conversations.history only returns top-level messages; thread replies
      // are invisible to it. For every top-level message that has replies
      // (replyCount > 0), fetch the thread via readThreadReplies and process
      // any replies newer than lastSeenTs the same way as top-level messages —
      // but always send the response back into the same thread.
      //
      // BASELINE (same principle as lastSeenTs for top-level messages):
      // On the first time we see a thread, cache its current reply count without
      // fetching. Only threads where replyCount INCREASES on a subsequent poll
      // get fetched. This makes cold-start (empty cache) cost zero extra API calls —
      // no "reply to all existing threads on first run" explosion.
      for (const msg of messages) {
        if (msg.replyCount > 0) {
          const bKey = dm.channelId + ':' + msg.ts;
          if (_threadReplyCount[bKey] === undefined) {
            _threadReplyCount[bKey] = msg.replyCount; // baseline without fetching
          }
        }
      }
      // Only check thread replies for messages posted in the last 7 days.
      // Older threads have already been fully processed; re-fetching them
      // wastes API quota and causes rate-limit errors.
      const _sevenDaysAgo = (Date.now() / 1000) - 7 * 86400;
      const threadsToCheck = messages.filter(m => m.replyCount > 0 && parseFloat(m.ts) > _sevenDaysAgo).slice(0, 5); // cap at 5 per DM
      // Phase 4b: thread-backlog OBSERVATION (S2 not 'off'): the threads the loop
      // below would fetch if it had time. Zero calls; the loop is untouched.
      if (_spMode !== 'off') {
        try {
          for (const p of threadsToCheck) {
            const k = dm.channelId + ':' + p.ts;
            if (_threadReplyCount[k] === p.replyCount || _spBacklog._seen.has(k)) continue;
            _spBacklog._seen.add(k);
            _spBacklog.count++;
            if (_spBacklog.items.length < 50) {
              _spBacklog.items.push({ channelId: dm.channelId, dmName: dm.name, parentTs: p.ts,
                ageH: Math.round(((Date.now() / 1000) - parseFloat(p.ts)) / 360) / 10 });
            }
          }
        } catch (_) {}
      }
      let latestThreadReplyTs = null;

      // Rate-limit guard: _rlUntil is module-level so it persists across DMs
      // and across poll cycles. If we hit ratelimited, back off 60s globally.
      for (const parentMsg of threadsToCheck) {
        if (Date.now() < _rlUntil) break; // still in cooldown — skip rest of threads
        if (Date.now() > _pollDeadline) { doLog(`[SlackDM] ${dm.name}: poll deadline reached — skipping remaining threads`); break; }
        // Skip the API call entirely if replyCount has not changed since we last fetched.
        const _cacheKey = dm.channelId + ':' + parentMsg.ts;
        if (_threadReplyCount[_cacheKey] === parentMsg.replyCount) continue;
        await new Promise(r => setTimeout(r, 200)); // was 600ms — reduced; rate-limit backoff handles actual limits
        try {
          // conversations.replies always includes the parent as index 0; skip it.
          const replies = await readThreadReplies(dm.channelId, parentMsg.ts, 20);
          _threadReplyCount[_cacheKey] = parentMsg.replyCount; // cache so next poll skips if unchanged
          const newReplies = replies
            .slice(1)
            .filter(r => parseFloat(r.ts) > parseFloat(seen.lastSeenTs))
            .filter(r => r.userId && r.userId !== myUserId);

          // CONTACT DISCOVERY for thread repliers — runs BEFORE any per-reply
          // reply decision, so a thread-only sender (never a top-level DM
          // author) is still saved even if we ultimately don't reply.
          try {
            const _dt = await inbound.discoverSenders(newReplies, { myUserId, channelId: dm.channelId, isGroup: dm.isGroup }, { resolveUserName });
            if (_dt.created) doLog(`[SlackDM] ${dm.name}: discovered ${_dt.created} new contact(s) from thread ${parentMsg.ts}`);
          } catch (_e) { doLog(`[SlackDM] ${dm.name}: thread discovery error (non-fatal): ${_e.message}`); }

          for (const reply of newReplies) {
            const replyLogId = dm.channelId + ':' + reply.ts;
            const existingLog = store.load('slackDMReplies', []);
            if (existingLog.some(e => e.id === replyLogId)) {
              doLog(`[SlackDM] ${dm.name}: thread reply ${reply.ts} already in log — skipping`);
              // Advance so lastSeenTs catches up; stops re-processing this reply every poll.
              if (!latestThreadReplyTs || parseFloat(reply.ts) > parseFloat(latestThreadReplyTs)) latestThreadReplyTs = reply.ts;
              continue;
            }

            // FEATURE (2026-07-30): Skip if Z already replied manually in this
            // thread after this reply's timestamp.
            const zAlreadyRepliedInThread = replies.some(
              r => r.userId === myUserId && parseFloat(r.ts) > parseFloat(reply.ts)
            );
            if (zAlreadyRepliedInThread) {
              doLog(`[SlackDM] ${dm.name}: Z already replied manually in thread after ${reply.ts} — skipping auto-reply`);
              // Advance so lastSeenTs catches up.
              if (!latestThreadReplyTs || parseFloat(reply.ts) > parseFloat(latestThreadReplyTs)) latestThreadReplyTs = reply.ts;
              continue;
            }

            // Per-contact auto-reply Off (DESIGN 10.6): same branch as the top-level loop, before any AI or legacy reply.
            if (_autoReplyOff && _autoReplyOff.blocked(reply.userId)) {
              doLog(`[SlackDM] ${dm.name}: auto-reply is off for this contact — thread reply ${reply.ts} left for a manual reply`);
              _appendReplyLog(_autoReplyOff.logEntry({ channelId: dm.channelId, ts: reply.ts, text: reply.text, senderId: reply.userId }, { channelName: dm.name, threadTs: parentMsg.ts }));
              inbound.lifecycle({ engine: 'dm-thread', channelId: dm.channelId, ts: reply.ts, threadTs: parentMsg.ts, senderId: reply.userId, stage: 'skipped', reason: inbound.REASON.AUTO_REPLY_OFF });
              if (!latestThreadReplyTs || parseFloat(reply.ts) > parseFloat(latestThreadReplyTs)) latestThreadReplyTs = reply.ts;
              continue;
            }

            // Build context from prior messages in this thread. Spec v2 raised
            // this from 2 to at least the 10 most recent prior in-thread
            // messages (replies[] is chronological/oldest-first, so the last 10
            // before this reply, kept in chronological order for the AI).
            const THREAD_HISTORY_LIMIT = 10;
            const threadContext = await Promise.all(
              replies
                .filter(r => parseFloat(r.ts) < parseFloat(reply.ts))
                .slice(-THREAD_HISTORY_LIMIT)
                .map(async r => {
                  const who = r.userId === myUserId ? 'You' : ((await resolveUserName(r.userId)) || dm.name || 'Them');
                  return who + ': ' + (r.text || '');
                })
            );

            const speakerNameT = dm.isGroup ? ((await resolveUserName(reply.userId)) || 'Someone in the group') : null;
            const groupContextT = dm.isGroup
              ? { isGroup: true, memberNames: (dm.name || '').split(', ').filter(Boolean), speakerName: speakerNameT }
              : null;

            // ── FAS EXECUTION-ORDER GATE (thread replies, Part 2) ──────────
            // Approval/Autonomous: FAS owns the thread reply BEFORE any legacy
            // classification/mutation. Disabled/Shadow fall through to legacy.
            let _fasModeT = 'disabled';
            try { const _c = require('../orcha/fas/config').get(); _fasModeT = (_c && _c.enabled) ? (_c.mode || 'shadow') : 'disabled'; } catch (_) {}
            if (_fasRunner && (_fasModeT === 'approval' || _fasModeT === 'autonomous')) {
              try {
                // Part 8: inject the send path so the runner sends the autonomous
                // thread reply AND commits case memory atomically ONLY after
                // Slack confirms a ts. On delivery failure the runner queues a
                // recoverable review item and commits nothing — we do NOT advance
                // latestThreadReplyTs so this reply is retried next poll.
                const _fasAttachT = await _buildAttachmentContext(reply, downloadFileContent);
                const _fr = await _aiInbound(_gateway
                  ? _gateway.buildRunnerInput({ engine: 'dm-thread', conv: dm, message: reply, parentTs: parentMsg.ts, isThreadReply: true }, { conversation: threadContext, attachments: _fasAttachT })
                  : {
                    engine: 'dm-thread', slackId: reply.userId, senderName: dm.name, channelName: dm.name,
                    channelId: dm.channelId, threadTs: parentMsg.ts, ts: reply.ts, text: reply.text,
                    isGroup: !!dm.isGroup, conversation: threadContext, attachments: _fasAttachT,
                    files: reply.files || [], isSelf: !!dm.isSelf,
                  }, { sendToChannel });
                if (_fr && _fr.outcome === 'auto-send-failed') {
                  // Delivery failed — nothing committed; retry this reply later.
                  doLog(`[SlackDM] ${dm.name}: FAS autonomous thread delivery failed ${reply.ts} — deferring for retry`);
                  continue; // NOT advancing latestThreadReplyTs -> retried next poll
                }
                if (_fr && _fr.outcome === 'auto-sent' && _fr.sent && _fr.sent.ts) {
                  repliedCount++;
                  const _txt = (reply.userId ? `<@${reply.userId}> ` : '') + ((_fr.decision && _fr.decision.reply) || '');
                  _appendReplyLog({ id: replyLogId, channelId: dm.channelId, channelName: dm.name, ts: reply.ts,
                    threadTs: parentMsg.ts, replyTs: _fr.sent.ts, question: reply.text, reply: _txt, inScope: true,
                    category: null, title: 'FAS autonomous thread reply', createdAt: new Date().toISOString(), status: 'fas-autonomous-sent' });
                } else {
                  // Queued for approval, manual-review (AI failure), or clarify.
                  _appendReplyLog({ id: replyLogId, channelId: dm.channelId, channelName: dm.name, ts: reply.ts,
                    threadTs: parentMsg.ts, replyTs: null, question: reply.text, reply: '(FAS ' + _fasModeT + ': ' + ((_fr && _fr.outcome) || 'handled') + ')',
                    inScope: true, category: null, title: 'FAS ' + _fasModeT, createdAt: new Date().toISOString(), status: 'fas-' + ((_fr && _fr.outcome) || 'handled') });
                  doLog(`[SlackDM] ${dm.name}: FAS(${_fasModeT}) owned thread reply ${reply.ts} (${(_fr && _fr.outcome) || 'handled'}) — legacy skipped`);
                }
              } catch (e) {
                doLog(`[SlackDM] ${dm.name}: FAS(${_fasModeT}) thread error ${reply.ts}: ${e.message} — manual review`);
                _appendReplyLog({ id: replyLogId, channelId: dm.channelId, channelName: dm.name, ts: reply.ts,
                  threadTs: parentMsg.ts, replyTs: null, question: reply.text, reply: '', inScope: false, category: 'fas-error',
                  title: 'FAS error — manual review', createdAt: new Date().toISOString(), status: 'fas-error' });
              }
              if (!latestThreadReplyTs || parseFloat(reply.ts) > parseFloat(latestThreadReplyTs)) latestThreadReplyTs = reply.ts;
              continue; // FAS owns this thread reply
            }

            // Enrich AI prompt with any links or files in this thread reply
            const attachCtxT = await _buildAttachmentContext(reply, downloadFileContent);
            const replyTextWithAttach = (reply.text || '') + attachCtxT;
            const _coveringT = _senderIsCovering(reply.userId);
            const draft = await _classifyAndDraft(replyTextWithAttach, threadContext, groupContextT, _coveringT);

            // PARITY WITH TOP-LEVEL (2026-09-02): thread replies now get the same
            // protections — AI held/skip, AI-unavailable fallback (retry, no
            // canned reply), and decision tracing — instead of silently sending
            // a canned line or advancing past an unanswered message.
            if (draft._skip) {
              doLog(`[SlackDM] ${dm.name}: thread reply ${reply.ts} — AI held, skipping`);
              if (!latestThreadReplyTs || parseFloat(reply.ts) > parseFloat(latestThreadReplyTs)) latestThreadReplyTs = reply.ts;
              continue;
            }
            if (draft._fallback) {
              // AI didn't actually answer — do NOT send the canned reply and do
              // NOT advance past this reply; leave it for the next poll to retry.
              trace({ engine: 'dm-thread', channel: dm.name, sender: reply.userId, ts: reply.ts, text: reply.text,
                decision: 'skipped', reason: 'AI unavailable (timeout/empty) — will retry next poll', aiRaw: draft._raw || '' });
              doLog(`[SlackDM] ${dm.name}: thread reply ${reply.ts} — AI unavailable, deferring for retry`);
              continue; // NOT advancing latestThreadReplyTs -> retried next poll
            }

            // DIGITAL FAS SHADOW COMPARISON (thread replies). Only reached in
            // Disabled/Shadow (Approval/Autonomous handled by the gate above).
            // In Shadow, record the comparison only — never suppress/replace.
            if (_fasRunner && _fasModeT === 'shadow') {
              try {
                await _aiInbound(_gateway
                  ? _gateway.buildRunnerInput({ engine: 'dm-thread', conv: dm, message: reply, parentTs: parentMsg.ts, isThreadReply: true }, { conversation: threadContext, attachments: attachCtxT, actualReply: draft.reply })
                  : {
                    engine: 'dm-thread', slackId: reply.userId, senderName: dm.name, channelName: dm.name,
                    channelId: dm.channelId, threadTs: parentMsg.ts, ts: reply.ts, text: reply.text,
                    isGroup: !!dm.isGroup, conversation: threadContext, actualReply: draft.reply,
                    attachments: attachCtxT, files: reply.files || [], isSelf: !!dm.isSelf,
                  });
              } catch (_e) { /* shadow comparison must never break the live path */ }
            }

            // Temporary send-block: hold this reply for recheck (don't advance).
            if (inbound.isSendBlocked(dm.channelId)) {
              doLog(`[SlackDM] ${dm.name}: thread reply ${reply.ts} send-blocked (temporary) — holding for recheck`);
              inbound.lifecycle({ engine: 'dm-thread', channelId: dm.channelId, ts: reply.ts, threadTs: parentMsg.ts, senderId: reply.userId, stage: 'blocked', reason: inbound.REASON.SEND_BLOCKED });
              continue; // NOT advancing latestThreadReplyTs -> retried after recheck
            }
            let replyTs = null;
            let taggedReplyT = null;
            let _threadSendFailed = false;
            try {
              // Reply in the same thread as the parent message.
              taggedReplyT = (reply.userId ? `<@${reply.userId}> ` : '') + draft.reply;
              const sendResult = await sendToChannel(dm.channelId, taggedReplyT, parentMsg.ts);
              replyTs = sendResult.ts;
              repliedCount++;
              inbound.clearSendBlocked(dm.channelId);
            } catch (e) {
              const cls = inbound.classifySendError(e);
              doLog(`[SlackDM] ${dm.name}: thread reply send FAILED (${cls.kind}): ${e.message}`);
              if (cls.kind === 'send-blocked') {
                inbound.markSendBlocked(dm.channelId, cls.reason);
                inbound.lifecycle({ engine: 'dm-thread', channelId: dm.channelId, ts: reply.ts, threadTs: parentMsg.ts, senderId: reply.userId, stage: 'blocked', reason: inbound.REASON.SEND_BLOCKED });
                continue; // NOT advancing latestThreadReplyTs -> retried after recheck
              }
              // Transient failure — retry next poll; do NOT advance past it.
              _threadSendFailed = true;
              inbound.lifecycle({ engine: 'dm-thread', channelId: dm.channelId, ts: reply.ts, threadTs: parentMsg.ts, senderId: reply.userId, stage: 'retry', reason: inbound.REASON.SEND_FAILED_RETRY, detail: cls.kind });
              doLog(`[SlackDM] ${dm.name}: thread reply ${reply.ts} send failed — deferring for retry`);
              continue; // NOT advancing latestThreadReplyTs, NOT logging as handled
            }
            trace({ engine: 'dm-thread', channel: dm.name, sender: reply.userId, ts: reply.ts, text: reply.text,
              decision: draft.inScope ? 'replied' : 'escalated',
              reason: draft.inScope ? 'in-scope thread auto-answer' : ('escalated: ' + (draft.category || '')),
              inheritedUnit: draft._inheritedUnit || null, aiRaw: draft._raw, reply: draft.reply });
            // FAS already ran via _fasRunner.handleInbound() above (before the
            // thread send) — no separate shadow call, to avoid double agent runs.

            const entry = {
              id: replyLogId,
              channelId: dm.channelId,
              channelName: dm.name,
              ts: reply.ts,
              threadTs: parentMsg.ts,   // distinguishes thread replies in the log
              replyTs,
              question: reply.text,
              reply: taggedReplyT,
              inScope: draft.inScope,
              category: draft.inScope ? null : draft.category,
              title: draft.title,
              createdAt: new Date().toISOString(),
              status: draft.inScope ? 'auto-answered' : 'open',
            };
            _appendReplyLog(entry);

            if (!draft.inScope) {
              escalatedCount++;
              newEscalations.push(entry);
              doLog(`[SlackDM] ${dm.name}: thread reply escalated (${draft.category}) — "${draft.title}"`);
            } else {
              doLog(`[SlackDM] ${dm.name}: thread reply answered (parent ts ${parentMsg.ts})`);
            }

            if (!latestThreadReplyTs || parseFloat(reply.ts) > parseFloat(latestThreadReplyTs)) {
              latestThreadReplyTs = reply.ts;
            }
          }
        } catch (e) {
          doLog(`[SlackDM] ${dm.name}: thread fetch error (parent ${parentMsg.ts}): ${e.message}`);
          if (e.message && e.message.indexOf('ratelimited') !== -1) {
            _rlUntil = Date.now() + 60000; // back off 60s globally across all DMs + poll cycles
            break;
          }
        }
      }
      // ── end thread-reply block ─────────────────────────────────────────────

      // Advance lastSeenTs to the latest of: newest top-level msg OR newest
      // thread reply, so neither source can re-trigger on the next poll.
      const _topTs      = hasNewTopLevel ? newMsgs[newMsgs.length - 1].ts : seen.lastSeenTs;
      let overallLatest = latestThreadReplyTs && parseFloat(latestThreadReplyTs) > parseFloat(_topTs)
        ? latestThreadReplyTs
        : _topTs;

      // RETRY GUARD: if any message this cycle couldn't be genuinely answered
      // (AI timeout/empty, or transient send failure), do NOT advance the
      // watermark past it — cap just below the earliest such message so the
      // next poll picks it up again. Prevents silently losing a real question
      // to a transient backend/API hiccup.
      if (_retryFromTs != null && parseFloat(_retryFromTs) <= parseFloat(overallLatest)) {
        const capped = (parseFloat(_retryFromTs) - 0.000001).toFixed(6);
        if (parseFloat(capped) > parseFloat(seen.lastSeenTs)) {
          overallLatest = capped;
        } else {
          overallLatest = seen.lastSeenTs; // don't move watermark at all this cycle
        }
        doLog(`[SlackDM] ${dm.name}: holding watermark at ${overallLatest} to retry unanswered message(s) from ${_retryFromTs}`);
      }

      _saveThreadLastSeen(dm.channelId, dm.name, overallLatest, dm.isGroup);
      // Auto-save every distinct sender seen in this thread to the contact
      // book. FIX (2026-07-25): a 1:1 DM only ever has one possible sender,
      // so "just the first" was equivalent there -- but in a GROUP DM,
      // multiple different people can each send a first-ever message in the
      // same poll cycle, and only ever saving the first meant every other
      // group member was silently never added as a contact.
      const senderIds = [...new Set(newMsgs.filter(m => m.userId && m.userId !== myUserId).map(m => m.userId))];
      for (const id of senderIds) await _autoSaveContact(dm, id);
    } catch (e) {
      doLog(`[SlackDM] ${dm.name}: poll error: ${e.message}`);
    }
  }

  if (_spActive) _spFinishRun(_spRun, _spMode, _spBacklog, doLog);
  return { repliedCount, escalatedCount, items: newEscalations };
  } finally {
    // Persist thread-reply count cache so the next app restart doesn't cold-start
    // and re-fetch every thread (avoids 5-10min first-poll stalls).
    try {
      // Trim to last 2000 entries by ts (keys are channelId:ts — sort drops oldest)
      const keys = Object.keys(_threadReplyCount);
      if (keys.length > 2000) {
        const sorted = keys.sort((a, b) => {
          const tsA = parseFloat(a.split(':').pop()) || 0;
          const tsB = parseFloat(b.split(':').pop()) || 0;
          return tsB - tsA; // newest first
        });
        const trimmed = {};
        sorted.slice(0, 2000).forEach(k => { trimmed[k] = _threadReplyCount[k]; });
        _threadReplyCount = trimmed;
      }
      store.save('slackDMThreadReplyCount', _threadReplyCount);
    } catch (_) {}
    _pollLock = false;
  }
}

module.exports = {
  getDMAutoReplyConfig,
  saveDMAutoReplyConfig,
  pollDMAutoReplyOnce,
  getDMReviewQueue,
  getDMReplyLog,
  updateDMReviewItem,
  isPollInFlight: () => _pollLock,
  getSpeedupStats,
  _resetSpeedupForTests,
  // Test-only (Phase 4b): clears the S2 speed-up state (_dmLastFetchedAt) and stats.
  __test__: { resetSpeedup: _resetSpeedupForTests },
  // Test-only: expose the restored thread-reply baseline so restart-recovery
  // (loading slackDMThreadReplyCount at startup) can be asserted.
  _getThreadReplyCountForTest: () => _threadReplyCount,
  // Test-only (Phase D): the auto-flip handler, now routed through the Digital
  // FAS verified executor. Exposed so the no-direct-mutation + verified-success
  // + EXECUTION_UNCERTAIN behavior can be asserted.
  _maybeAutoFlip,
  _detectFlipRequest,
};
