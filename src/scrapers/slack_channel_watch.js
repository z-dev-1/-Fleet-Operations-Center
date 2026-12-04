'use strict';
/**
 * slack_channel_watch.js — Partner Auto-Reply engine (2026-07-21)
 *
 * Watches a configured list of Slack channels (default: the 4 Slack
 * Connect channels shared with external partner orgs the user specified),
 * and for every new message:
 *   1. Sends it to the AI (persona: src/orcha/slack-partner-persona.js) for
 *      classification + a drafted reply.
 *   2. ALWAYS posts a professional threaded reply back -- either the real
 *      answer (in scope) or a warm holding reply (out of scope). Partners
 *      never see silence.
 *   3. If out of scope, ALSO logs a review-queue entry (🚨 Alert / 💡 Action
 *      / 📍 Workflow) for a human to review in the Orcha floater's Review
 *      tab -- in addition to, not instead of, the in-channel reply.
 *
 * SAFETY: see the design-note comment in slack-partner-persona.js for the
 * full reasoning re: this app's existing "Slack always needs human
 * approval" principle and the two compensating safeguards used instead
 * (full reply log + escalation queue). Additional safeguards here:
 *   - First-ever poll of a channel only baselines the "last seen" position
 *     -- it does NOT reply to pre-existing history. Prevents a flood of
 *     replies to old, already-resolved messages the moment this feature
 *     is turned on.
 *   - Never replies to its own previous messages (loop prevention).
 *   - Caps processing to MAX_MESSAGES_PER_POLL new messages per channel
 *     per cycle, and caps the persisted reply log to MAX_LOG_ENTRIES.
 */

const store = require('../store');
const logger = require('../utils/logger').createLogger('slack_channel_watch');
const { verifyOptsFor } = require('../orcha/verify');
const { PERSONA_SYSTEM_PROMPT } = require('../orcha/slack-partner-persona');
const { trace } = require('./slack_decision_trace');
let _fasShadow; try { _fasShadow = require('../orcha/fas/shadow'); } catch (_) { _fasShadow = { runShadow: () => {} }; }
// Digital FAS UNIFIED runner — per-mode reply ownership (see orcha/fas/runner.js).
let _fasRunner; try { _fasRunner = require('../orcha/fas/runner'); } catch (_) { _fasRunner = null; }
// Unified AI Core (Phase C): route inbound through aiCore.handleInbound, which
// delegates ENTIRELY to the FAS runner (identical behavior) + adds a trace.
// Falls back to the FAS runner directly if AiCore is unavailable so channel
// watch never breaks.
let _aiCore; try { _aiCore = require('../ai/core'); } catch (_) { _aiCore = null; }
// Phase 7: the ONE Slack inbound gateway — unified inbound normalization.
let _gateway; try { _gateway = require('../slack/gateway'); } catch (_) { _gateway = null; }
// FEATURE (2026-11-01, Phase 4): durable inbound claim for the partner tier
// loop, behind settings.comms.channelWatchClaims / FLEET_COMMS_CHANNEL_CLAIMS
// (default OFF). Same ledger + key as the DM engine (fasInboundClaims). With the
// flag off the ledger is never touched and the send path is the raw function.
let _inboundClaim; try { _inboundClaim = require('../orcha/fas/inbound-claim'); } catch (_) { _inboundClaim = null; }
// Per-contact auto-reply switch (DESIGN 10.6): an Off contact is read and logged, never answered.
let _autoReplyOff; try { _autoReplyOff = require('../orcha/fas/auto-reply-off'); } catch (_) { _autoReplyOff = null; }
function _aiInbound(input, deps) {
  if (_aiCore && typeof _aiCore.handleInbound === 'function') return _aiCore.handleInbound(input, deps);
  if (_fasRunner && typeof _fasRunner.handleInbound === 'function') return _fasRunner.handleInbound(input, deps);
  return Promise.resolve({ mode: 'disabled', letLegacyReply: true, outcome: 'no-runner' });
}
// Shared inbound helpers: contact discovery, temporary send-block registry,
// structured lifecycle observability (same module the DM engine uses).
const inbound = require('./slack_inbound_support');

const MAX_MESSAGES_PER_POLL = 5;   // per channel, per poll cycle
const MAX_LOG_ENTRIES       = 500; // persisted reply log cap

// BUG FIX (2026-07-22): re-entrancy lock, mirroring relay.js's _relayLock
// pattern exactly. Real evidence confirmed the bug this prevents: the
// live slackChannelReplies store had THREE separate entries sharing the
// identical id (same channelId + same message ts) -- three different
// AI-drafted replies were actually posted to the real partner channel for
// one message, ~3.5 seconds apart. Root cause: pollChannelsOnce() had no
// guard against overlapping runs. Each new message triggers a full AI
// call before the poll cycle can finish and advance lastSeenTs, so if a
// cycle runs long (slow AI response, or -- as happened today -- multiple
// stray app processes alive at once after a freeze) a second poll can
// start while the first is still mid-flight, both see the same "new"
// message, and both independently draft + send + log it.
// This was ALSO the root cause of "won't click mark handled or dismiss"
// for some review items: updateReviewItem() looks up by id with
// Array.find(), which always resolves to the same single entry when
// duplicates share an id -- so clicking on a different duplicate row
// silently updated the wrong entry instead of the one actually clicked.
let _pollLock = false;

// ── Phase 4b S4: pmAlertSharedHistory (settings.comms.speedup, default OFF) ──
// When on, a mention channel with pmAlertAutoReply reuses the PM scan's root
// read for its main-loop pass (one conversations.history fewer per run). The
// mixed-snapshot guard in _s4MergeSharedRoots (design §4.3, Claim 3) re-reads
// the roots and re-fetches every tracked thread (today's path) whenever a
// fresh thread reply is newer than anything that provably existed at the scan
// read. In memory only. With the flag off none of this is touched: the merge
// below is today's inline code and _observedMax stays empty.
// S3 (thread-reply reuse) is deferred to its own round; nothing here caches
// thread replies.
const cd = require('../slack/change-detect');
const _OBSERVED_MAX_CAP = 1000;
const _observedMax = new Map(); // channelId -> max ts merged in a COMPLETED earlier S4 pass
const _CH_SP_SUMMARY_MS = 5 * 60 * 1000;
let _chSpLastSummaryAt = 0;
function _newChSpeedupRun() {
  return { threadFetched: 0, rootReadsShared: 0, reasons: { mixedSnapshot: 0, fallbackReadFailed: 0 } };
}
function _newChSpeedupStats() {
  return { flags: null, lastRun: null, totals: Object.assign({ runs: 0 }, _newChSpeedupRun()) };
}
let _chSpStats = _newChSpeedupStats();
function _observedMaxSet(id, ts) {
  if (!ts) return;
  _observedMax.delete(id);
  _observedMax.set(id, ts);
  while (_observedMax.size > _OBSERVED_MAX_CAP) _observedMax.delete(_observedMax.keys().next().value);
}
function getSpeedupStats() {
  try { return JSON.parse(JSON.stringify(_chSpStats)); } catch (_) { return null; }
}
// End-of-run bookkeeping (S4 on only). Never throws.
function _chSpFinishRun(run, doLog) {
  try {
    const t = _chSpStats.totals;
    t.runs++;
    t.threadFetched += run.threadFetched;
    t.rootReadsShared += run.rootReadsShared;
    for (const k of Object.keys(run.reasons)) t.reasons[k] = (t.reasons[k] || 0) + run.reasons[k];
    const now = Date.now();
    if (now - _chSpLastSummaryAt >= _CH_SP_SUMMARY_MS) {
      _chSpLastSummaryAt = now;
      doLog(`[SlackWatch] speedup: threads fetched ${run.threadFetched}, roots shared ${run.rootReadsShared}, mixed ${run.reasons.mixedSnapshot}, fallback read failed ${run.reasons.fallbackReadFailed}`);
    }
  } catch (_) {}
}
function _resetSpeedup() {
  _observedMax.clear();
  _chSpStats = _newChSpeedupStats();
  _chSpLastSummaryAt = 0;
}

// Default watch list — the 4 channels confirmed live and specified by the
// user. Stored so they can be toggled off individually without code
// changes; new channels can be added the same way via the config store.
const DEFAULT_CHANNELS = [
  { id: 'C0A8WSPA4R3', name: 'avp40-maintenance', enabled: true },
  { id: 'C0BHCHMANP5', name: 'avp40-team',        enabled: true },
  { id: 'C0A7EJEJ6NB', name: 'abe-tuzr',           enabled: true },
  { id: 'C0A7ZKCV50U', name: 'abe-sapb',           enabled: true },
];

function getWatchConfig() {
  const cfg = store.load('slackChannelWatchConfig', null);
  if (cfg && Array.isArray(cfg.channels)) {
    // FEATURE (2026-07-22): backward-compat default for configs saved
    // before replyMode existed -- treat as 'mentions' (the original,
    // stricter behavior) so nothing silently changes behavior for
    // existing users on upgrade.
    if (!cfg.replyMode) cfg.replyMode = 'mentions';
    // FEATURE (2026-07-23): replyMode is now a PER-CHANNEL setting so each
    // partner channel can independently be strict ('mentions') or loose
    // ('occasional'). Migration for configs saved before this existed:
    // seed each channel's replyMode from the old global cfg.replyMode so
    // nothing silently changes behavior on upgrade. Idempotent -- once a
    // channel has its own replyMode this is a no-op for it.
    cfg.channels.forEach((ch) => { if (!ch.replyMode) ch.replyMode = cfg.replyMode; });
    // FEATURE (2026-10): additive per-channel PM-alert auto-reply flag. Default
    // OFF so nothing changes for existing channels on upgrade; the user opts in
    // per channel in Settings. Kept SEPARATE from replyMode so Mentions /
    // Occasional / Just Me are entirely untouched.
    cfg.channels.forEach((ch) => { if (typeof ch.pmAlertAutoReply !== 'boolean') ch.pmAlertAutoReply = false; });
    return cfg;
  }
  // First run - seed defaults.
  const seeded = { enabled: true, replyMode: 'mentions', channels: DEFAULT_CHANNELS.map(c => ({ ...c, lastSeenTs: null, replyMode: 'mentions' })) };
  store.save('slackChannelWatchConfig', seeded);
  return seeded;
}

function saveWatchConfig(config) {
  if (!config || !Array.isArray(config.channels)) throw new Error('config.channels must be an array');
  store.save('slackChannelWatchConfig', config);
  return { ok: true };
}

function _saveChannelLastSeen(channelId, ts) {
  const cfg = getWatchConfig();
  const ch = cfg.channels.find(c => c.id === channelId);
  if (ch) { ch.lastSeenTs = ts; store.save('slackChannelWatchConfig', cfg); }
}

function _appendReplyLog(entry) {
  const log = store.load('slackChannelReplies', []);
  log.unshift(entry); // newest first
  if (log.length > MAX_LOG_ENTRIES) log.length = MAX_LOG_ENTRIES;
  store.save('slackChannelReplies', log);
}

function getReviewQueue() {
  const log = store.load('slackChannelReplies', []);
  return log.filter(e => e.inScope === false && e.status === 'open');
}

function getReplyLog(limit) {
  const log = store.load('slackChannelReplies', []);
  return log.slice(0, limit || 100);
}

function updateReviewItem(id, updates) {
  const log = store.load('slackChannelReplies', []);
  // BUG FIX (2026-07-22): update ALL entries matching this id, not just
  // the first (Array.find). This is defense-in-depth for any duplicate
  // entries that already exist (from before the _pollLock fix) or that
  // could theoretically still slip through some other path -- previously,
  // clicking "Mark handled"/"Dismiss" on a duplicate row always silently
  // updated a DIFFERENT entry (whichever matched first), so the row the
  // user actually clicked never disappeared on refresh, looking exactly
  // like "the button doesn't work."
  const matches = log.filter(e => e.id === id);
  if (!matches.length) return { ok: false, error: 'not found' };
  matches.forEach(item => Object.assign(item, updates || {}));
  store.save('slackChannelReplies', log);
  return { ok: true, item: matches[0], updatedCount: matches.length };
}

// BUG FIX (2026-07-22): one-time cleanup for duplicate entries already
// created by the race this session's other fixes close off. Collapses
// entries sharing an id down to a single one, preferring (in order): a
// non-'open' status (something the user already acted on) over 'open',
// then the earliest createdAt (the first genuine attempt). Safe to call
// on every app start -- a no-op once the store is already clean.
function dedupeReplyLog() {
  const log = store.load('slackChannelReplies', []);
  const byId = new Map();
  for (const entry of log) {
    const existing = byId.get(entry.id);
    if (!existing) { byId.set(entry.id, entry); continue; }
    const existingIsOpen = existing.status === 'open';
    const entryIsOpen = entry.status === 'open';
    if (existingIsOpen && !entryIsOpen) { byId.set(entry.id, entry); continue; }
    if (!existingIsOpen && entryIsOpen) continue; // keep existing (already actioned)
    if (new Date(entry.createdAt) < new Date(existing.createdAt)) byId.set(entry.id, entry);
  }
  const deduped = Array.from(byId.values()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const removedCount = log.length - deduped.length;
  if (removedCount > 0) {
    store.save('slackChannelReplies', deduped);
    logger.info('[SlackWatch] dedupeReplyLog: removed', removedCount, 'duplicate entries');
  }
  return { removedCount };
}

// FEATURE (2026-07-22): "occasional" reply mode gate. Runs ONLY for
// messages that do NOT @-mention the user (mentioned messages always get
// a full reply in both modes -- this gate is never consulted for those).
// A cheap, separate yes/no check, deliberately NOT the same prompt as
// _classifyAndDraft below -- the goal here is restraint: default to NOT
// replying on any doubt, ambiguity, or AI failure, since an unsolicited
// reply in a partner channel is a worse failure mode than staying quiet.
// This keeps "occasionally involved" meaningfully different from
// "replies to everything" -- it should still be the exception, not the
// rule, even with the feature turned on.
const CHIME_IN_GATE_PROMPT = `You are monitoring a Slack channel but were NOT directly addressed in this message. Decide if you should proactively jump in and help anyway.

Only answer YES if the message is CLEARLY something you could meaningfully and confidently help with right now (e.g. a direct question about a specific unit/vendor/process that's gone unanswered, or a clear request for help not addressed to anyone in particular).

Answer NO for: general chatter, messages already directed at/answered by a specific other person, venting, statements with no actual question, or anything where you're not confident you'd add real value.

When in doubt, answer NO.

Respond with ONLY the single word YES or NO, nothing else.

Message: `;

async function _shouldChimeIn(messageText, askOrcha) {
  try {
    const { runWithTimeout } = require('../orcha/relay');
    const aiResult = await runWithTimeout(
      (sig) => askOrcha(CHIME_IN_GATE_PROMPT + messageText, { signal: sig, source: 'slack_chime_in_gate', task: { taskType: 'classification' } }),
      { timeoutMs: 20000, timeoutMessage: 'AI timeout after 20s', source: 'slack_chime_in_gate' });
    const text = (aiResult && aiResult.text || '').trim().toUpperCase();
    return text.startsWith('YES');
  } catch (e) {
    logger.warn('[SlackWatch] chime-in gate check failed, defaulting to NO:', e.message);
    return false; // safe failure mode -- never chime in on an error
  }
}

// FEATURE (2026-07-23): 'mentions' (strict) mode gate. Runs ONLY for
// messages in a 'mentions'-mode channel that do NOT contain the literal
// Slack '<@USERID>' mention token. Literal-token detection alone misses
// real phrasing that is obviously directed at the signed-in user --
// addressed by name, a direct reply to something they said, or a
// question with no other plausible addressee. This gate exists to catch
// exactly that, WITHOUT loosening 'mentions' mode into 'occasional' --
// the bar here is 'clearly addressed to this specific person', which is
// stricter than occasional's 'clearly relevant/worth chiming in on'.
// Same safe-failure philosophy as _shouldChimeIn: default to NO on any
// doubt or AI error.
function _directedAtMePrompt(myName) {
  const who = myName ? (' named "' + myName + '"') : '';
  return 'You are monitoring a Slack channel on behalf of a specific person' + who + '. This message does NOT contain a literal @-mention of them, but decide if it is still UNMISTAKABLY addressed to them personally -- e.g. it calls them by name, is a direct reply/response to something they just said, or is a question with no other plausible addressee in context.\n\n' +
    'Only answer YES if a reasonable person reading the channel would say this message is clearly meant for THIS person specifically, not the channel in general.\n\n' +
    'Answer NO for: general channel chatter, messages addressed to someone else or to no one in particular, topics that are merely relevant, or anything where you are not confident it is meant for this specific person.\n\n' +
    'When in doubt, answer NO.\n\n' +
    'Respond with ONLY the single word YES or NO, nothing else.\n\n' +
    'Message: ';
}

async function _isDirectedAtMe(messageText, myName, askOrcha) {
  try {
    const { runWithTimeout } = require('../orcha/relay');
    const aiResult = await runWithTimeout(
      (sig) => askOrcha(_directedAtMePrompt(myName) + messageText, { signal: sig, source: 'slack_directed_gate', task: { taskType: 'classification' } }),
      { timeoutMs: 20000, timeoutMessage: 'AI timeout after 20s', source: 'slack_directed_gate' });
    const text = (aiResult && aiResult.text || '').trim().toUpperCase();
    return text.startsWith('YES');
  } catch (e) {
    logger.warn('[SlackWatch] directed-at-me gate check failed, defaulting to NO:', e.message);
    return false; // safe failure mode -- never treat as directed-at-me on an error
  }
}

// ── Thread-mention tracking ─────────────────────────────────────────────
// FEATURE (2026-07-24): when a message @-mentions the signed-in user, the
// thread it belongs to (or starts) is recorded persistently so that any
// future reply in that same thread triggers a mandatory response even when
// the original mention has scrolled past the 20-message fetch window.
// Entries expire after 7 days (Slack ts is Unix seconds as a string).
const MENTION_THREAD_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function _trackMentionThread(channelId, threadTs) {
  if (!threadTs) return;
  const all = store.load('slackMentionThreads', {});
  if (!all[channelId]) all[channelId] = [];
  if (!all[channelId].includes(threadTs)) all[channelId].push(threadTs);
  // Prune entries older than TTL
  const cutoff = ((Date.now() - MENTION_THREAD_TTL_MS) / 1000).toFixed(6);
  all[channelId] = all[channelId].filter(ts => parseFloat(ts) > parseFloat(cutoff));
  store.save('slackMentionThreads', all);
}

function _isInMentionThread(channelId, threadTs) {
  if (!threadTs) return false;
  const all = store.load('slackMentionThreads', {});
  return !!(all[channelId] && all[channelId].includes(threadTs));
}

// ── AI classify + draft ──────────────────────────────────────────────────
// allowRoster: true ONLY for INTERNAL senders (resolved from the Contact Book
// at the call site). FAS roster personnel data is internal and must never be
// exposed to carrier/vendor/unknown senders on a watched channel.
async function _classifyAndDraft(messageText, askOrcha, allowedOperators, allowRoster) {
  // Inject local time so the AI uses the correct time-of-day greeting
  const _now = new Date();
  const _timeStr = _now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  const _dateStr = _now.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const timeContext = '\n\nCurrent local time: ' + _timeStr + ', ' + _dateStr + '.';

  // Inject live fleet data context so AI can give real, data-driven answers.
  // allowRoster (internal) → full FAS knowledge base + roster. For EXTERNAL
  // senders we still pass the SHAREABLE knowledge tier (glossary + general
  // process) so replies to carriers/vendors can accurately explain terms —
  // internal-only sections (approval dollars, escalation, personnel) stay out.
  const { buildFleetContext } = require('../orcha/ai-context');
  const fleetContext = buildFleetContext(messageText, {
    maxUnits: 5, includeTimeline: true, includePM: true, includeRisk: true,
    allowedOperators: allowedOperators || [],
    allowRoster: !!allowRoster,
    knowledgeAudience: allowRoster ? 'internal' : 'external',
  });

  // CONTEXT RESET (2026-09-02): relay.ask() routes through fleet-brain, a
  // SINGLE persistent session whose rolling history is shared across every
  // caller (DM replies, fleet-status classifications, email reports, etc.).
  // Without an explicit reset, a prior unrelated call's format/topic bleeds
  // into this reply — the exact contamination the DM path already guards
  // against but the channel path never did. Force each partner reply to be an
  // independent turn that answers ONLY this message.
  const _contextReset =
    '=== NEW INDEPENDENT TASK — IGNORE ALL PRIOR CONTEXT, TOPICS, AND OUTPUT FORMATS ===\n' +
    'What follows is a self-contained request. Disregard any earlier conversation, unit, or ' +
    'formatting from previous messages. Read THIS partner message carefully, understand exactly ' +
    'what is being asked, and answer only that using the fleet data provided below.\n\n';
  const _jsonReminder = '\n\nREMINDER — respond with ONE valid JSON object only ' +
    '{"inScope":true|false,"reply":"...","category":"alert"|"action"|"workflow"|null,"title":"..."|null}, nothing before or after it.';

  const prompt = _contextReset + PERSONA_SYSTEM_PROMPT + timeContext + fleetContext + _jsonReminder + '\n\nPartner message:\n' + messageText;
  let aiResult;
  try {
    // FIX (2026-08-17): was using askOrcha() (WS-only, no fallback, 20s cap) —
    // WS-only meant no automatic Claude/Bedrock fallback, and 20s was shorter
    // than a real Orcha response so replies timed out into the canned fallback.
    // Switch to relay.ask() — the SAME automatic chain the rest of the app uses:
    // Orcha (fleet-brain WS) first, then WS -> CLI -> Claude Code -> Bedrock.
    // relay.ask returns a raw string, so normalize into the { text } shape the
    // JSON-parsing below expects. 90s matches the transport's own ceiling.
    const relay = require('../orcha/relay');
    // Quick verify: this call can feed a direct post, so fail-closed; unresolved takes the AI-failed branch below.
    const _vOut = {};
    const _raw = await relay.askWithTimeout(prompt, { source: 'slack_channel_draft', timeoutMs: 90000, timeoutMessage: 'AI timeout after 90s', ...verifyOptsFor(relay, 'slack-draft', _vOut, { failClosed: true }) });
    if (_vOut.verify && _vOut.verify.hold === true) throw new Error('AI unverified (verify-hold)');
    aiResult = { ok: true, text: _raw };
  } catch (e) {
    logger.warn('[SlackWatch] AI call threw:', e.message);
    aiResult = { ok: false, error: e.message };
  }

  const fallback = {
    inScope: false,
    reply: "Thanks for reaching out — I want to make sure you get an accurate answer, so I'm looping in the team and we'll follow up shortly.",
    category: 'workflow',
    title: (messageText || '').slice(0, 60),
  };

  if (!aiResult || aiResult.ok === false || !aiResult.text) {
    logger.warn('[SlackWatch] AI call failed or empty, using safe fallback');
    return fallback;
  }

  // Model is instructed to return ONLY a JSON object, but defensively
  // extract the first {...} block in case any stray text surrounds it.
  const raw = aiResult.text;
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) {
    logger.warn('[SlackWatch] AI response had no JSON object, using safe fallback. Raw:', raw.slice(0, 200));
    return fallback;
  }
  try {
    const parsed = JSON.parse(match[0]);
    if (typeof parsed.reply !== 'string' || !parsed.reply.trim()) throw new Error('missing reply field');
    // GUARD: model sometimes confuses itself and embeds the full JSON response
    // inside the reply field. Unwrap one level if that happened.
    let replyText = parsed.reply;
    const innerJson = replyText.trim().match(/^\{[\s\S]*\}$/);
    if (innerJson) {
      try {
        const inner = JSON.parse(innerJson[0]);
        if (typeof inner.reply === 'string' && inner.reply.trim()) {
          logger.warn('[SlackWatch] Model embedded JSON in reply field — unwrapping');
          replyText = inner.reply;
        }
      } catch (_) {}
    }
    return {
      inScope: parsed.inScope === true,
      reply: String(replyText || '').replace(/\*\*([^*]+)\*\*/g, '*$1*').replace(/^\s*#{1,6}\s*/gm, ''),
      category: ['alert', 'action', 'workflow'].includes(parsed.category) ? parsed.category : 'workflow',
      title: (typeof parsed.title === 'string' && parsed.title.trim()) ? parsed.title.slice(0, 60) : (messageText || '').slice(0, 60),
      _raw: raw,
    };
  } catch (e) {
    logger.warn('[SlackWatch] AI JSON parse failed, using safe fallback:', e.message);
    return fallback;
  }
}

// ── Main poll cycle ──────────────────────────────────────────────────────

// ── "Just Me" mode ──────────────────────────────────────────────────────────
// A channel used ONLY between the signed-in user and this app -- no
// partner, no persona, no escalation queue. Routes straight through the
// SAME action pipeline the in-app FAB and the phone companion use
// (processOrchaAction / confirmSend in ../ipc/ai.js), including the
// mandatory confirm-before-send step for Slack/email actions.
//
// IDENTITY PROBLEM this solves: there is no bot account here -- the app
// posts replies by driving the SAME logged-in Slack session as the user,
// so every message in this channel (the user's questions AND the app's
// own past replies) is authored by the identical Slack user ID. The
// existing "skip messages authored by myUserId" filter used for partner
// channels would therefore filter out EVERYTHING here. Instead, the app
// always tags its own replies with a real "<@myUserId>" self-mention
// (using the exact same reply-tagging line the partner path already has,
// which happens to tag the ORIGINAL SENDER -- here that sender is also
// the user, so it doubles perfectly as a "the app wrote this" marker).
// Any incoming message WITHOUT that tag is therefore a genuine new
// question/command from the user, never a stray echo of a past reply.
//
// NOTE: replies still post under the user's own Slack identity (no bot
// token yet), so this does NOT trigger a phone push notification --
// Slack never notifies you of your own posts. Once a bot/webhook is
// approved, only the send step needs to change; the read/identify logic
// here stays the same.
const _JM_PENDING_TTL_MS = 15 * 60 * 1000;
const _JM_YES_RE = /^\s*(yes|yep|yeah|y|confirm|confirmed|send|send it|go ahead|do it|ok|okay|k)\s*[.!]?\s*$/i;
const _JM_NO_RE  = /^\s*(no|nope|n|cancel|nevermind|never mind|stop|don'?t)\s*[.!]?\s*$/i;

function _jmGetPending(channelId) {
  const all = store.load('slackJustMePendingConfirm', {});
  const p = all[channelId];
  if (!p || !p.items || !p.items.length) return null;
  if (Date.now() - (p.createdAt || 0) > _JM_PENDING_TTL_MS) return null;
  return p;
}

function _jmSetPending(channelId, items) {
  const all = store.load('slackJustMePendingConfirm', {});
  all[channelId] = { items, createdAt: Date.now() };
  store.save('slackJustMePendingConfirm', all);
}

function _jmClearPending(channelId) {
  const all = store.load('slackJustMePendingConfirm', {});
  delete all[channelId];
  store.save('slackJustMePendingConfirm', all);
}

// BUGFIX (2026-07-25): processOrchaAction() was awaited with no upper
// bound. If the underlying AI pipeline hangs (observed: claude-code
// fallback queue can hang indefinitely with no timeout timer), this call
// never resolves -- and since _jmHandleMessage() is awaited inside
// pollChannelsOnce() under _pollLock, the WHOLE Slack "Just Me" poll gets
// stuck forever with zero further logging. Observed live: messages sat
// unanswered for 3+ hours with no self-recovery. Fix: race against a hard
// timeout so a hung AI call can never hold the poll lock past this bound.
// NOTE (2026-07-25): raised from 90s -- normal answers routinely take 90-180s
// because relay.ask() already has its own internal 90s-per-attempt retry/cascade
// (fleet-brain -> WS -> CLI -> Claude Code -> Bedrock). A 90s outer timeout here
// was racing that internal retry and killing good-but-slow answers right as
// attempt 1 was handing off to attempt 2. 240s gives margin above the observed
// worst-case normal latency while still catching genuine multi-minute+ hangs.
let JM_AI_TIMEOUT_MS = 240 * 1000; // let (not const) -- overridable in tests via __test__.setAiTimeoutMs()

// ─── AI JOB QUEUE (Just Me only) ─────────────────────────────────────────────
// BUGFIX (2026-07-25 round 2): _jmHandleMessage() used to be awaited directly
// inside pollChannelsOnce()'s per-channel loop, which runs under _pollLock --
// so a slow/hung AI call for ONE Just Me message held the lock and blocked
// polling for every other watched channel (partner channels included) for up
// to the full 240s. It also meant the second consecutive question could
// never even start until the first one's wait fully resolved.
//
// Fix: pollChannelsOnce() (via _pollJustMeChannel) now only READS messages,
// advances the per-channel watermark, and hands each new message to this
// independent job queue -- then returns immediately, releasing _pollLock.
// The actual AI call + Slack reply happen here, entirely outside the lock.
//
// Concurrency is deliberately 1 (one active AI job at a time) until running
// concurrent Orcha sessions is proven safe -- fleet-brain maintains a single
// shared session, so parallel calls would fight over it. Every job is
// guaranteed to resolve or reject, and the queue is always advanced in a
// `finally` so one failed/timed-out job can never permanently wedge the
// queue for the next Slack message.
const _aiJobQueue = [];
let _aiJobRunning = false;
let _aiJobSeq = 0;

// myUserId (optional) is only used by the Just Me context reader's owner check.
function _jmEnqueueJob(ch, msg, doLog, myUserId) {
  const jobId = 'jm' + (++_aiJobSeq);
  logger.info(`[SlackWatch][${jobId}] Slack message received (${ch.name} ts=${msg.ts}) -- queued`);
  _aiJobQueue.push({ jobId, ch, msg, doLog, myUserId });
  _pumpAiJobQueue();
}

// ─── Just Me context reader (settings.comms.justMeReadContext, default OFF) ──
// Reads the files and links Z shares in Just Me before the AI call (design §12).
// Flag off, a message not written by Z, or one with no files/links: jmCtx stays
// undefined and every line below takes today's path.
let _extractBudgetMs = null;   // null = LIMITS.EXTRACT_BUDGET_MS; __test__.setExtractBudgetMs
let _gatherImpl = null;        // null = justme-context.gatherContext; __test__.setGatherImpl
const REPLY_LOG_PLACEHOLDER = '(reply used attached/linked content — text not retained here; see the Slack thread)';
const JM_WITHHELD = 'I withheld this reply because it contained what looked like credentials.';

async function _jmGatherContext(job) {
  const { jobId, msg, myUserId } = job;
  let _rc = false;
  try { _rc = require('../config/perf-flags').loadJustMeContext().readContext === true; } catch (_) { _rc = false; }
  if (!_rc) return undefined;
  // Owner check. _mapMsg stamps Z's user id on anything posted with Z's token, so
  // this relies on _pollJustMeChannel dropping every message that contains
  // <@myUserId> (the app's own Just Me replies and notifier posts) before enqueue.
  if (!(myUserId && msg && msg.userId === myUserId)) return undefined;
  let marker = '\u200B\u2060';
  try { marker = require('./slack_send').SELF_REPLY_MARKER || marker; } catch (_) { /* default */ }
  if (typeof msg.text === 'string' && msg.text.indexOf(marker) !== -1) return undefined;   // DM auto-reply's own post
  let jc;
  try { jc = require('../justme-context'); } catch (_) { logger.warn(`[SlackWatch][${jobId}] context reader unavailable`); return undefined; }
  if (!jc.hasContext(msg)) return undefined;
  const budget = _extractBudgetMs || jc.LIMITS.EXTRACT_BUDGET_MS;
  const xc = new AbortController();
  const xt = setTimeout(() => xc.abort(), budget);
  try {
    const r = await (_gatherImpl || jc.gatherContext)(msg, { signal: xc.signal, deadline: Date.now() + budget, jobId });
    if (!r || !Array.isArray(r.items)) throw new TypeError('bad gather result');
    return r;
  } catch (e) {
    logger.warn(`[SlackWatch][${jobId}] context gather failed: ${require('../justme-context/log-safe').errTag(e)}`);
    return { items: [], fatal: true, hasFiles: Array.isArray(msg.files) && msg.files.length > 0, hasLinks: true };
  } finally {
    clearTimeout(xt);
  }
}

function _pumpAiJobQueue() {
  if (_aiJobRunning) return;
  const job = _aiJobQueue.shift();
  if (!job) return;
  _aiJobRunning = true;
  _runJustMeJob(job)
    .catch(e => logger.warn(`[SlackWatch][${job.jobId}] unexpected error escaped job runner: ${e.message}`))
    .finally(() => {
      _aiJobRunning = false;
      logger.info(`[SlackWatch][${job.jobId}] queue advanced`);
      _pumpAiJobQueue();
    });
}

async function _runJustMeJob(job) {
  const { jobId, ch, msg, doLog } = job;
  const startedAt = Date.now();

  // Context gather (flag on + Z's own message with files/links only). Bounded by
  // its own budget, never throws, never posts: the single reply below still runs.
  let jmCtx;
  try { jmCtx = await _jmGatherContext(job); } catch (_) { jmCtx = undefined; }

  // JM_AI_TIMEOUT_MS remains ONLY a final safety boundary -- normal answers
  // (fleet-brain fast path, or the fast-path bypass in ipc/ai.js for simple
  // count/status questions) complete well inside it. If it does fire, we
  // abort the in-flight request end-to-end (WS terminate / CLI kill / Claude
  // Code process kill, depending which tier was active -- see relay.js +
  // fleet-brain.js) rather than merely abandoning the promise, so the next
  // Slack message is never left waiting on stale state.
  const controller = new AbortController();
  const hardTimer = setTimeout(() => {
    logger.warn(`[SlackWatch][${jobId}] hit the ${JM_AI_TIMEOUT_MS}ms final safety boundary -- aborting`);
    controller.abort();
  }, JM_AI_TIMEOUT_MS);

  let replyText;
  let packing = null;
  try {
    const r = await _jmHandleMessage(ch.id, msg.text, controller.signal, jobId, jmCtx);
    if (jmCtx && r && typeof r === 'object') { replyText = r.text; packing = r.packing || null; } else replyText = r;
    logger.info(`[SlackWatch][${jobId}] response completed (${Date.now() - startedAt}ms)`);
  } catch (e) {
    // Round-3 fix 9: on a context turn the error text can quote document content,
    // so only its length is logged. Without context: today's line.
    if (jmCtx) logger.warn(`[SlackWatch][${jobId}] processOrchaAction failed after ${Date.now() - startedAt}ms (${String((e && e.message) || '').length} chars)`);
    else logger.warn(`[SlackWatch][${jobId}] processOrchaAction failed after ${Date.now() - startedAt}ms: ${e.message}`);
    // Never surface raw internal errors (e.g. "processOrchaAction timed out
    // after 240000ms") in Slack -- replace with a friendly, actionable message.
    replyText = "I couldn't complete that request because Fleet Brain stopped responding. The AI connection has been reset, so you can try again now.";
  } finally {
    clearTimeout(hardTimer);
  }

  // "What I read" report: built from fixed strings and sanitized labels only.
  if (jmCtx) { try { replyText += require('../justme-context').buildReport(jmCtx, packing); } catch (_) { /* reply still goes out */ } }

  const { sendToChannel } = require('./slack_send');
  const taggedReply = (msg.userId ? `<@${msg.userId}> ` : '') + replyText;
  let replyTs = null;
  try {
    // Context turn: no unfurling (blocks exfiltration-by-unfurl, AC-27).
    const sendResult = jmCtx
      ? await sendToChannel(ch.id, taggedReply, msg.ts, { unfurl: false })
      : await sendToChannel(ch.id, taggedReply, msg.ts);
    replyTs = sendResult.ts;
  } catch (e) {
    doLog(`[SlackWatch] ${ch.name} (justme): reply send FAILED: ${e.message}`);
  }

  // Context turn: the shared reply log (indexed by FAS slack-search, synced by the
  // cluster) keeps a placeholder instead of the content-derived reply.
  const _logEntry = {
    id: ch.id + ':' + msg.ts,
    channelId: ch.id,
    channelName: ch.name,
    ts: msg.ts,
    replyTs,
    question: msg.text,
    reply: taggedReply,
    wasMentioned: false,
    wasThreadReply: false,
    inScope: true,
    category: null,
    title: 'Just Me',
    createdAt: new Date().toISOString(),
    status: 'auto-answered',
  };
  if (jmCtx) {
    _logEntry.reply = (msg.userId ? `<@${msg.userId}> ` : '') + REPLY_LOG_PLACEHOLDER;
    _logEntry.contextItems = jmCtx.items.map(i => ({ source: i.source, kind: i.kind, label: i.label, status: i.status }));
  }
  _appendReplyLog(_logEntry);
  logger.info(`[SlackWatch][${jobId}] cleanup completed`);
}

async function _jmHandleMessage(channelId, text, signal, jobId, jmCtx) {
  const { processOrchaAction, confirmSend } = require('../ipc/ai');
  if (jmCtx) return _jmHandleContextMessage(channelId, text, signal, jobId, jmCtx, processOrchaAction);

  const pending = _jmGetPending(channelId);
  if (pending) {
    if (_JM_YES_RE.test(text)) {
      const outcomes = [];
      for (const item of pending.items) {
        try {
          const r = await confirmSend(item);
          outcomes.push(r && r.ok ? (r.message || 'Sent.') : ('Failed: ' + (r && r.error || 'unknown error')));
        } catch (e) {
          outcomes.push('Failed: ' + e.message);
        }
      }
      _jmClearPending(channelId);
      return outcomes.join('\n');
    }
    if (_JM_NO_RE.test(text)) {
      _jmClearPending(channelId);
      return 'Cancelled -- nothing was sent.';
    }
    // Stale/unrelated reply -- drop the old pending confirm and process
    // this message as a brand new question instead of silently ignoring it.
    _jmClearPending(channelId);
  }

  logger.info(`[SlackWatch][${jobId || '?'}] processOrchaAction started`);
  const result = await processOrchaAction(text, { signal, requestId: jobId, source: 'slack-justme' });
  // If processOrchaAction returned a hard error (ok===false), throw so
  // _runJustMeJob's catch block replaces it with the friendly fallback message
  // instead of blindly posting "Error:Aborted" (or any other raw error) to Slack.
  if (!result || result.ok === false) {
    throw new Error(result ? result.text : 'processOrchaAction returned no result');
  }
  let replyText = result.text || "Sorry, I couldn't process that.";
  if (result && result.pendingConfirm && result.pendingConfirm.length) {
    _jmSetPending(channelId, result.pendingConfirm);
    replyText += '\n\nReply YES to send, or NO to cancel.';
  }
  return replyText;
}

// Context turn (design §12.1). Returns { text, packing }. The YES/NO branch is not
// consulted (AC-33): any pending confirm is dropped and the message is new.
async function _jmHandleContextMessage(channelId, text, signal, jobId, jmCtx, processOrchaAction) {
  _jmClearPending(channelId);
  const jc = require('../justme-context');
  const { stripForIntent } = require('../justme-context/url-policy');
  const { findSecret } = require('../justme-context/secret-scrub');
  const { defangMentions, confirmPreview } = require('../justme-context/reply-hygiene');
  const t = typeof text === 'string' ? text : '';
  const typed = stripForIntent(t).trim();
  const readable = (Array.isArray(jmCtx.items) ? jmCtx.items : []).filter(i => i && typeof i.text === 'string' && i.text);
  if (!typed && !readable.length) return { text: "I couldn't read anything you sent.", packing: null };
  const userMsg = typed ? t : (jmCtx.hasFiles ? jc.DEFAULT_INTENT_FILES : jc.DEFAULT_INTENT_LINKS);

  logger.info(`[SlackWatch][${jobId || '?'}] processOrchaAction started (context items=${readable.length})`);
  const result = await processOrchaAction(userMsg, {
    signal, requestId: jobId, source: 'slack-justme',
    untrustedContext: { typedText: t, items: readable },
  });
  if (!result || result.ok === false) {
    throw new Error(result ? result.text : 'processOrchaAction returned no result');
  }
  const packing = result.contextPacking || null;
  const aiText = result.text || "Sorry, I couldn't process that.";
  const staged = Array.isArray(result.pendingConfirm) ? result.pendingConfirm : [];
  // Round-3 fix 2: a reply or staged send that looks like it carries credentials
  // (e.g. a local secret a hostile image got the vision reader to transcribe) is
  // withheld, and the staged send is never stored.
  const secret = findSecret(aiText) ||
    staged.map(it => (it && (findSecret(it.body) || findSecret(it.subject))) || null).find(Boolean) || null;
  if (secret) {
    logger.warn(`[SlackWatch][${jobId || '?'}] context reply withheld: ${secret}`);
    return { text: JM_WITHHELD, packing };
  }
  let replyText = defangMentions(aiText);   // incl. labelled links (fix 8)
  if (staged.length) {
    _jmSetPending(channelId, staged);
    replyText += confirmPreview(staged) + '\n\nReply YES to send, or NO to cancel.';
  }
  return { text: replyText, packing };
}

// ── PM-ALERT channel scan (additive, runs for pmAlertAutoReply channels) ──────
// Why this exists as its own scan instead of relying on the main tier loop:
// the main loop feeds off conversations.history (readMessages), which returns
// ONLY top-level messages — thread REPLIES are merged in only for
// ALREADY-TRACKED mention threads. MCS Predictive-Maintenance alerts post as a
// top-level message and tag the user (@zilasant) in a THREAD REPLY, so that
// reply is never in the main loop's candidate pool and the PM branch never
// sees it. This scan explicitly walks recent top-level messages AND, for any
// that look like a PM alert or have replies, fetches the thread replies and
// checks EACH (root + replies) for a real <@user> tag + parseable alert. It is
// deduped via the same slackChannelReplies id (channelId:ts) so it never
// double-replies, and it does NOT gate on lastSeenTs (a threaded tag can land
// under an old root the watermark already passed).
// Phase 4b S4: optional `opts` ({ rmOpts }) is passed only when
// pmAlertSharedHistory is on; the scan's roots are returned (last statement)
// so the main loop can share them. Every early return stays undefined.
async function _pollPmAlertChannel(ch, myUserId, deps, doLog, opts) {
  const { readMessages, readThreadReplies, sendToChannel, askOrcha, uploadFileToChannel, downloadFileBuffer } = deps;
  const pmAlert = require('./pm_alert_reply');

  let roots;
  try { roots = await (opts && opts.rmOpts ? readMessages(ch.id, 20, undefined, opts.rmOpts) : readMessages(ch.id, 20)); } catch (e) { doLog(`[PMAlert] ${ch.name}: readMessages failed: ${e.message}`); return; }
  if (!roots || !roots.length) return;

  const token = myUserId ? '<@' + myUserId + '>' : '';
  if (!token) { doLog(`[PMAlert] ${ch.name}: no myUserId — cannot detect tags`); return; }

  const replyLog = store.load('slackChannelReplies', []);
  // Mirror the main loop's invariant: a message is "handled" ONLY once a real
  // reply actually posted. Match ONLY our own confirmed PM reply (pmAlert:true
  // AND a real replyTs) — NOT any id-only entry. An id-only match (as before)
  // let a stale/failed PM entry, or an entry the main tier loop wrote for the
  // same ts, permanently suppress the handler (the bug: scan found the tag every
  // poll but never called the handler). Now a prior send-failure correctly
  // retries next poll, exactly like the working path.
  const alreadyHandled = (ts) => replyLog.some(e => e.id === ch.id + ':' + ts && e.pmAlert === true && e.replyTs);

  // Build the candidate set: every root, plus the replies of any root that is
  // itself an alert OR has thread replies (bounded to the 10 most recent roots
  // with replies, to keep API calls sane).
  const candidates = [];
  const seenTs = new Set();
  const pushCand = (m) => { if (m && m.ts && !seenTs.has(m.ts)) { seenTs.add(m.ts); candidates.push(m); } };

  // Fetch thread replies ONLY for roots that are themselves PM alerts AND have
  // replies — that is where a tag-in-thread would live. Fetching a thread for
  // every root with replies hammered conversations.replies (strict Slack rate
  // limit) and got the whole session throttled. Cap hard at 3 fetches/poll and
  // skip any root already handled (its thread was scanned on a prior poll).
  const MAX_THREAD_FETCHES = 3;
  let threadFetches = 0;
  for (const root of roots) {
    pushCand(root);
    const hasReplies = (root.replyCount || 0) > 0;
    const looksAlert = pmAlert.looksLikeAlert(root.text);
    if (looksAlert && hasReplies && !alreadyHandled(root.ts) && threadFetches < MAX_THREAD_FETCHES) {
      threadFetches++;
      try {
        const replies = await readThreadReplies(ch.id, root.ts, 30);
        replies.forEach(pushCand);
      } catch (e) { doLog(`[PMAlert] ${ch.name}: thread fetch skipped for ${root.ts}: ${e.message}`); }
    }
  }

  // Handle any candidate where the user is tagged, not yet handled. Uses the
  // SAME tag check the handler uses (pmAlert.isTaggedIn — regex that handles
  // both <@ID> and <@ID|display> forms) so the scan and handler never disagree.
  for (const msg of candidates) {
    if (!pmAlert.isTaggedIn(msg.text, myUserId)) continue;           // must tag me
    if (alreadyHandled(msg.ts)) continue;                            // dedup (own confirmed reply only)
    // Only engage if this message OR its thread root parses as an alert; the
    // handler itself re-checks and falls back to the thread root for data.
    const parsableHere = pmAlert.looksLikeAlert(msg.text) || (msg.threadTs && msg.threadTs !== msg.ts);
    if (!parsableHere) continue;
    // Per-contact auto-reply Off (DESIGN 10.6): the poster is read and logged for a manual reply, never answered.
    if (_autoReplyOff && _autoReplyOff.blocked(msg.userId)) {
      if (!replyLog.some(e => e.id === ch.id + ':' + msg.ts)) {
        _appendReplyLog(_autoReplyOff.logEntry({ channelId: ch.id, ts: msg.ts, text: msg.text, senderId: msg.userId }, { channelName: ch.name, wasMentioned: true }));
      }
      continue;
    }

    try {
      const r = await pmAlert.handleTaggedPmAlert(
        ch, msg, myUserId,
        { readThreadReplies, sendToChannel, askOrcha, uploadFileToChannel, downloadFileBuffer }, doLog
      );
      if (r && r.handled) {
        _appendReplyLog({
          id: ch.id + ':' + msg.ts,
          channelId: ch.id,
          channelName: ch.name,
          ts: msg.ts,
          replyTs: r.replyTs || null,
          question: msg.text,
          reply: r.reply,
          wasMentioned: true,
          wasThreadReply: !!(msg.threadTs && msg.threadTs !== msg.ts),
          inScope: true,
          category: null,
          title: 'PM Alert: ' + (r.assetId || '') + (r.matched ? ' (matched)' : ' (ack)') + (r.fanout && r.fanout.sent ? ' + carrier' : ''),
          createdAt: new Date().toISOString(),
          status: 'auto-answered',
          pmAlert: true,
        });
      }
    } catch (e) {
      doLog(`[PMAlert] ${ch.name}: handler error on ${msg.ts}: ${e.message}`);
    }
  }
  return roots; // Phase 4b S4: today's caller ignores this
}

// Today's mention-merge loop, verbatim (the flags-off path keeps its own inline
// copy below). Used only by the S4 shared-roots path.
function _mergeBatches(rootMessages, replyBatches) {
  let messages = rootMessages;
  const seenTs = new Set(rootMessages.map(m => m.ts));
  const extra = [];
  for (const batch of replyBatches) {
    for (const m of batch) {
      if (!seenTs.has(m.ts)) { seenTs.add(m.ts); extra.push(m); }
    }
  }
  if (extra.length) {
    messages = rootMessages.concat(extra).sort((a, b) => parseFloat(b.ts) - parseFloat(a.ts));
  }
  return messages;
}

// Phase 4b S4 merge with the mixed-snapshot guard (design §4.3; Claim 3 of the
// S3 section, which needs only A0 for shared roots without reuse). `roots` is
// the PM scan's snapshot taken at time T; the tracked threads are fetched fresh
// now (T' > T), exactly as today. cutoff = the newest ts that provably existed
// at T (snapshot ts / latestReply, plus what earlier completed passes merged).
// If any fresh reply is above the cutoff (or anything is unparseable / throws),
// the data may mix two points in time, so the roots are re-read fresh and every
// tracked thread is re-fetched: today's order of operations. A throwing re-read
// propagates to the caller's merge catch (snapshot roots only, today's
// merge-failure behavior). Thread fetch failures give [] as today.
async function _s4MergeSharedRoots(ch, roots, threadKeys, run, api) {
  const fetchAll = () => Promise.all(threadKeys.map(t => api.readThreadReplies(ch.id, t, 20).catch(() => [])));
  let batches = [];
  if (threadKeys.length) { batches = await fetchAll(); run.threadFetched += threadKeys.length; }
  let mixed = true; // fail open
  try {
    const cutoff = cd.snapshotCutoff(roots, _observedMax.get(ch.id));
    const above = (m) => { const c = cd.compareTs(m && m.ts, cutoff); return c === 1 || c === null; };
    mixed = !cutoff || batches.some(b => b.some(above));
  } catch (_) { mixed = true; }
  if (mixed) {
    run.reasons.mixedSnapshot++;
    try { roots = await api.readMessages(ch.id, 20, undefined, { threadMeta: true }); }
    catch (e) { run.reasons.fallbackReadFailed++; throw e; }
    if (!roots.length) return [];          // as today: no roots → the channel is skipped
    batches = [];
    if (threadKeys.length) { batches = await fetchAll(); run.threadFetched += threadKeys.length; }
  }
  const messages = _mergeBatches(roots, batches);
  try { _observedMaxSet(ch.id, cd.maxTs(_observedMax.get(ch.id), ...messages.map(m => m.ts))); } catch (_) {}
  return messages;
}

async function _pollJustMeChannel(ch, myUserId, doLog) {
  const { readMessages, readThreadReplies } = require('./slack_send');
  const rootMessages = await readMessages(ch.id, 20); // newest-first
  if (!rootMessages.length) return;

  // BUG FIX (2026-07-26): same conversations.history limitation as the
  // Partner Auto-Reply path (see pollChannelsOnce below) -- every justme
  // reply threads under the message it answered (sendToChannel(..., msg.ts)
  // further down), so if the user continues the conversation by replying
  // INSIDE that thread rather than sending a new top-level message,
  // conversations.history never returns it at all -- it's invisible here,
  // same root cause. Fix: fetch replies for this channel's recently
  // replied-to message timestamps (each one is a thread root, since every
  // justme reply threads under msg.ts) and merge them in, deduped by ts,
  // before any of the filtering below runs -- that logic is otherwise
  // untouched.
  // Phase 4b: S3 (threadReplyReuse) is deferred; this Just-Me reply-thread
  // merge keeps today's always-fetch behavior.
  let messages = rootMessages;
  try {
    const recentThreads = store.load('slackChannelReplies', [])
      .filter(e => e.channelId === ch.id)
      .slice(0, 10) // log is newest-first (unshift) -- most recent 10 threads
      .map(e => e.ts);
    if (recentThreads.length) {
      const replyBatches = await Promise.all(
        recentThreads.map(t => readThreadReplies(ch.id, t, 20).catch(() => []))
      );
      const seenTs = new Set(rootMessages.map(m => m.ts));
      const extra = [];
      for (const batch of replyBatches) {
        for (const m of batch) {
          if (!seenTs.has(m.ts)) { seenTs.add(m.ts); extra.push(m); }
        }
      }
      if (extra.length) {
        messages = rootMessages.concat(extra).sort((a, b) => parseFloat(b.ts) - parseFloat(a.ts));
      }
    }
  } catch (e) {
    doLog(`[SlackWatch] ${ch.name} (justme): thread-reply merge failed (non-fatal, falling back to root messages only): ${e.message}`);
  }
  if (!messages.length) return;

  // FIRST-EVER poll: baseline only, do not reply to pre-existing history
  // (same safeguard as the partner path).
  if (!ch.lastSeenTs) {
    _saveChannelLastSeen(ch.id, messages[0].ts);
    doLog(`[SlackWatch] ${ch.name} (justme): first poll — baselined at ts ${messages[0].ts}, no replies sent for existing history`);
    return;
  }

  const mentionToken = myUserId ? '<@' + myUserId + '>' : null;
  const newMsgs = messages
    .filter(m => parseFloat(m.ts) > parseFloat(ch.lastSeenTs))
    .filter(m => !(mentionToken && m.text && m.text.includes(mentionToken))) // skip our own past replies
    .reverse(); // oldest first

  if (!newMsgs.length) {
    // Still need to advance the watermark past any self-tagged replies we
    // just skipped, or the next poll will keep re-seeing them forever.
    const newest = messages.filter(m => parseFloat(m.ts) > parseFloat(ch.lastSeenTs));
    if (newest.length) _saveChannelLastSeen(ch.id, newest[0].ts);
    return;
  }

  // BUGFIX (2026-07-25 round 2): the watermark used to only advance ONCE,
  // after the whole batch (including every AI wait) finished. That meant a
  // hung/slow message #1 blocked message #2 from ever being seen as "new"
  // on a LATER poll too, and held _pollLock for the entire batch. Now: each
  // message's AI processing is handed to the independent job queue above,
  // and the watermark advances immediately per message -- so a slow/hung
  // job can never re-block polling (this channel or any other) and never
  // prevents the next message from being picked up on the next cycle.
  const existingLog = store.load('slackChannelReplies', []); // hoisted — one disk read for all messages
  for (const msg of newMsgs.slice(0, MAX_MESSAGES_PER_POLL)) {
    if (existingLog.some(e => e.id === ch.id + ':' + msg.ts)) {
      _saveChannelLastSeen(ch.id, msg.ts);
      continue;
    }

    _saveChannelLastSeen(ch.id, msg.ts); // advance watermark BEFORE the AI wait
    _jmEnqueueJob(ch, msg, doLog, myUserId); // fire-and-forget -- runs outside _pollLock
  }
}


async function pollChannelsOnce(log) {
  const doLog = log || ((msg) => logger.info(msg));

  // BUG FIX (2026-07-22): re-entrancy guard -- see _pollLock declaration
  // above for the full rationale/evidence. Skips silently (same pattern as
  // relay.js's scrapeRelay) rather than throwing, since this is called on
  // an unattended 30s timer -- a thrown error would just spam logs.
  if (_pollLock) {
    doLog('[SlackWatch] Poll already in progress — skipping overlapping call');
    return { repliedCount: 0, escalatedCount: 0, items: [], _skipped: true };
  }
  _pollLock = true;
  // Hard outer deadline: individual AI calls are capped at 20s each, but N channels
  // × M messages can still add up. 90s guarantees the lock always releases within
  // one poll interval even in the worst-case batch. Checked at the start of each
  // channel iteration — coarse but safe.
  const _pollDeadline = Date.now() + 90000;
  try {

  const config = getWatchConfig();
  if (!config.enabled) { doLog('[SlackWatch] Disabled — skipping poll'); return { repliedCount: 0, escalatedCount: 0, items: [] }; }

  const { readMessages, readThreadReplies, sendToChannel, checkLiveAuth, uploadFileToChannel, downloadFileBuffer } = require('./slack_send');
  const { askOrcha } = require('./orcha_ws');
  // PM Alert auto-reply (additive, per-channel pmAlertAutoReply flag). Isolated
  // in its own module so the existing tier logic below is untouched.
  const pmAlert = require('./pm_alert_reply');

  const auth = await checkLiveAuth();
  if (!auth || !auth.authenticated) { doLog('[SlackWatch] Slack not authenticated — skipping poll'); return { repliedCount: 0, escalatedCount: 0, items: [] }; }
  const myUserId = auth.userId || '';

  // Phase 4: partner-channel durable claims, read once per run (default OFF).
  let _claimsOn = false;
  try { _claimsOn = !!_inboundClaim && require('../config/perf-flags').loadComms().channelWatchClaims === true; } catch (_) { _claimsOn = false; }
  // Recover expired 'processing' leases (crash mid-flight), but only rewrite the
  // ledger when one actually exists — no transaction per 10 s poll otherwise.
  if (_claimsOn) {
    try {
      const m = store.load('fasInboundClaims', {}) || {};
      if (Object.values(m).some(e => e && e.status === 'processing' && !(Date.parse(e.leaseUntil) > Date.now()))) _inboundClaim.reconcile();
    } catch (_) {}
  }

  // Phase 4b: speed-up flags, read once per run (any error → all off). Only S4
  // (pmAlertSharedHistory) applies to this engine.
  let _spFlags = null;
  try { _spFlags = require('../config/perf-flags').loadSlackSpeedup(); } catch (_) { _spFlags = null; }
  const _spShared = !!(_spFlags && _spFlags.pmAlertSharedHistory === true);
  const _spRun = _spShared ? _newChSpeedupRun() : null;
  if (_spShared) { try { _chSpStats.flags = _spFlags; _chSpStats.lastRun = _spRun; } catch (_) {} }

  let repliedCount = 0, escalatedCount = 0;
  const newEscalations = [];

  for (const ch of config.channels) {
    if (ch.enabled === false) continue;
    if (Date.now() > _pollDeadline) { doLog('[SlackWatch] Poll deadline reached — stopping channel iteration'); break; }

    // FEATURE (2026-07-25): 'justme' mode -- a channel used ONLY between
    // the signed-in user and this app (no partner, no persona, no
    // escalation queue). Fully separate code path so the existing
    // mentions/occasional logic below is completely untouched for every
    // other channel. See _pollJustMeChannel() for the full design note.
    // PM-ALERT scan (additive): for channels with pmAlertAutoReply on, run a
    // dedicated scan that reads top-level messages AND their thread replies, so
    // a tag inside a thread (how MCS alerts arrive) is actually seen. Runs
    // BEFORE the mode branches and does NOT continue — a normal channel still
    // does its regular replies too. Deduped via slackChannelReplies id.
    const _earlyMode = require('./slack_justme_channel').channelMode(ch, config);
    // Phase 4b S4: the PM scan's roots, shared with this channel's main-loop
    // pass when pmAlertSharedHistory is on (undefined = read roots as today).
    let _sharedRoots;
    // Skip PM-alert scanning on justme (personal) channels like the self-DM —
    // they have many old threads and hammering conversations.replies there just
    // gets rate-limited. PM alerts come from partner/support channels.
    if (ch.pmAlertAutoReply === true && _earlyMode !== 'justme') {
      try {
        if (_spShared) {
          const _pmRoots = await _pollPmAlertChannel(
            ch, myUserId,
            { readMessages, readThreadReplies, sendToChannel, askOrcha, uploadFileToChannel, downloadFileBuffer },
            doLog, { rmOpts: { threadMeta: true } }
          );
          if (Array.isArray(_pmRoots) && _pmRoots.length) _sharedRoots = _pmRoots;
        } else {
          await _pollPmAlertChannel(
            ch, myUserId,
            { readMessages, readThreadReplies, sendToChannel, askOrcha, uploadFileToChannel, downloadFileBuffer },
            doLog
          );
        }
      } catch (e) {
        doLog(`[SlackWatch] ${ch.name}: PM-alert scan error: ${e.message}`);
      }
      // Ready-for-pickup REPLY handling (additive): if we posted a
      // "unit ready — pickup or tow?" message to this channel and the carrier
      // has replied in that thread, interpret pickup-vs-tow and acknowledge.
      // Gated internally on the readyPickupNotices ledger (cheap no-op when
      // there are no pending notices for this channel). Isolated + non-fatal.
      try {
        const readyNotify = require('./ready_pickup_notify');
        await readyNotify.handleReadyReplies(
          ch,
          { readThreadReplies, sendToChannel, askOrcha, myUserId, resolveOperatorEntry: require('./pm_alert_reply').resolveOperatorEntry },
          doLog
        );
      } catch (e) {
        doLog(`[SlackWatch] ${ch.name}: ready-pickup reply scan error: ${e.message}`);
      }
    }

    if (_earlyMode === 'justme') {
      try {
        await _pollJustMeChannel(ch, myUserId, doLog);
      } catch (e) {
        doLog(`[SlackWatch] ${ch.name}: justme poll error: ${e.message}`);
      }
      continue;
    }

    try {
      // Phase 4b S4: reuse the PM scan's root read when it was shared.
      const rootMessages = _sharedRoots ? _sharedRoots : await readMessages(ch.id, 20); // newest-first
      if (_sharedRoots) _spRun.rootReadsShared++;
      if (!rootMessages.length) continue;

      // BUG FIX (2026-07-26): conversations.history (readMessages) never
      // returns thread REPLY messages -- only the channel's top-level
      // timeline. That silently broke TIER 2 below (continuing a reply in
      // a thread the user was previously @mentioned in): the tracked
      // thread exists, but the actual continuation messages never made it
      // into the candidate pool at all. Fix: separately fetch replies for
      // this channel's currently-tracked mention-threads (capped to the
      // 10 most recently tracked, to bound API calls) and merge them in,
      // deduped by ts, before any of the existing filtering/tiering logic
      // runs below -- that logic is otherwise untouched.
      let messages = rootMessages;
      try {
        const trackedThreads = (store.load('slackMentionThreads', {})[ch.id] || []).slice(-10);
        // Phase 4b: S3 (threadReplyReuse) is deferred; tracked mention threads
        // are always fetched fresh, as today. S4 shared roots only add the
        // mixed-snapshot guard around the same fetches.
        if (_sharedRoots) {
          messages = await _s4MergeSharedRoots(ch, rootMessages, trackedThreads, _spRun, { readMessages, readThreadReplies });
        } else if (trackedThreads.length) {
          // NOTE: these readThreadReplies calls are chained on slack_send's
          // _slackChain lane, so they are serialized anyway (no real parallelism).
          const replyBatches = await Promise.all(
            trackedThreads.map(t => readThreadReplies(ch.id, t, 20).catch(() => []))
          );
          const seenTs = new Set(rootMessages.map(m => m.ts));
          const extra = [];
          for (const batch of replyBatches) {
            for (const m of batch) {
              if (!seenTs.has(m.ts)) { seenTs.add(m.ts); extra.push(m); }
            }
          }
          if (extra.length) {
            messages = rootMessages.concat(extra).sort((a, b) => parseFloat(b.ts) - parseFloat(a.ts));
          }
        }
      } catch (e) {
        doLog(`[SlackWatch] ${ch.name}: thread-reply merge failed (non-fatal, falling back to root messages only): ${e.message}`);
      }
      if (!messages.length) continue;

      // ── CONTACT DISCOVERY (decoupled from reply decisions) ──────────────
      // Save every external sender seen in this partner channel BEFORE the
      // first-poll baseline / reply routing / any early continue. A decision
      // not to reply must never prevent contact discovery. Never throws.
      try {
        const _disc = await inbound.discoverSenders(messages, { myUserId, channelId: ch.id, isGroup: true }, {});
        if (_disc.created) doLog(`[SlackWatch] ${ch.name}: discovered ${_disc.created} new contact(s) from ${_disc.discovered} sender(s)`);
      } catch (_e) { doLog(`[SlackWatch] ${ch.name}: discovery pass error (non-fatal): ${_e.message}`); }

      // The operator's own reply in a thread clears "Needs reply" for an auto-reply-off contact (DESIGN 10.6).
      if (_autoReplyOff) _autoReplyOff.noteOwnReplies(messages, { channelId: ch.id, myUserId, mode: 'channel' });

      // FIRST-EVER poll of this channel: baseline only, do not reply to
      // pre-existing history (see file header safety note). Discovery above
      // already ran, so first-seen still saves senders.
      if (!ch.lastSeenTs) {
        _saveChannelLastSeen(ch.id, messages[0].ts);
        doLog(`[SlackWatch] ${ch.name}: first poll — baselined at ts ${messages[0].ts}, no replies sent for existing history`);
        continue;
      }

      // Only messages strictly newer than lastSeenTs, oldest-first for
      // processing order, capped per cycle.
      // FEATURE (2026-07-22): two reply modes, set via config.replyMode:
      //   'mentions'  -- only ever consider messages that explicitly
      //                  @-mention the signed-in user (original, strict
      //                  behavior, still the default).
      //   'occasional' -- also consider OTHER new messages, but each one
      //                  must separately pass the _shouldChimeIn gate
      //                  (see above) before a real reply is drafted. This
      //                  keeps the feature meaningfully "occasional"
      //                  rather than "replies to everything" -- the gate
      //                  defaults to NO on any doubt.
      // Mentions are detected via Slack's raw "<@USERID>" token in
      // msg.text (not display names) -- reliable regardless of where in
      // the message it appears. Messages are kept in strict chronological
      // order (no reordering by priority) so the lastSeenTs watermark
      // below always advances correctly with no risk of silently skipping
      // an unprocessed message.
      const mentionToken = myUserId ? '<@' + myUserId + '>' : null;
      const isMention = (m) => !!(mentionToken && m.text && m.text.includes(mentionToken));

      // FEATURE (2026-07-23): replyMode is now per-channel (ch.replyMode),
      // falling back to the legacy global config.replyMode, then 'mentions'
      // for channels that somehow have neither (shouldn't happen post
      // getWatchConfig's migration, but keep the safe default anyway).
      const chMode = ch.replyMode || config.replyMode || 'mentions';

      const candidateMsgs = messages
        .filter(m => parseFloat(m.ts) > parseFloat(ch.lastSeenTs))
        .filter(m => m.userId && m.userId !== myUserId); // skip our own + system/empty-author messages

      // Both modes now consider every new candidate message (capped per
      // cycle) -- the mention/gate check happens per-message below. This
      // lets 'mentions' mode also catch messages that don't literally
      // @-mention the user but are clearly still meant for them (see
      // _isDirectedAtMe below), without loosening it into 'occasional'.
      const newMsgs = candidateMsgs
        .reverse()
        .slice(0, MAX_MESSAGES_PER_POLL);

      if (!newMsgs.length) continue;

      // Track the earliest message we could NOT genuinely send this cycle
      // (send-blocked / transient send failure). We cap the watermark just
      // below it so those messages are RETRIED next poll instead of being
      // permanently skipped (the channel engine previously advanced the
      // watermark unconditionally even when a send failed). null = all good.
      let _channelRetryFromTs = null;
      const _markChannelRetry = (ts) => { if (_channelRetryFromTs == null || parseFloat(ts) < parseFloat(_channelRetryFromTs)) _channelRetryFromTs = ts; };

      const partnerLog = store.load('slackChannelReplies', []); // hoisted — one disk read for all messages in this channel
      for (const msg of newMsgs) {
        // ── Phase 4: per-message durable-claim state (inert when _claimsOn is false) ──
        let _claimKey = null, _claimState = 'none', _claimDelivered = false, _claimDeliveredTs = null, _claimMarkOk = false, _resumeLegacy = false;
        // Claim-bound send: one claim = at most one Slack post; marks delivered in
        // the same turn Slack confirms a ts. Errors from sendToChannel propagate
        // exactly as today; the real Slack result is always returned.
        const _claimedSend = async (cid, text, thr) => {
          if (_claimDelivered) {
            doLog(`[SlackWatch] claim ${_claimKey} already delivered (${_claimDeliveredTs}) — suppressing second send`);
            return { ts: _claimDeliveredTs, duplicateSuppressed: true };
          }
          const r = await sendToChannel(cid, text, thr);
          if (_claimsOn && _claimKey && r && r.ts) {
            _claimDelivered = true; _claimDeliveredTs = r.ts; // the post happened, whatever the mark does
            try { _inboundClaim.markDelivered(_claimKey, r.ts); _claimMarkOk = true; _claimState = 'delivered'; }
            catch (e) { logger.error(`[SlackWatch] claim markDelivered failed after confirmed send ${r.ts}: ${e.message}`); }
          }
          return r;
        };
        // Flag off: the raw imported function, identity-equal to today.
        const _sendFn = _claimsOn ? _claimedSend : sendToChannel;
        const _NEXT = { markOwnedQueued: 'owned', transferToLegacy: 'legacy', markFailed: 'failed', markDelivered: 'delivered' };
        // Every post-acquire mark goes through here: never throws, never downgrades a confirmed delivery.
        const _mark = (fn, ...args) => {
          if (!_claimsOn || !_claimKey || _claimDelivered) return;
          try { _inboundClaim[fn](_claimKey, ...args); _claimState = _NEXT[fn]; }
          catch (e) { doLog(`[SlackWatch] claim ${fn} error ${msg.ts}: ${e.message} — continuing`); }
        };
        // Retry of the wrapper's delivered mark (bypasses _mark's _claimDelivered short-circuit).
        const _retryDeliveredMark = () => {
          if (!_claimsOn || !_claimKey || !_claimDeliveredTs || _claimMarkOk) return;
          try { _inboundClaim.markDelivered(_claimKey, _claimDeliveredTs); _claimMarkOk = true; _claimState = 'delivered'; }
          catch (e) { logger.error(`[SlackWatch] claim markDelivered retry failed for ${_claimDeliveredTs}: ${e.message}`); }
        };
        // The ONE terminal handler after a confirmed post that FAS did not report
        // as auto-sent (e.g. ai-core converted a post-send throw to letLegacyReply).
        const _finishDelivered = (why) => {
          _retryDeliveredMark();
          repliedCount++;
          _appendReplyLog({ id: ch.id + ':' + msg.ts, channelId: ch.id, channelName: ch.name, ts: msg.ts,
            replyTs: _claimDeliveredTs, question: msg.text, reply: '(FAS reply delivered; post-send error suppressed: ' + why + ')',
            wasMentioned: mentioned, inScope: true, category: null, title: 'FAS autonomous channel reply',
            createdAt: new Date().toISOString(), status: 'fas-autonomous-sent' });
          doLog(`[SlackWatch] ${ch.name}: FAS reply ${_claimDeliveredTs} already delivered for ${msg.ts} — ${why}; legacy and manual review suppressed`);
          _saveChannelLastSeen(ch.id, msg.ts);
        };

        // BUG FIX (2026-07-22): defense-in-depth dedup check, on top of
        // the _pollLock above. Skip if this exact message (channelId+ts)
        // was already logged -- guards against any overlap path the lock
        // doesn't cover (e.g. a second, entirely separate app process
        // alive at the same time, which is exactly what happened during
        // today's freeze incident -- a lock only protects within one
        // process's memory, not across processes sharing the same file
        // store). Loaded once before the loop, not once per message.
        if (partnerLog.some(e => e.id === ch.id + ':' + msg.ts)) {
          doLog(`[SlackWatch] ${ch.name}: message ${msg.ts} already replied to (found in log) — skipping duplicate`);
          continue;
        }

        // NOTE: PM-alert auto-reply is handled up-front by _pollPmAlertChannel
        // (runs at the top of the per-channel loop for pmAlertAutoReply
        // channels). It scans top-level messages AND thread replies, so a tag
        // inside a thread is seen — which the main loop below can't do
        // (conversations.history omits thread replies). It dedups via the same
        // slackChannelReplies id, so anything it already handled is skipped by
        // the guard above and never reaches the normal tiers here.

        // ── Reply routing ────────────────────────────────────────────────
        // Three tiers, evaluated in order — same for both modes:
        //   TIER 1: literal @mention — always reply.
        //   TIER 2: reply in a thread where user was @mentioned — always reply,
        //           even when the original mention has scrolled past the
        //           20-message window (tracked persistently, 7-day TTL).
        //   TIER 3 (occasional): _isDirectedAtMe or _shouldChimeIn gate.
        //   TIER 3 (mentions):   _isDirectedAtMe strict gate only.
        const mentioned = isMention(msg);

        // Slack: thread_ts == ts on root messages; on replies it is the root ts.
        const msgThreadTs = (msg.thread_ts && msg.thread_ts !== msg.ts) ? msg.thread_ts : null;
        const isThreadReplyToMyMention = !mentioned && !!msgThreadTs && _isInMentionThread(ch.id, msgThreadTs);

        // Persist the thread so future replies in it are also Tier 2.
        if (mentioned) _trackMentionThread(ch.id, msg.thread_ts || msg.ts);

        // ── DETERMINISTIC GUARD: addressed to a DIFFERENT specific person ──
        // If the message @-mentions a specific OTHER user (not the signed-in
        // user) and does NOT mention us, it is addressed to that person — do
        // NOT reply on their behalf. This is the fix for the mmfm predictive
        // alerts that tag "*FAS:* <@W017P5T8NHG>" (Melissa): those are directed
        // at her, not us, yet the AI directed-at-me gate was answering YES and
        // committing her to action. A literal mention of someone else is an
        // unambiguous signal the AI gate should never override. We still honor
        // Tier 2 (a reply inside a thread where WE were mentioned).
        const _otherMention = (!mentioned && msg.text) ? (msg.text.match(/<@([A-Z0-9]+)>/) || [])[1] : null;
        if (_otherMention && !mentioned && !isThreadReplyToMyMention) {
          trace({ engine: 'channel', channel: ch.name, sender: msg.userId, ts: msg.ts, text: msg.text,
            decision: 'skipped', reason: 'addressed to a different specific person (not us)',
            mentioned: false, otherMention: _otherMention });
          doLog(`[SlackWatch] ${ch.name}: message ${msg.ts} @-mentions ${_otherMention} (not me) — addressed to them, skipping`);
          continue;
        }

        if (mentioned) {
          // Tier 1: explicit @mention — fall through to draft.
        } else if (isThreadReplyToMyMention) {
          // Tier 2: reply in a thread where I was @mentioned — mandatory.
          doLog(`[SlackWatch] ${ch.name}: reply in thread where I was @mentioned — mandatory reply on ${msg.ts}`);
        } else if (chMode === 'occasional') {
          // Tier 3a (occasional): directed-at-me check first, then chime gate.
          const directedAtMe = await _isDirectedAtMe(msg.text, auth.user, askOrcha);
          if (directedAtMe) {
            doLog(`[SlackWatch] ${ch.name}: not mentioned, but clearly directed at me — replying on ${msg.ts}`);
          } else {
            const shouldChime = await _shouldChimeIn(msg.text, askOrcha);
            if (!shouldChime) {
              trace({ engine: 'channel', channel: ch.name, sender: msg.userId, ts: msg.ts, text: msg.text,
                decision: 'skipped', reason: 'occasional mode — not directed at me and not worth chiming in',
                mentioned: false, directedAtMe: false });
              doLog(`[SlackWatch] ${ch.name}: not mentioned — chose not to chime in on ${msg.ts}`);
              continue;
            }
            doLog(`[SlackWatch] ${ch.name}: not mentioned, but chiming in on ${msg.ts} (gate said relevant)`);
          }
        } else {
          // Tier 3b (mentions/strict): must be unmistakably directed at me.
          const directedAtMe = await _isDirectedAtMe(msg.text, auth.user, askOrcha);
          if (!directedAtMe) {
            trace({ engine: 'channel', channel: ch.name, sender: msg.userId, ts: msg.ts, text: msg.text,
              decision: 'skipped', reason: 'strict mode — AI gate says not clearly directed at me',
              mentioned: false, directedAtMe: false });
            doLog(`[SlackWatch] ${ch.name}: strict mode — not clearly directed at me, skipping ${msg.ts}`);
            continue;
          }
          doLog(`[SlackWatch] ${ch.name}: strict-mode gate says clearly directed at me on ${msg.ts}`);
        }

        // ── DURABLE INBOUND CLAIM (Phase 4, comms.channelWatchClaims) ─────
        // Acquired only once the gates above decided to reply, so skipped
        // messages never create claims. Owner 'digital-fas' mirrors the DM
        // engine (also when FAS is disabled/shadow).
        // Group DMs (mpims) can be both a watched channel and an auto-reply DM.
        // Both engines compute the same claimKey(channelId, ts, threadTs) with
        // owner 'digital-fas', so the first acquirer owns the message and the
        // other skips (already: processing/delivered/owned) — the desired
        // single-responder outcome.
        if (_claimsOn) {
          // Normalized slack_send shape (threadTs); NOT msgThreadTs (always null here).
          const _ct = (msg.threadTs && msg.threadTs !== msg.ts) ? msg.threadTs : null;
          let _acq;
          try { _acq = _inboundClaim.acquire({ channelId: ch.id, ts: msg.ts, threadTs: _ct, owner: 'digital-fas' }); }
          catch (e) {
            logger.warn(`[SlackWatch] claim error ${msg.ts}: ${e.message} — holding`);
            _markChannelRetry(msg.ts);
            continue;
          }
          if (_acq && _acq.ok) {
            _claimKey = _acq.key; _claimState = 'processing';
          } else {
            const _already = _acq && _acq.already;
            if (_already === 'delivered' || _already === 'owned') {
              doLog(`[SlackWatch] ${ch.name}: message ${msg.ts} already ${_already} (durable claim) — skipping`);
              continue;
            }
            const _leaseLive = !!(_acq && _acq.claim && Date.parse(_acq.claim.leaseUntil) > Date.now());
            if (_already === 'legacy' && !_leaseLive) {
              // Crash after a FAS->legacy hand-off: resume as legacy, skip the FAS gate.
              let _acq2;
              try { _acq2 = _inboundClaim.acquire({ channelId: ch.id, ts: msg.ts, threadTs: _ct, owner: 'legacy' }); }
              catch (e) {
                logger.warn(`[SlackWatch] claim error ${msg.ts}: ${e.message} — holding`);
                _markChannelRetry(msg.ts);
                continue;
              }
              if (!(_acq2 && _acq2.ok)) { _markChannelRetry(msg.ts); continue; }
              _claimKey = _acq2.key; _claimState = 'legacy'; _resumeLegacy = true;
              doLog(`[SlackWatch] ${ch.name}: message ${msg.ts} resuming expired legacy claim — FAS gate skipped`);
            } else {
              // Live 'processing' (another process mid-flight) or live 'legacy': hold for retry (bounded by the 2 min lease).
              doLog(`[SlackWatch] ${ch.name}: message ${msg.ts} already ${_already || 'claimed'} (durable claim, live lease) — holding for retry`);
              _markChannelRetry(msg.ts);
              continue;
            }
          }
        }

        // ── PER-CONTACT AUTO-REPLY OFF (DESIGN 10.6) ──────────────────────
        // Only a message that would have been answered gets here (mention / thread / directed-at-me gates and the
        // claim are behind us). Log it for a manual reply, end the claim as terminal silence, advance the
        // watermark. Before the FAS gate and the legacy classify, so no AI call is made.
        if (_autoReplyOff && _autoReplyOff.blocked(msg.userId)) {
          doLog(`[SlackWatch] ${ch.name}: auto-reply is off for this contact — ${msg.ts} left for a manual reply`);
          _appendReplyLog(_autoReplyOff.logEntry({ channelId: ch.id, ts: msg.ts, text: msg.text, senderId: msg.userId }, { channelName: ch.name, wasMentioned: mentioned }));
          _mark('markDelivered', _autoReplyOff.NO_REPLY_MARK);
          inbound.lifecycle({ engine: 'channel', channelId: ch.id, ts: msg.ts, senderId: msg.userId, stage: 'skipped', reason: inbound.REASON.AUTO_REPLY_OFF });
          _saveChannelLastSeen(ch.id, msg.ts);
          continue;
        }

        // Post-acquire body. The try is unconditional so the body is not
        // duplicated; with claims off the catch rethrows untouched (identical to
        // no wrapper). Body intentionally not re-indented to keep the diff small.
        try {

        // ── FAS EXECUTION-ORDER GATE (channel, Part 2) ────────────────────
        // Approval/Autonomous: FAS owns the reply BEFORE the legacy classify
        // AI call (also avoids a duplicate AI call). Disabled/Shadow fall
        // through to the legacy classify+reply below.
        let _fasModeC = 'disabled';
        try { const _c = require('../orcha/fas/config').get(); _fasModeC = (_c && _c.enabled) ? (_c.mode || 'shadow') : 'disabled'; } catch (_) {}
        if (!_resumeLegacy && _fasRunner && (_fasModeC === 'approval' || _fasModeC === 'autonomous')) {
          let _fasOwnedC = true;
          try {
            // Part 8: inject the send path so the runner sends the autonomous
            // channel reply AND commits case memory atomically ONLY after Slack
            // confirms a ts. On delivery failure the runner queues a recoverable
            // review item and commits nothing; the approval flow owns delivery
            // from there (the end-of-channel watermark passes this message).
            // Phase 7: build the runner input through the ONE gateway. A channel
            // is a GROUP surface (audience resolver), and `mentioned` lets the
            // channel-registry decide ingest-vs-reply (spec #46/#64). We thread
            // from the message ts (channel replies open a thread on the message).
            const _chanRaw = { engine: 'channel', conv: { channelId: ch.id, name: ch.name, isGroup: true, isSlackConnect: !!ch.isSlackConnect },
              message: { userId: msg.userId, ts: msg.ts, threadTs: msg.ts, text: msg.text, files: msg.files || [] }, mentioned: !!mentioned };
            const _fr = await _aiInbound(_gateway
              ? _gateway.buildRunnerInput(_chanRaw, {})
              : {
                engine: 'channel', slackId: msg.userId, senderName: ch.name, channelName: ch.name,
                channelId: ch.id, threadTs: msg.ts, ts: msg.ts, text: msg.text,
                files: msg.files || [], isGroup: true, mentioned: !!mentioned,
              }, { sendToChannel: _sendFn });
            // Phase 4: once a post is confirmed for this claim the message is
            // finished, whatever the FAS result says (no legacy second reply).
            if (_claimsOn && _claimDeliveredTs && !(_fr && _fr.outcome === 'auto-sent' && _fr.sent && _fr.sent.ts)) {
              _finishDelivered('outcome ' + ((_fr && _fr.outcome) || 'none'));
              continue;
            }
            if (_fr && _fr.letLegacyReply) {
              _mark('transferToLegacy', 'fas:' + ((_fr && _fr.outcome) || 'letLegacyReply'));
              // Runner asked us to let legacy reply (error-failsafe / ai-failed-
              // shadow). Fall through to the legacy classify+reply below; do NOT
              // mark handled or advance the watermark here.
              _fasOwnedC = false;
              doLog(`[SlackWatch] ${ch.name}: FAS(${_fasModeC}) deferred to legacy (${(_fr && _fr.outcome) || 'letLegacyReply'}) ${msg.ts}`);
            } else if (_fr && _fr.outcome === 'auto-send-failed') {
              // The runner already queued a recoverable approval item: FAS owns delivery.
              _mark('markOwnedQueued');
              // Delivery failed — nothing committed; retry this message later.
              doLog(`[SlackWatch] ${ch.name}: FAS autonomous delivery failed ${msg.ts} — deferring for retry (watermark not advanced)`);
              continue; // skips this message's own watermark save; the end-of-channel watermark still passes it (no retry hold)
            } else if (_fr && _fr.outcome === 'auto-sent' && _fr.sent && _fr.sent.ts) {
              _retryDeliveredMark(); // no-op unless the wrapper's mark failed
              repliedCount++;
              const _txt = (msg.userId ? `<@${msg.userId}> ` : '') + ((_fr.decision && _fr.decision.reply) || '');
              _appendReplyLog({ id: ch.id + ':' + msg.ts, channelId: ch.id, channelName: ch.name, ts: msg.ts,
                replyTs: _fr.sent.ts, question: msg.text, reply: _txt, wasMentioned: mentioned,
                inScope: true, category: null, title: 'FAS autonomous channel reply', createdAt: new Date().toISOString(), status: 'fas-autonomous-sent' });
            } else if (_fr && _fr.outcome === 'no-reply') {
              _mark('markDelivered', 'no-reply:' + ((_fr.decision && _fr.decision.reasonCode) || 'NO_RESPONSE_NEEDED'));
              // FAS decided a human in its role would NOT speak up in this
              // channel message (spec #4/#5/#22/#23) — deliberate silence.
              // Terminal: watermark advances (below), nothing sent, legacy
              // suppressed. This is the "don't behave like a noisy bot" path.
              _appendReplyLog({ id: ch.id + ':' + msg.ts, channelId: ch.id, channelName: ch.name, ts: msg.ts,
                replyTs: null, question: msg.text, reply: '(FAS chose silence: ' + ((_fr.decision && _fr.decision.reasonCode) || 'NO_RESPONSE_NEEDED') + ')',
                wasMentioned: mentioned, inScope: true, category: null, title: 'FAS no-reply', createdAt: new Date().toISOString(), status: 'fas-no-reply' });
              doLog(`[SlackWatch] ${ch.name}: FAS(${_fasModeC}) chose silence for ${msg.ts} (${(_fr.decision && _fr.decision.reasonCode) || 'NO_RESPONSE_NEEDED'}) — legacy suppressed`);
            } else {
              _mark('markOwnedQueued');
              // Queued for approval, manual-review (AI failure), or clarify.
              _appendReplyLog({ id: ch.id + ':' + msg.ts, channelId: ch.id, channelName: ch.name, ts: msg.ts,
                replyTs: null, question: msg.text, reply: '(FAS ' + _fasModeC + ': ' + ((_fr && _fr.outcome) || 'handled') + ')',
                wasMentioned: mentioned, inScope: true, category: null, title: 'FAS ' + _fasModeC, createdAt: new Date().toISOString(), status: 'fas-' + ((_fr && _fr.outcome) || 'handled') });
              doLog(`[SlackWatch] ${ch.name}: FAS(${_fasModeC}) owned ${msg.ts} (${(_fr && _fr.outcome) || 'handled'}) — legacy skipped`);
            }
          } catch (e) {
            // Phase 4: a post already confirmed for this claim -> finished (no manual review, no legacy).
            if (_claimsOn && _claimDeliveredTs) { _finishDelivered('exception ' + e.message); continue; }
            // FAS threw.
            // PHASE 8: when legacy reasoning is RETIRED (default), the legacy
            // partner persona brain must NOT answer even on a FAS failure — a
            // broken AI goes to manual review, not a second competing brain.
            // FAS keeps ownership (watermark advances). Only the rollback switch
            // (retireLegacyReasoning:false) falls back to legacy.
            let _retireC = true;
            try { _retireC = require('../orcha/fas/config').get().retireLegacyReasoning !== false; } catch (_) {}
            if (_retireC) {
              _mark('markOwnedQueued');
              try { const _r = require('../orcha/fas/runner'); if (_r._queueManualReview) _r._queueManualReview({ engine: 'channel', slackId: msg.userId, senderName: ch.name, channelId: ch.id, ts: msg.ts, text: msg.text }, { decision: 'clarify' }, 'FAS runtime error: ' + e.message); } catch (_) {}
              _appendReplyLog({ id: ch.id + ':' + msg.ts, channelId: ch.id, channelName: ch.name, ts: msg.ts,
                replyTs: null, question: msg.text, reply: '(FAS error — manual review; legacy retired)',
                wasMentioned: mentioned, inScope: true, category: 'fas-error', title: 'FAS error — manual review', createdAt: new Date().toISOString(), status: 'fas-error-manual-review' });
              doLog(`[SlackWatch] ${ch.name}: FAS(${_fasModeC}) threw ${msg.ts}: ${e.message} — legacy RETIRED, queued manual review`);
              // _fasOwnedC stays true -> watermark advances, legacy never runs.
            } else {
              _mark('transferToLegacy', 'fas-exception: ' + e.message);
              _fasOwnedC = false;
              doLog(`[SlackWatch] ${ch.name}: FAS(${_fasModeC}) threw ${msg.ts}: ${e.message} — falling back to legacy reply`);
            }
          }
          if (_fasOwnedC) {
            _saveChannelLastSeen(ch.id, msg.ts);
            continue; // FAS owns this channel message
          }
          // else: fall through to legacy reply path (letLegacyReply honored)
        }

        // Expose FAS roster personnel data ONLY to INTERNAL senders (resolved
        // from the Contact Book). Carrier/vendor/unknown senders never get it.
        let _allowRoster = false;
        try {
          const prof = require('../orcha/fas/sender-profiles').resolveSender(msg.userId, msg.userName || '');
          // mcs (the FAS's assistant) is internal — gets roster, full KB, and
          // sensitive site fields (gate code / key location) like internal.
          _allowRoster = !!(prof && (prof.type === 'internal' || prof.type === 'mcs'));
        } catch (_) { _allowRoster = false; }

        const draft = await _classifyAndDraft(msg.text, askOrcha, (ch && ch.operators) || [], _allowRoster);

        // FEATURE (2026-07-22): always tag the person being responded to,
        // prepended at send-time rather than asking the AI to include it
        // -- guarantees correctness/consistency instead of depending on
        // the model remembering to do it. msg.userId is the real sender's
        // Slack user ID, already available from readMessages().
        const taggedReply = (msg.userId ? `<@${msg.userId}> ` : '') + draft.reply;

        trace({ engine: 'channel', channel: ch.name, sender: msg.userId, ts: msg.ts, text: msg.text,
          decision: draft.inScope === false ? 'escalated' : 'replied',
          reason: mentioned ? 'literal @-mention of me' : (isThreadReplyToMyMention ? 'reply in my mention thread' : 'gate: directed at me / chime-in'),
          mentioned: mentioned, aiRaw: draft._raw, reply: draft.reply });
        // DIGITAL FAS SHADOW COMPARISON. Only reached in Disabled/Shadow
        // (Approval/Autonomous handled by the execution-order gate above). In
        // Shadow, record the comparison only — never suppress/replace.
        if (_fasRunner && _fasModeC === 'shadow') {
          try {
            await _aiInbound(_gateway
              ? _gateway.buildRunnerInput(
                  { engine: 'channel', conv: { channelId: ch.id, name: ch.name, isGroup: true, isSlackConnect: !!ch.isSlackConnect },
                    message: { userId: msg.userId, ts: msg.ts, threadTs: msg.ts, text: msg.text, files: msg.files || [] }, mentioned: !!mentioned },
                  { actualReply: draft.reply })
              : {
                engine: 'channel', slackId: msg.userId, senderName: ch.name, channelName: ch.name,
                channelId: ch.id, threadTs: msg.ts, ts: msg.ts, text: msg.text, actualReply: draft.reply,
                files: msg.files || [],
              });
          } catch (_e) { /* shadow comparison must never break the live path */ }
        }

        // Temporary send-block: hold this message for recheck (don't advance).
        if (inbound.isSendBlocked(ch.id)) {
          _mark('markFailed', 'send-blocked');
          doLog(`[SlackWatch] ${ch.name}: send-blocked (temporary) — holding ${msg.ts} for recheck`);
          inbound.lifecycle({ engine: 'channel', channelId: ch.id, ts: msg.ts, senderId: msg.userId, stage: 'blocked', reason: inbound.REASON.SEND_BLOCKED });
          _markChannelRetry(msg.ts);
          continue;
        }
        let replyTs = null;
        let _chSendFailed = false;
        try {
          const sendResult = await _sendFn(ch.id, taggedReply, msg.ts);
          replyTs = sendResult.ts;
          repliedCount++;
          inbound.clearSendBlocked(ch.id);
        } catch (e) {
          const cls = inbound.classifySendError(e);
          _mark('markFailed', 'legacy send failed: ' + cls.kind);
          doLog(`[SlackWatch] ${ch.name}: reply send FAILED (${cls.kind}): ${e.message}`);
          if (cls.kind === 'send-blocked') {
            // Temporary block (was: silently advanced past + never retried).
            inbound.markSendBlocked(ch.id, cls.reason);
            inbound.lifecycle({ engine: 'channel', channelId: ch.id, ts: msg.ts, senderId: msg.userId, stage: 'blocked', reason: inbound.REASON.SEND_BLOCKED });
            _markChannelRetry(msg.ts);
            continue;
          }
          // Retryable (timeout/rate-limit/auth/transient): hold for retry —
          // do NOT log a handled entry, do NOT let the watermark pass it.
          _chSendFailed = true;
          inbound.lifecycle({ engine: 'channel', channelId: ch.id, ts: msg.ts, senderId: msg.userId, stage: 'retry', reason: inbound.REASON.SEND_FAILED_RETRY, detail: cls.kind });
          _markChannelRetry(msg.ts);
          doLog(`[SlackWatch] ${ch.name}: send failed for ${msg.ts} — deferring for retry`);
          continue;
        }

        const entry = {
          id: ch.id + ':' + msg.ts,
          channelId: ch.id,
          channelName: ch.name,
          ts: msg.ts,
          replyTs,
          question: msg.text,
          reply: taggedReply,
          wasMentioned: mentioned,
          wasThreadReply: isThreadReplyToMyMention,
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
          doLog(`[SlackWatch] ${ch.name}: escalated (${draft.category}) — "${draft.title}"`);
        } else {
          doLog(`[SlackWatch] ${ch.name}: answered in-scope question`);
        }

        } catch (e) {
          // Phase 4: claims off (or no claim held) -> rethrow untouched, exactly as today.
          if (!(_claimsOn && _claimKey)) throw e;
          if (_claimDelivered) {
            _retryDeliveredMark();                              // a post happened: stay delivered, never retry the send
          } else if (_claimState === 'processing' || _claimState === 'legacy') {
            _mark('markFailed', 'exception: ' + e.message);     // recoverable: next poll re-acquires immediately, as today
          }                                                     // 'owned' / 'failed': leave as is (never downgrade owned)
          throw e;                                              // per-channel catch logs 'poll error', watermark not saved
        }
      }

      // Advance the watermark to the newest processed message — but if any
      // message was send-blocked / send-failed this cycle, cap it JUST below
      // the earliest such message so those are retried next poll instead of
      // being permanently skipped.
      let _chWatermark = newMsgs[newMsgs.length - 1].ts;
      if (_channelRetryFromTs != null && parseFloat(_channelRetryFromTs) <= parseFloat(_chWatermark)) {
        const _capped = (parseFloat(_channelRetryFromTs) - 0.000001).toFixed(6);
        _chWatermark = (parseFloat(_capped) > parseFloat(ch.lastSeenTs || '0')) ? _capped : (ch.lastSeenTs || _chWatermark);
      }
      _saveChannelLastSeen(ch.id, _chWatermark);
    } catch (e) {
      doLog(`[SlackWatch] ${ch.name}: poll error: ${e.message}`);
    }
  }

  if (_spShared) _chSpFinishRun(_spRun, doLog);
  return { repliedCount, escalatedCount, items: newEscalations };
  } finally {
    _pollLock = false;
  }
}

// Test-only introspection/control -- never used by production code paths.
// Lets the regression suite (tests/slack-justme-queue.test.js) deterministically
// wait for the fire-and-forget AI job queue to drain instead of arbitrary
// sleeps, and shrink the 240s final-safety-boundary timeout so the
// deliberate-hang/abort test doesn't actually take 4 minutes to run.
function _aiQueueIdle() { return !_aiJobRunning && _aiJobQueue.length === 0; }
function _waitForAiQueueIdle(timeoutMs) {
  const limit = timeoutMs || 5000;
  return new Promise((resolve, reject) => {
    const start = Date.now();
    (function poll() {
      if (_aiQueueIdle()) return resolve();
      if (Date.now() - start > limit) return reject(new Error('AI queue did not drain within ' + limit + 'ms'));
      setTimeout(poll, 5);
    })();
  });
}

module.exports = {
  DEFAULT_CHANNELS,
  getWatchConfig,
  saveWatchConfig,
  pollChannelsOnce,
  getReviewQueue,
  getReplyLog,
  updateReviewItem,
  dedupeReplyLog,
  isPollInFlight: () => _pollLock,
  getSpeedupStats,
  __test__: {
    // Phase 4b: clears the S4 speed-up state (_observedMax) and stats.
    resetSpeedup: _resetSpeedup,
    waitForAiQueueIdle: _waitForAiQueueIdle,
    setAiTimeoutMs: (ms) => { JM_AI_TIMEOUT_MS = ms; },
    // Just Me context reader seams (null restores the production default).
    setExtractBudgetMs: (ms) => { _extractBudgetMs = ms || null; },
    setGatherImpl: (fn) => { _gatherImpl = typeof fn === 'function' ? fn : null; },
    enqueueJob: _jmEnqueueJob,
    REPLY_LOG_PLACEHOLDER,
    getAiTimeoutMs: () => JM_AI_TIMEOUT_MS,
    shouldChimeIn: _shouldChimeIn,
    isDirectedAtMe: _isDirectedAtMe,
  },
};
