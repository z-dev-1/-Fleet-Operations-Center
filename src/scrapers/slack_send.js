'use strict';
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { P } = require('../config/paths');
const logger = require('../utils/logger').createLogger('slack_send');

const CONFIG_FILE = P.slackConfig;

function getConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return null;
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

function saveConfig(config) {
  const dir = path.dirname(CONFIG_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}

function isAuthenticated() {
  const config = getConfig();
  return !!(config && config.token && config.allCookieHeader);
}

/**
 * FEATURE (2026-07-16): isAuthenticated() below only checks that a token
 * file exists on disk -- it never confirms the token still actually works.
 * Slack session tokens (xoxc-) can be invalidated (password reset, admin
 * revoke, long inactivity) without the local file changing at all, which
 * would leave the UI showing "connected" indefinitely while every real API
 * call silently fails. checkLiveAuth() calls Slack's own auth.test endpoint
 * to confirm the token is genuinely still valid right now.
 */
async function checkLiveAuth() {
  if (!isAuthenticated()) return { authenticated: false, reason: 'not_configured' };
  try {
    const res = await slackWebApi('auth.test', {});
    if (res && res.ok) {
      // FEATURE (2026-07-21): added userId (res.user_id, the actual Slack
      // ID like U0123456) alongside the existing display-name `user` field
      // -- needed by the Partner Auto-Reply engine to detect and skip its
      // own previous messages when polling channel history (loop
      // prevention). `user` alone isn't reliably comparable to a message's
      // author ID field.
      return { authenticated: true, user: res.user || '', userId: res.user_id || '', team: res.team || '', teamId: res.team_id || '' };
    }
    return { authenticated: false, reason: res && res.error ? res.error : 'unknown' };
  } catch (e) {
    return { authenticated: false, reason: e.message };
  }
}

/**
 * FEATURE (2026-07-16): clears stored Slack credentials so the user can
 * cleanly re-authenticate if a session ever goes stale (see checkLiveAuth
 * above) instead of the token being permanently stuck with no reset path.
 */
function logout() {
  const existing = getConfig() || {};
  saveConfig({ token: '', cookie: '', allCookieHeader: '', defaultRecipient: existing.defaultRecipient || '' });
  return { ok: true };
}

// ── Slack rate-limit handling ───────────────────────────────────────────────
// Slack Web API is rate-limited per method (conversations.replies especially,
// Tier 3 ~50/min, and it 429s HARD under bursts). Previously slackWebApi fired
// every call immediately and ignored HTTP status, so a 429 surfaced as a hard
// "ratelimited" error and thread fetches were dropped. We now:
//   1. SERIALIZE all calls through a single-lane queue with a minimum spacing
//      between requests (so bursts of conversations.replies can't stampede), and
//   2. HONOR the Retry-After header on a 429 (wait, then retry, bounded).
// This is the single chokepoint for every Slack call, so it fixes replies,
// history, and postMessage alike with no call-site changes.
const _SLACK_MIN_INTERVAL_MS = 350;  // ~170 calls/min ceiling, well under bursts
const _SLACK_MAX_RETRIES = 4;
let _slackChain = Promise.resolve();  // serializes requests
let _slackLastAt = 0;

function _slackRawRequest(method, params) {
  const config = getConfig();
  if (!config || !config.token || !config.allCookieHeader) {
    return Promise.reject(new Error('Slack not configured — please sign in first'));
  }
  const p = Object.assign({}, params, { token: config.token });
  const postData = Object.entries(p)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'amazon.enterprise.slack.com',
      path: `/api/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cookie': config.allCookieHeader,
        'Content-Length': Buffer.byteLength(postData)
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        // Surface a 429 with its Retry-After so the caller can back off. Slack
        // sends 429 either as an HTTP status OR as {ok:false,error:'ratelimited'}.
        const retryAfter = parseInt(res.headers['retry-after'], 10);
        if (res.statusCode === 429) {
          return resolve({ __rateLimited: true, retryAfter: isNaN(retryAfter) ? null : retryAfter });
        }
        try {
          const parsed = JSON.parse(data);
          if (parsed && parsed.ok === false && parsed.error === 'ratelimited') {
            return resolve({ __rateLimited: true, retryAfter: isNaN(retryAfter) ? null : retryAfter });
          }
          resolve(parsed);
        } catch (e) {
          reject(new Error(`Slack parse error: ${data.substring(0, 300)}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('Slack API timeout: ' + method));
    });
    req.write(postData);
    req.end();
  });
}

const _sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Test seam (Phase 4b): the raw transport the lane calls. Production always uses
// _slackRawRequest; only tests swap it (fake transport, no network).
let _rawRequest = _slackRawRequest;
function _setRawRequestForTests(fn) { _rawRequest = typeof fn === 'function' ? fn : _slackRawRequest; }

/**
 * Call Slack Web API — serialized + rate-limit aware.
 * Uses full cookie header (all cookies) + xoxc token in body.
 */
// ── Phase 4b S0: lane stats (always on, observation only, never throws) ─────
function _newLaneStats() {
  return { calls: 0, byMethod: {}, queueWaitMsTotal: 0, requestMsTotal: 0, maxQueueDepth: 0, inFlightMax: 0,
    rateLimited: 0, retries: 0, gaveUp: 0, budgetDelays: 0, concurrency: 1, pacing: false,
    _starts: [], _depth: 0, fairness: false, _byOrigin: null, prioritizedWrites: null };
}
let _laneStats = _newLaneStats();
const _STATS_RING = 1000;
function _stat(fn) { try { fn(_laneStats); } catch (_) { /* stats never break a call */ } }
function _statStart(method, waitMs, inFlight) {
  _stat((s) => {
    s.calls++;
    s.byMethod[method] = (s.byMethod[method] || 0) + 1;
    s.queueWaitMsTotal += Math.max(0, waitMs || 0);
    if (inFlight > s.inFlightMax) s.inFlightMax = inFlight;
    s._starts.push({ t: Date.now(), m: method });
    if (s._starts.length > _STATS_RING) s._starts.shift();
  });
}
function getLaneStats() {
  try {
    const s = _laneStats;
    const cutoff = Date.now() - 60000;
    const perMinute = {};
    for (const e of s._starts) if (e.t > cutoff) perMinute[e.m] = (perMinute[e.m] || 0) + 1;
    return { calls: s.calls, byMethod: Object.assign({}, s.byMethod), perMinute,
      queueWaitMsTotal: s.queueWaitMsTotal, requestMsTotal: s.requestMsTotal,
      maxQueueDepth: s.maxQueueDepth, inFlightMax: s.inFlightMax,
      rateLimited: s.rateLimited, retries: s.retries, gaveUp: s.gaveUp, budgetDelays: s.budgetDelays,
      concurrency: s.concurrency, pacing: s.pacing,
      fairness: s.fairness === true,
      byOrigin: s._byOrigin ? JSON.parse(JSON.stringify(s._byOrigin)) : null,
      prioritizedWrites: s.prioritizedWrites };
  } catch (_) { return null; }
}

// ── Phase 4b S5/S6: lane selection, memoized ONCE per process on the first
// call (the lane must never change shape with requests in flight). Default
// (K = 1, pacing off) keeps today's chain below. Any load error → today's lane.
let _laneSel = null;   // { lane: null | createLane(...), fair: null | createFairLane(...) }
function _selectLane() {
  if (_laneSel) return _laneSel;
  let K = 1, pacing = false, fairness = false;
  try {
    const f = require('../config/perf-flags').loadSlackSpeedup();
    K = f.laneConcurrency; pacing = f.laneTierPacing === true || K > 1;
    fairness = f.laneFairness === true;
  } catch (_) { K = 1; pacing = false; fairness = false; }
  _laneSel = { lane: null, fair: null };
  if (K > 1 || pacing) {
    try {
      const { createLane } = require('../slack/web-api-lane');
      _laneSel.lane = createLane({
        concurrency: K, pacing, minIntervalMs: _SLACK_MIN_INTERVAL_MS, maxRetries: _SLACK_MAX_RETRIES,
        request: (m, p) => _rawRequest(m, p), logger,
        hooks: {
          onEnqueue: (depth) => _stat((s) => { if (depth > s.maxQueueDepth) s.maxQueueDepth = depth; }),
          onStart: (m, waitMs, inFlight) => _statStart(m, waitMs, inFlight),
          onSettle: (m, ms) => _stat((s) => { s.requestMsTotal += ms; }),
          onRateLimited: () => _stat((s) => { s.rateLimited++; }),
          onRetry: () => _stat((s) => { s.retries++; }),
          onGiveUp: () => _stat((s) => { s.gaveUp++; }),
          onBudgetDelay: () => _stat((s) => { s.budgetDelays++; }),
        },
      });
      logger.info('[slack] lane concurrency=' + _laneSel.lane.concurrency + ' pacing=' + (_laneSel.lane.pacing ? 'on' : 'off'));
    } catch (_) { _laneSel.lane = null; }
    if (fairness) {
      logger.info('[slack] laneFairness ignored: requires laneConcurrency=1 and laneTierPacing off (have concurrency=' + K + ' pacing=' + (pacing ? 'on' : 'off') + ')');
    }
  } else if (fairness) {
    // Fair lane (comms.speedup.laneFairness): reorders queued calls only; each
    // job runs _fairServe, a verbatim copy of the attempt loop below.
    try {
      const { createFairLane } = require('../slack/fair-lane');
      const { currentOrigin, ORIGINS } = require('../slack/lane-origin');
      const { READ_METHODS } = require('../slack/web-api-lane');
      _laneSel.fair = createFairLane({
        serve: _fairServe, isWrite: (m) => !READ_METHODS.has(m), now: () => Date.now(), logger,
        hooks: {
          onEnqueue: (origin, isWrite, totalDepth) => _stat((s) => {
            const o = s._byOrigin && s._byOrigin[origin];
            if (o) { o.enqueued++; o.queued++; if (o.queued > o.maxQueued) o.maxQueued = o.queued; if (isWrite) o.writes++; }
            if (totalDepth > s.maxQueueDepth) s.maxQueueDepth = totalDepth;
          }),
          onDequeue: (origin, isWrite, overtookReads) => _stat((s) => {
            const o = s._byOrigin && s._byOrigin[origin];
            if (o) { o.served++; o.queued--; }
            if (isWrite && overtookReads) s.prioritizedWrites++;
          }),
        },
      });
      _laneSel.originOf = currentOrigin;
      _stat((s) => {
        s.fairness = true; s.prioritizedWrites = 0; s._byOrigin = {};
        for (const o of ORIGINS) s._byOrigin[o] = { enqueued: 0, served: 0, queued: 0, maxQueued: 0, waitMsTotal: 0, waitMsMax: 0, writes: 0 };
      });
      logger.info('[slack] lane fairness=on (round-robin: ' + ORIGINS.join(',') + '; writes first)');
    } catch (e) {
      _laneSel.fair = null;
      logger.warn('[slack] fair lane unavailable — using default lane: ' + (e && e.message ? e.message : String(e)));
    }
  }
  _stat((s) => { s.concurrency = _laneSel.lane ? _laneSel.lane.concurrency : 1; s.pacing = !!(_laneSel.lane && _laneSel.lane.pacing); });
  return _laneSel;
}

// Fair-lane job server: a VERBATIM copy of slackWebApi's attempt loop below
// (spacing, retries, 429 backoff slept inside the job, stats, log text). The
// only differences: the queue wait uses job.enqAt; the per-origin wait is
// recorded at attempt 0 (the real start); job.started marks the start for the
// lane's depth count. It never touches s._depth, and only _statStart grows
// queueWaitMsTotal. Pinned by tests/slack-lane-fairness.test.js T1.2.
async function _fairServe(job) {
  const method = job.method, params = job.params;
  for (let attempt = 0; attempt <= _SLACK_MAX_RETRIES; attempt++) {
    // enforce minimum spacing since the previous request started
    const wait = _SLACK_MIN_INTERVAL_MS - (Date.now() - _slackLastAt);
    if (wait > 0) await _sleep(wait);
    _slackLastAt = Date.now();

    if (attempt === 0) {
      job.started = true;
      _stat((s) => {
        const o = s._byOrigin && s._byOrigin[job.origin];
        if (o) { const w = Math.max(0, _slackLastAt - job.enqAt); o.waitMsTotal += w; if (w > o.waitMsMax) o.waitMsMax = w; }
      });
    }
    _statStart(method, attempt === 0 ? _slackLastAt - job.enqAt : 0, 1);
    let res;
    try { res = await _rawRequest(method, params); }
    finally { const _ms = Date.now() - _slackLastAt; _stat((s) => { s.requestMsTotal += _ms; }); }
    if (!res || !res.__rateLimited) return res; // normal result
    _stat((s) => { s.rateLimited++; });

    if (attempt === _SLACK_MAX_RETRIES) {
      // Give up gracefully in Slack's own shape so callers handle it as before.
      _stat((s) => { s.gaveUp++; });
      logger.warn('[slack] ' + method + ' rate-limited after ' + (_SLACK_MAX_RETRIES + 1) + ' attempts — giving up');
      return { ok: false, error: 'ratelimited' };
    }
    // Honor Retry-After, else exponential backoff (1s, 2s, 4s, 8s) + jitter.
    const backoff = res.retryAfter != null
      ? (res.retryAfter * 1000 + 250)
      : (Math.pow(2, attempt) * 1000 + Math.floor(Math.random() * 300));
    logger.info('[slack] ' + method + ' 429 — backing off ' + Math.round(backoff) + 'ms (attempt ' + (attempt + 1) + ')');
    _stat((s) => { s.retries++; });
    await _sleep(backoff);
  }
}
// ── end _fairServe

function slackWebApi(method, params = {}) {
  const sel = _selectLane();
  if (sel.lane) return sel.lane.enqueue(method, params);
  if (sel.fair) return sel.fair.enqueue(method, params, sel.originOf());
  const _enqAt = Date.now();
  _stat((s) => { s._depth++; if (s._depth > s.maxQueueDepth) s.maxQueueDepth = s._depth; });
  // Chain onto the shared lane so calls are spaced and a 429 backoff on one
  // call also holds back the next (prevents a thundering herd of replies).
  const run = _slackChain.then(async () => {
    for (let attempt = 0; attempt <= _SLACK_MAX_RETRIES; attempt++) {
      // enforce minimum spacing since the previous request started
      const wait = _SLACK_MIN_INTERVAL_MS - (Date.now() - _slackLastAt);
      if (wait > 0) await _sleep(wait);
      _slackLastAt = Date.now();

      if (attempt === 0) _stat((s) => { s._depth--; });
      _statStart(method, attempt === 0 ? _slackLastAt - _enqAt : 0, 1);
      let res;
      try { res = await _rawRequest(method, params); }
      finally { const _ms = Date.now() - _slackLastAt; _stat((s) => { s.requestMsTotal += _ms; }); }
      if (!res || !res.__rateLimited) return res; // normal result
      _stat((s) => { s.rateLimited++; });

      if (attempt === _SLACK_MAX_RETRIES) {
        // Give up gracefully in Slack's own shape so callers handle it as before.
        _stat((s) => { s.gaveUp++; });
        logger.warn('[slack] ' + method + ' rate-limited after ' + (_SLACK_MAX_RETRIES + 1) + ' attempts — giving up');
        return { ok: false, error: 'ratelimited' };
      }
      // Honor Retry-After, else exponential backoff (1s, 2s, 4s, 8s) + jitter.
      const backoff = res.retryAfter != null
        ? (res.retryAfter * 1000 + 250)
        : (Math.pow(2, attempt) * 1000 + Math.floor(Math.random() * 300));
      logger.info('[slack] ' + method + ' 429 — backing off ' + Math.round(backoff) + 'ms (attempt ' + (attempt + 1) + ')');
      _stat((s) => { s.retries++; });
      await _sleep(backoff);
    }
  });
  // Keep the lane alive even if this call rejects, so one failure doesn't stall
  // every subsequent Slack request.
  _slackChain = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * Find a user by name/alias using enterprise search
 * Returns user ID or null
 */
async function findUser(query) {
  // If email, try lookupByEmail first
  if (query.includes("@") && query.includes(".")) {
    try {
      const emailResult = await slackWebApi("users.lookupByEmail", { email: query });
      if (emailResult.ok && emailResult.user) return emailResult.user.id;
    } catch(e) { /* fall through */ }
  }
  // Enterprise people search
  const result = await slackWebApi("search.modules", { query: query, module: "people", count: "5" });
  if (result.ok && result.items && result.items.length > 0) return result.items[0].id;
  return null;
}

/**
 * FEATURE (2026-07-16): search-based directory lookup for the Slack tab.
 *
 * IMPORTANT -- Amazon's Enterprise Grid Slack workspace hard-blocks bulk
 * conversation listing (conversations.list AND users.conversations both
 * return error: "enterprise_is_restricted" for this token type -- verified
 * live against the real API). This is a deliberate enterprise security
 * policy, not a bug and not a timing/sync issue -- it will never resolve on
 * its own. HOWEVER, individual search.modules lookups (people AND channels)
 * are NOT restricted and work fine -- also verified live. So the Slack tab
 * cannot browse a channel/DM list, but CAN search by name and open a
 * specific known conversation. That's what this function powers.
 *
 * Returns up to `limit` combined people + channel matches for `query`.
 */
async function searchDirectory(query, limit) {
  const lim = String(limit || 5);
  const results = [];
  try {
    const people = await slackWebApi('search.modules', { query, module: 'people', count: lim });
    if (people.ok && people.items) {
      people.items.forEach(p => results.push({
        id: p.id, name: p.name || p.real_name || p.id, type: 'user'
      }));
    }
  } catch (_) { /* one module failing shouldn't block the other */ }
  try {
    const channels = await slackWebApi('search.modules', { query, module: 'channels', count: lim });
    if (channels.ok && channels.items) {
      channels.items.forEach(c => results.push({
        id: c.id, name: c.name || c.id, type: 'channel'
      }));
    }
  } catch (_) { /* one module failing shouldn't block the other */ }
  return results;
}

/**
 * FEATURE (2026-07-16): resolves a directory result ({id, name, type} from
 * searchDirectory above) to an actual open conversation ID. For channels,
 * the search result ID already IS the channel ID. For users, we need to
 * open (or reuse) the DM via conversations.open -- verified working live
 * even though bulk listing is restricted.
 */
async function openConversation(entry) {
  if (!entry || !entry.id) throw new Error('Invalid directory entry');
  if (entry.type === 'channel') return entry.id;
  const dm = await slackWebApi('conversations.open', { users: entry.id });
  if (!dm.ok) throw new Error('conversations.open failed: ' + dm.error);
  return dm.channel.id;
}

/**
 * Send a DM or channel message
 * @param {string} recipient - name, alias, or #channel
 * @param {string} message - message text (supports Slack markdown)
 */
async function sendSlackMessage(recipient, message) {
  let channelId = null;

  // Check if it's a channel reference
  if (recipient.startsWith('#')) {
    const chanName = recipient.replace('#', '');
    const chanResult = await slackWebApi('conversations.list', {
      types: 'public_channel,private_channel',
      limit: '200'
    });
    if (chanResult.ok && chanResult.channels) {
      const match = chanResult.channels.find(c => c.name === chanName);
      if (match) channelId = match.id;
    }
  } else {
    // Search for user by name
    const userId = await findUser(recipient);
    if (userId) {
      const dmResult = await slackWebApi('conversations.open', { users: userId });
      if (dmResult.ok) {
        channelId = dmResult.channel.id;
      }
    }
  }

  if (!channelId) {
    throw new Error(`Could not find recipient: ${recipient}`);
  }

  // Send message
  const result = await slackWebApi('chat.postMessage', {
    channel: channelId,
    text: message
  });

  if (!result.ok) {
    throw new Error(`Slack API error: ${result.error}`);
  }

  logger.info('[Slack] Message sent to', recipient);
  return { ok: true, ts: result.ts };
}

// FEATURE (2026-07-16): sendSlackMessage() below resolves a recipient by
// NAME (fuzzy search.modules / users.lookupByEmail), which is inherently a
// little fragile and is really meant for the free-text "@mention" chat
// flow. Once the UI already has an exact channel/DM ID in hand (from
// getChannels()/readDMs()), re-doing a name search is both wasteful and
// less reliable than just posting directly to the known ID. Used by the
// new Slack tab's reply box.
async function sendToChannel(channelId, message, threadTs, opts) {
  if (!channelId) throw new Error('channelId required');
  // opts (optional 4th arg, Just Me context turns): { unfurl: false } posts with
  // link/media unfurling off so a URL in the text is never fetched by Slack.
  // Absent = today's payload, unfurl on.
  const _unfurl = (opts && opts.unfurl === false) ? 'false' : 'true';
  // FEATURE (2026-07-21): optional threadTs param, backward compatible --
  // existing callers passing only (channelId, message) are unaffected.
  // Added for the Slack Partner Auto-Reply engine (slack_channel_watch.js),
  // which always replies in-thread rather than posting new top-level
  // messages into a partner-facing channel.
  const payload = {
    channel:       channelId,
    text:          message,
    // Unfurl links/media so URLs in AI replies auto-expand in Slack
    unfurl_links:  _unfurl,
    unfurl_media:  _unfurl,
  };
  if (threadTs) payload.thread_ts = threadTs;
  const result = await slackWebApi('chat.postMessage', payload);
  if (!result.ok) throw new Error(`Slack API error: ${result.error}`);
  logger.info('[Slack] Message sent to channel', channelId, threadTs ? '(threaded)' : '');
  return { ok: true, ts: result.ts };
}

// FEATURE (2026-11-17): Block Kit post for the Daily Carrier Briefing. Static
// layout only (xoxc- user token: no interactive components; URL buttons OK).
// `text` is the required notification/accessibility fallback. The transport
// form-encodes every param, so `blocks` is sent as a JSON string. Unfurling is
// always off. sendToChannel's text-only callers are unaffected.
const SLACK_MAX_BLOCKS = 50;
const SLACK_MAX_BLOCKS_JSON = 40000;
async function sendBlocksToChannel(channelId, blocks, text, opts) {
  if (!channelId) throw new Error('channelId required');
  if (!text || !String(text).trim()) throw new Error('fallback text required');
  if (!Array.isArray(blocks) || !blocks.length) throw new Error('blocks must be a non-empty array');
  if (blocks.length > SLACK_MAX_BLOCKS) throw new Error('too many blocks (' + blocks.length + ' > ' + SLACK_MAX_BLOCKS + ')');
  const blocksJson = JSON.stringify(blocks);
  if (blocksJson.length > SLACK_MAX_BLOCKS_JSON) throw new Error('blocks too large (' + blocksJson.length + ' chars)');
  const payload = {
    channel:      channelId,
    text:         String(text),
    blocks:       blocksJson,
    unfurl_links: 'false',
    unfurl_media: 'false',
  };
  if (opts && opts.threadTs) payload.thread_ts = opts.threadTs;
  const result = await slackWebApi('chat.postMessage', payload);
  if (!result.ok) throw new Error(`Slack API error: ${result.error}`);
  logger.info('[Slack] Blocks message sent to channel', channelId, '(' + blocks.length + ' blocks)');
  return { ok: true, ts: result.ts };
}


function slackSaveConfig(data) {
  const existing = getConfig() || {};
  saveConfig({
    token: data.token || existing.token,
    cookie: data.cookie || existing.cookie,
    allCookieHeader: data.allCookieHeader || existing.allCookieHeader || '',
    defaultRecipient: data.defaultRecipient || existing.defaultRecipient || ''
  });
  return { ok: true };
}


// -- S22: Read functions -------------------------------------------------------

/**
 * getChannels(limit) -- list channels the authed user can access
 */
async function getChannels(limit) {
  const lim = String(limit || 100);
  const res = await slackWebApi('conversations.list', {
    types: 'public_channel,private_channel,mpim,im', limit: lim,
    exclude_archived: 'true'
  });
  if (!res.ok) return []; // enterprise restricted
  return (res.channels || []).map(c => ({
    id: c.id, name: c.name || c.id,
    isIm: !!c.is_im, isMpim: !!c.is_mpim,
    unread: c.unread_count || 0
  }));
}

/**
 * readMessages(channelId, limit) -- fetch history for any channel or DM
 */
function _mapMsg(m, channelId, opts) {
  const out = {
    ts:         m.ts,
    userId:     m.user || m.username || '',
    text:       m.text || '',
    threadTs:   m.thread_ts || null,
    replyCount: m.reply_count || 0,
    // Pass through files and attachments so consumers can read shared docs/links
    files:       m.files       || [],
    attachments: m.attachments || [],
    channelId
  };
  // Phase 4b S4 (opt-in only): mixed-snapshot guard input. Without opts the
  // output is exactly today's shape (no latestReply key at all).
  if (opts && opts.threadMeta === true) out.latestReply = typeof m.latest_reply === 'string' ? m.latest_reply : null;
  return out;
}

/**
 * readMessages(channelId, limit, sinceTs?)
 *
 * Default (no sinceTs): returns the newest `limit` messages (unchanged behavior).
 *
 * FIX (2026-09-02): when `sinceTs` is provided, paginate with `oldest`+cursor to
 * fetch EVERY message since the watermark — so a burst of >limit messages
 * between polls can never silently drop the oldest new ones. Bounded by
 * maxPages so a runaway channel can't stall a poll; result is newest-first
 * (same shape as before).
 */
// Phase 4b S4: optional 4th arg `opts` ({ threadMeta: true } adds latestReply to
// each mapped message). The request params are identical with or without it.
async function readMessages(channelId, limit, sinceTs, opts) {
  if (!channelId) throw new Error('channelId required');
  const lim = String(limit || 30);

  if (!sinceTs) {
    const res = await slackWebApi('conversations.history', { channel: channelId, limit: lim, inclusive: 'true' });
    if (!res.ok) throw new Error('conversations.history failed: ' + res.error);
    return (res.messages || []).map(m => _mapMsg(m, channelId, opts));
  }

  // Cursor-paginated fetch of everything strictly after sinceTs.
  const all = [];
  let cursor = null;
  const maxPages = 5; // up to ~5*limit messages caught per poll — bounded
  for (let page = 0; page < maxPages; page++) {
    const params = { channel: channelId, limit: lim, oldest: String(sinceTs), inclusive: 'false' };
    if (cursor) params.cursor = cursor;
    const res = await slackWebApi('conversations.history', params);
    if (!res.ok) throw new Error('conversations.history failed: ' + res.error);
    (res.messages || []).forEach(m => all.push(_mapMsg(m, channelId, opts)));
    cursor = res.response_metadata && res.response_metadata.next_cursor;
    if (!cursor || !res.has_more) break;
  }
  // conversations.history returns newest-first per page; keep that ordering.
  all.sort((a, b) => parseFloat(b.ts) - parseFloat(a.ts));
  return all;
}

/**
 * FIX (2026-07-26): conversations.history (readMessages above) only returns
 * a channel's TOP-LEVEL message timeline -- actual thread reply messages
 * (thread_ts differs from their own ts) are excluded entirely. That means
 * the mention-thread continuation logic in slack_channel_watch.js
 * (_isInMentionThread) was fully implemented but effectively dead: the
 * reply messages it needs to see never showed up in readMessages()'s
 * output in the first place. This calls conversations.replies to fetch the
 * actual reply messages for a given thread, in the same result shape as
 * readMessages() so callers can merge the two lists interchangeably.
 */
async function readThreadReplies(channelId, threadTs, limit) {
  if (!channelId) throw new Error('channelId required');
  if (!threadTs) throw new Error('threadTs required');
  const lim = String(limit || 20);
  const res = await slackWebApi('conversations.replies', {
    channel: channelId, ts: threadTs, limit: lim
  });
  if (!res.ok) throw new Error('conversations.replies failed: ' + res.error);
  return (res.messages || []).map(m => ({
    ts:         m.ts,
    userId:     m.user || m.username || '',
    text:       m.text || '',
    threadTs:   m.thread_ts || null,
    replyCount: m.reply_count || 0,
    files:       m.files       || [],
    attachments: m.attachments || [],
    channelId
  }));
}

/**
 * FEATURE (2026-07-16): cache of channelId -> display name for DM senders,
 * to avoid re-resolving conversations.info + users.info on every 30s poll
 * for the same conversation. See readDMs() below for the full rewrite
 * rationale (two bugs found: dead API call + shape mismatch).
 */
const _dmUserNameCache = new Map();

// FEATURE (2026-07-25): generic userId -> display name cache/resolver, used
// both by 1:1 DM name resolution below and, for GROUP DMs, to build a
// human-readable "Alice, Bob, Carol" name from multiple member IDs. Kept
// separate from _dmUserNameCache, which caches by *channelId* not userId.
const _userInfoCache = new Map();

async function resolveUserName(userId) {
  if (!userId) return null;
  if (_userInfoCache.has(userId)) return _userInfoCache.get(userId);
  try {
    const u = await slackWebApi('users.info', { user: userId });
    const name = (u.ok && u.user) ? (u.user.real_name || u.user.name || userId) : userId;
    _userInfoCache.set(userId, name);
    return name;
  } catch (_) {
    return userId;
  }
}

// FEATURE (Phase 5): full Slack profile fetch for identity enrichment. Calls
// users.info and returns the useful, ACTUALLY-AVAILABLE workspace profile
// fields (spec #8). Captures source provenance; invents nothing. Returns null
// on any failure (the caller falls back to the existing Contact Book record).
// NOTE: deliberately a SEPARATE function from resolveUserName (which only needs
// a display name + caches aggressively) so enrichment can run on its own TTL.
async function fetchUserProfile(userId, opts) {
  const r = await fetchUserProfileDetailed(userId, opts);
  return r.ok ? r.profile : null;
}

// Contact Book redesign (DESIGN 12.2): the visible workspace custom fields worth keeping.
const _CUSTOM_FIELD_ALLOW = new Set(['title', 'department', 'role', 'city', 'time zone', 'what i do', 'start date']);
const _PHONE_RE = /^[0-9+().\-\s]{1,30}$/;
// A validated https URL string (<= 500 chars) or '' (photo URLs are untrusted input).
function _cleanPhotoUrl(v) {
  if (typeof v !== 'string' || v.length === 0 || v.length > 500) return '';
  try { return new URL(v).protocol === 'https:' ? v : ''; } catch (_) { return ''; }
}

/**
 * fetchUserProfileDetailed(userId, opts) -> {ok:true, profile} | {ok:false, error}
 * Same single users.info call as before. `error` is 'user_not_found' / 'account_inactive' (Slack's own
 * answer) or 'transport' for anything else, so callers can tell a gone person from a failed request.
 * opts.schema: optional {[fieldId]: label} from team-cache to label custom fields.
 */
async function fetchUserProfileDetailed(userId, opts) {
  if (!userId) return { ok: false, error: 'userId required' };
  let u;
  try { u = await slackWebApi('users.info', { user: userId }); }
  catch (_) { return { ok: false, error: 'transport' }; }
  if (!u || !u.ok || !u.user) {
    const code = u && typeof u.error === 'string' ? u.error : '';
    return { ok: false, error: (code === 'user_not_found' || code === 'account_inactive') ? code : 'transport' };
  }
  const user = u.user;
  const p = user.profile || {};
  const schema = opts && opts.schema && typeof opts.schema === 'object' ? opts.schema : {};
  // Custom profile fields (users.profile.fields) come back keyed by field id; label them through the cached
  // team.profile.get schema, keep only the allow-listed labels, clamp values. Never fabricated.
  const customFields = {};
  try {
    const fields = p.fields && typeof p.fields === 'object' ? p.fields : {};
    for (const k of Object.keys(fields)) {
      const f = fields[k];
      if (!f || f.value == null || !String(f.value).trim()) continue;
      const label = String(f.label || schema[k] || '').trim();
      if (!_CUSTOM_FIELD_ALLOW.has(label.toLowerCase())) continue;
      customFields[label] = String(f.value).slice(0, 200);
    }
  } catch (_) { /* fields optional */ }
  const rawPhone = typeof p.phone === 'string' ? p.phone.trim() : '';
  const profile = {
    slackId: user.id || userId,
    realName: p.real_name || user.real_name || '',
    displayName: p.display_name || user.name || '',
    email: p.email || '',
    emailDomain: (p.email && p.email.includes('@')) ? p.email.split('@')[1].toLowerCase() : '',
    title: p.title || '',
    phone: p.phone || '',
    timezone: user.tz || '',
    timezoneLabel: user.tz_label || '',
    statusText: p.status_text || '',
    imageUrl: p.image_192 || p.image_72 || '',
    team: user.team_id || '',
    isAdmin: !!user.is_admin,
    isOwner: !!user.is_owner,
    isBot: !!user.is_bot,
    isAppUser: !!user.is_app_user,
    isRestricted: !!user.is_restricted,          // single-channel/multi-channel guest
    isUltraRestricted: !!user.is_ultra_restricted,
    deleted: !!user.deleted,                      // deactivated account
    isStranger: !!user.is_stranger,
    isEnterpriseUser: !!user.is_enterprise_user,
    photoUrls: { p72: _cleanPhotoUrl(p.image_72), p192: _cleanPhotoUrl(p.image_192) },
    slackPhone: _PHONE_RE.test(rawPhone) ? rawPhone : '',
    customFields,
    retrievedAt: new Date().toISOString(),
    source: 'slack.users.info',
  };
  return { ok: true, profile };
}

/**
 * fetchTeamInfo(teamId) -> {ok:true, team:{id,name,domain}} | {ok:false, error}
 * One team.info call (through the lane). The response is validated before use.
 */
async function fetchTeamInfo(teamId) {
  if (typeof teamId !== 'string' || !/^[A-Z0-9]{1,32}$/.test(teamId)) return { ok: false, error: 'teamId invalid' };
  let r;
  try { r = await slackWebApi('team.info', { team: teamId }); }
  catch (_) { return { ok: false, error: 'transport' }; }
  const t = r && r.ok && r.team;
  if (!t || typeof t.name !== 'string' || !t.name.trim() || t.name.length > 120) {
    return { ok: false, error: (r && typeof r.error === 'string' && r.error) || 'bad_response' };
  }
  const domain = typeof t.domain === 'string' && t.domain.length <= 80 ? t.domain : '';
  return { ok: true, team: { id: teamId, name: t.name.trim(), domain } };
}

/**
 * fetchTeamProfileSchema() -> {ok:true, fields:[{id,label}]} | {ok:false, error}
 * One team.profile.get call: the visible workspace custom fields, used to label users.info fields.
 */
async function fetchTeamProfileSchema() {
  let r;
  try { r = await slackWebApi('team.profile.get', {}); }
  catch (_) { return { ok: false, error: 'transport' }; }
  const list = r && r.ok && r.profile && r.profile.fields;
  if (!Array.isArray(list)) return { ok: false, error: (r && typeof r.error === 'string' && r.error) || 'bad_response' };
  const fields = list.filter(f => f && typeof f.id === 'string' && typeof f.label === 'string' && f.id.length <= 40 && f.label.length <= 80)
    .map(f => ({ id: f.id, label: f.label })).slice(0, 100);
  return { ok: true, fields };
}

// Own userId (Z), fetched lazily via auth.test and cached for the process
// lifetime -- needed to exclude Z from the joined member-name list when
// resolving a GROUP DM's display name (see below), without every caller
// having to look it up and pass it in explicitly.
let _myUserId = null;
async function _getMyUserId() {
  if (_myUserId) return _myUserId;
  try {
    const auth = await checkLiveAuth();
    if (auth && auth.authenticated && auth.userId) _myUserId = auth.userId;
  } catch (_) { /* best-effort -- group name just falls back to including Z if this fails */ }
  return _myUserId;
}

// FEATURE (2026-07-25): now handles GROUP DMs (Slack "mpim" conversations,
// 3+ people) in addition to 1:1 DMs. A 1:1 DM's conversations.info response
// has a single 'user' field; a group DM has none -- instead it has
// 'is_mpim: true' and requires a separate conversations.members call to
// get the participant list, each of which is then resolved and joined into
// e.g. "Alice Smith, Bob Lee" for display (Z's own name is excluded).
async function _resolveDmSenderName(channelId, myUserId) {
  if (_dmUserNameCache.has(channelId)) return _dmUserNameCache.get(channelId);
  try {
    const info = await slackWebApi('conversations.info', { channel: channelId });
    if (!info.ok || !info.channel) return null;

    let name = null;
    if (info.channel.user) {
      // 1:1 DM -- single named counterpart.
      name = await resolveUserName(info.channel.user);
    } else if (info.channel.is_mpim) {
      // Group DM -- resolve every member's name, excluding Z.
      const self = myUserId || await _getMyUserId();
      const mem = await slackWebApi('conversations.members', { channel: channelId });
      const memberIds = (mem.ok && mem.members) ? mem.members : [];
      const others = memberIds.filter(id => id !== self);
      const names = await Promise.all(others.map(id => resolveUserName(id)));
      name = names.filter(Boolean).join(', ') || info.channel.name || null;
    }
    if (!name) return null;
    _dmUserNameCache.set(channelId, name);
    return name;
  } catch (_) {
    return null;
  }
}

// Tracks message ts values already surfaced to the caller, so the same
// unread DM doesn't re-notify on every subsequent poll (see readDMs below
// for why this is needed instead of calling conversations.mark, which
// would change the user's real Slack read-state as a side effect).
const _dmNotifiedTs = new Set();

/**
 * readDMs(limit) -- fetch NEW unread DM messages across all direct messages.
 *
 * REWRITTEN 2026-07-16 (two bugs found and fixed):
 *
 * BUG 1 -- dead on arrival: the original implementation called
 * conversations.list({types:'im'}), which Amazon's Enterprise Grid Slack
 * workspace blocks outright (error: enterprise_is_restricted -- verified
 * live against the real API with an authenticated session). This threw on
 * every single call since this feature existed; every caller wraps it in
 * try/catch and swallows the error silently, so DM polling has been
 * silently non-functional the entire time -- not a sync/timing issue.
 *
 * BUG 2 -- shape mismatch, independent of bug 1: the original return shape
 * was [{ channelId, userId, unread, messages: [...] }] (per-conversation,
 * nested history). The only consumer, orcha-fab.js's _startSlackPoll(),
 * reads msg.ts / msg.text / msg.user directly off each top-level array
 * item. Those fields never existed at that nesting level, so even if bug 1
 * didn't exist, every entry's msg.ts would be undefined, _lastDmTs would
 * never advance past its initial null, and no notification would have
 * ever correctly fired.
 *
 * FIX: client.counts is NOT subject to the same restriction (verified
 * live) and returns every DM channel ID plus an accurate has_unreads flag
 * -- the same endpoint the real Slack client uses on boot, not subject to
 * the "listing conversations" restriction. Used to find which DMs actually
 * have new messages, then fetch history only for those. Returns a FLAT
 * array of message objects matching what the consumer actually reads:
 * { ts, text, user, channelId }.
 */
/**
 * listOpenDMs() -- FEATURE (2026-07-23): returns ALL open DM conversations
 * (not just ones with Slack's has_unreads flag, unlike readDMs() above).
 * Needed by the DM Auto-Reply engine (slack_dm_autoreply.js), which -- like
 * the Partner Auto-Reply channel engine -- tracks its OWN persisted
 * lastSeenTs per conversation and must check every DM thread on every poll,
 * not just ones Slack currently considers unread (a thread can have a new
 * message we have not replied to yet even after Slack's own unread flag is
 * cleared by e.g. the user glancing at the Chat tab poller). Deliberately
 * independent of readDMs()'s _dmNotifiedTs set above -- that set exists to
 * avoid duplicate desktop-notification spam for the manual-reply Chat tab
 * poller, and sharing it here would cause the two pollers to silently steal
 * each other's notifications.
 */
// FEATURE (2026-07-25): now also returns GROUP DMs (Slack's "mpim" list,
// alongside the existing "ims" 1:1 list) -- previously this only pulled
// counts.ims, so the DM Auto-Reply engine (slack_dm_autoreply.js) never
// even saw group DM threads, let alone replied in them. Each result now
// carries isGroup so callers can tell the two apart (e.g. for reply-context
// / persona prompting -- a group thread needs different handling than a
// 1:1, since replies are visible to everyone in the group).
// Phase 4b S1 (dmPeerCache): IM id -> counterpart user id. An IM's two members
// never change, so a cached peer gives the same isSelf as a fresh
// conversations.info. In memory only, capped, oldest insertion evicted first.
const _IM_PEER_CACHE_MAX = 5000;
const _imPeerCache = new Map();
function _imPeerSet(id, peer) {
  _imPeerCache.delete(id);
  _imPeerCache.set(id, peer);
  while (_imPeerCache.size > _IM_PEER_CACHE_MAX) _imPeerCache.delete(_imPeerCache.keys().next().value);
}

// Phase 4b: optional 3rd arg `opts` (absent = today's behavior exactly):
//   opts.peerCache === true  -> reuse the cached IM counterpart for isSelf (S1)
//   opts.withLatest === true -> each result also carries latestTs (client.counts
//                               `latest` when it is a string, else null) (S2)
//   opts.stats               -> { peerHits, peerMisses } counters to increment
async function listOpenDMs(limit, myUserId, opts) {
  const _peerCache = !!(opts && opts.peerCache === true);
  const _pstats = opts && opts.stats && typeof opts.stats === 'object' ? opts.stats : null;
  // Ceiling raised 100 -> 500 (2026-09) so "scan every open DM" is possible:
  // client.counts returns the full DM/mpim list in one shot (no cursor), so we
  // only need to not truncate. The caller still bounds work per cycle.
  const lim = Math.min(Number(limit) || 40, 500);
  const counts = await slackWebApi('client.counts', {});
  if (!counts.ok) throw new Error('client.counts failed: ' + counts.error);
  // Carry activity signals so we can PRIORITIZE which DMs to poll when there
  // are more than `lim`. Previously we sliced the raw API order and any DM
  // beyond position `lim` was never polled — an active conversation could
  // silently fall off and never get a reply. Sort unread-first, then by most
  // recent activity, so the DMs most likely to need a reply are always kept.
  const _ts = (c) => parseFloat(c.latest || c.updated || 0) || 0;
  const ims   = (counts.ims   || []).map(c => ({ id: c.id, isGroup: false, unread: !!c.has_unreads, ts: _ts(c), latest: c.latest }));
  const mpims = (counts.mpims || []).map(c => ({ id: c.id, isGroup: true,  unread: !!c.has_unreads, ts: _ts(c), latest: c.latest }));
  const all = ims.concat(mpims)
    .sort((a, b) => (Number(b.unread) - Number(a.unread)) || (b.ts - a.ts))
    .slice(0, lim);
  // Parallel name resolution — resolve all conversations.info calls at once
  // instead of sequentially. With 40 DMs, sequential calls at 8s timeout each
  // could take 40×8s=320s; parallel reduces that to max(one call) ≈ 8s.
  // Resolve each DM's display name AND detect the SELF-DM (the 1:1 IM with
  // yourself — conversations.info.channel.user === my own user id). The caller
  // treats the self-DM specially (lets you feed yourself links/attachments for
  // the agent to research), so we surface an isSelf flag here.
  const self = myUserId || await _getMyUserId();
  const resolved = await Promise.all(
    all.map(async (c) => {
      let name = null, isSelf = false;
      try {
        if (!c.isGroup) {
          let peer;
          if (_peerCache && _imPeerCache.has(c.id)) {
            peer = _imPeerCache.get(c.id);
            if (_pstats) _pstats.peerHits = (_pstats.peerHits || 0) + 1;
          } else {
            if (_peerCache && _pstats) _pstats.peerMisses = (_pstats.peerMisses || 0) + 1;
            const info = await slackWebApi('conversations.info', { channel: c.id });
            peer = info && info.ok && info.channel ? info.channel.user : null;
            if (_peerCache && info && info.ok && info.channel && typeof info.channel.user === 'string') _imPeerSet(c.id, info.channel.user);
          }
          if (peer && self && peer === self) isSelf = true;
        }
      } catch (_) {}
      try { name = await _resolveDmSenderName(c.id, myUserId); } catch (_) { name = null; }
      if (isSelf && (!name || name === c.id)) name = 'You (self)';
      return { name, isSelf };
    })
  );
  const _withLatest = !!(opts && opts.withLatest === true);
  return all.map((c, i) => {
    const r = { channelId: c.id, name: resolved[i].name || c.id, isGroup: c.isGroup, unread: c.unread, isSelf: resolved[i].isSelf };
    if (_withLatest) r.latestTs = typeof c.latest === 'string' ? c.latest : null;
    return r;
  });
}

async function readDMs(limit) {
  const lim = Math.min(Number(limit) || 20, 39);
  const counts = await slackWebApi('client.counts', {});
  if (!counts.ok) throw new Error('client.counts failed: ' + counts.error);
  // FEATURE (2026-07-25): include group DMs (mpims), not just 1:1 (ims) --
  // same gap as listOpenDMs() had. Without this, an unread message in a
  // group DM never surfaced a Chat tab notification at all.
  const unread = (counts.ims || []).concat(counts.mpims || [])
    .filter(im => im.has_unreads).slice(0, lim);

  const results = [];
  for (const im of unread) {
    try {
      const hist = await readMessages(im.id, 3);
      if (!hist.length) continue;
      const latest = hist[0]; // conversations.history returns newest-first
      const key = im.id + ':' + latest.ts;
      if (_dmNotifiedTs.has(key)) continue;
      _dmNotifiedTs.add(key);
      const senderName = await _resolveDmSenderName(im.id);
      results.push({
        ts: latest.ts,
        text: latest.text,
        user: senderName || latest.userId || 'Slack',
        channelId: im.id
      });
    } catch (_) { /* one DM failing shouldn't block the others */ }
  }
  return results;
}

/**
 * findChannelByName(name) -- resolve #channel-name to channel ID
 */
async function findChannelByName(name) {
  const clean = name.replace(/^#/, '').trim().toLowerCase();
  const channels = await getChannels(200);
  const match = channels.find(c => c.name.toLowerCase() === clean);
  return match ? match.id : null;
}

/**
 * FEATURE (2026-07-22): verifies a Slack channel ID for the Partner
 * Auto-Reply channel-add-by-ID flow (see slack_channel_watch.js /
 * Settings -> Partner Auto-Reply). conversations.list and
 * users.conversations are both hard-blocked on this Enterprise Grid
 * workspace (enterprise_is_restricted, confirmed live) -- no real "browse
 * all my channels" is possible. conversations.info is NOT restricted
 * (confirmed live) and returns an accurate is_member flag, so ID entry +
 * a membership check here is the safe, correct alternative: it prevents
 * silently watching a channel the user was never actually a member of.
 */
async function checkChannelMembership(channelId) {
  if (!channelId || typeof channelId !== 'string') throw new Error('channelId required');
  const res = await slackWebApi('conversations.info', { channel: channelId.trim() });
  if (!res.ok) return { ok: false, error: res.error || 'lookup failed' };
  return {
    ok: true,
    isMember: !!(res.channel && res.channel.is_member),
    name: (res.channel && res.channel.name) || channelId,
    isPrivate: !!(res.channel && res.channel.is_private),
  };
}

/**
 * Auto-reply engine (S22)
 * rules: [{ keyword, response, delayMs, enabled }]
 * processAutoReplies(messages, rules) -- check messages against rules, send replies
 */
const _autoReplySent = new Set();

async function processAutoReplies(messages, rules) {
  if (!rules || !rules.length || !messages || !messages.length) return [];
  const activeRules = rules.filter(r => r.enabled !== false && r.keyword && r.response);
  const sent = [];
  for (const msg of messages) {
    const key = msg.channelId + ':' + msg.ts;
    if (_autoReplySent.has(key)) continue;
    const text = (msg.text || '').toLowerCase();
    for (const rule of activeRules) {
      if (!text.includes(rule.keyword.toLowerCase())) continue;
      _autoReplySent.add(key);
      const delay = rule.delayMs || 0;
      setTimeout(async () => {
        try {
          await slackWebApi('chat.postMessage', {
            channel: msg.channelId,
            text: rule.response,
            thread_ts: msg.ts
          });
          logger.info('[Slack auto-reply] sent: ' + key);
        } catch (e) { logger.warn('[Slack auto-reply] failed: ' + e.message); }
      }, delay);
      sent.push({ key, rule: rule.keyword, delay });
      break;
    }
  }
  return sent;
}

/**
 * FEATURE (2026-07-28): downloadFileContent(file) — fetches the plaintext
 * body of a file shared in a Slack DM so the auto-reply AI can read and
 * respond to its content.
 *
 * Supported: text/*, application/json, *csv*, *markdown*, *log*
 * Unsupported (images, PDFs, binaries): returns null — caller skips gracefully.
 *
 * Auth: uses the stored xoxc token as a Bearer header against
 * url_private (the Slack CDN URL for the file). This is the correct
 * auth method for xoxc-type user tokens on Enterprise Grid.
 *
 * Returns: { name, mimetype, content } or null.
 */
async function downloadFileContent(file) {
  if (!file) return null;

  const mime = (file.mimetype || '').toLowerCase();
  const name = (file.name    || '').toLowerCase();
  const isReadable =
    mime.startsWith('text/') ||
    mime.includes('json')    ||
    mime.includes('csv')     ||
    mime.includes('markdown')  ||
    name.endsWith('.txt')    ||
    name.endsWith('.md')     ||
    name.endsWith('.csv')    ||
    name.endsWith('.json')   ||
    name.endsWith('.log');

  // FIX (2026-10): previously returned null for ANY non-text file (PDF, image,
  // xlsx, docx), so the AI never saw vendor estimates / photos / spreadsheets —
  // the "struggles with attachments" gap. Slack ITSELF indexes many documents
  // and exposes extracted text on the file object WITHOUT a download:
  //   - file.plain_text        (full extracted text, e.g. PDFs Slack has OCR'd)
  //   - file.preview_plain_text / file.preview (first-page/preview text)
  //   - file.preview_highlight (HTML preview — strip tags as a last resort)
  // Use that for non-text files so the AI can read the content. We also call
  // files.info when the shared payload lacks the preview (history/replies often
  // omit it). Images still can't be OCR'd here, but we surface title/alt text.
  if (!isReadable) {
    let f = file;
    const hasPreview = f.plain_text || f.preview_plain_text || f.preview;
    if (!hasPreview && f.id) {
      try {
        const info = await slackWebApi('files.info', { file: f.id });
        if (info && info.ok && info.file) f = info.file;
      } catch (_) { /* best effort */ }
    }
    const extracted = f.plain_text || f.preview_plain_text || f.preview ||
      (f.preview_highlight ? String(f.preview_highlight).replace(/<[^>]+>/g, '') : '') ||
      // image: no text to read, but give the AI the alt/title so it's not blind
      (mime.startsWith('image/') ? (f.alt_txt || f.title || '') : '');
    if (extracted && String(extracted).trim()) {
      return { name: file.name, mimetype: mime, content: String(extracted).slice(0, 32768) };
    }
    return null; // genuinely nothing readable (e.g. a photo with no caption)
  }
  if (!file.url_private) return null;

  const config = getConfig();
  if (!config || !config.token) return null;

  return new Promise((resolve) => {
    const urlObj = new URL(file.url_private);
    const options = {
      hostname: urlObj.hostname,
      path:     urlObj.pathname + urlObj.search,
      method:   'GET',
      headers:  { Authorization: 'Bearer ' + config.token },
    };
    const req = https.request(options, (res) => {
      // Follow one redirect (Slack CDN sometimes redirects)
      if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location) {
        const redir = new URL(res.headers.location);
        const rOpts = {
          hostname: redir.hostname,
          path:     redir.pathname + redir.search,
          method:   'GET',
          headers:  { Authorization: 'Bearer ' + config.token },
        };
        const rReq = https.request(rOpts, (rRes) => {
          let data = '';
          rRes.on('data', c => { if (data.length < 32768) data += c; }); // 32KB cap
          rRes.on('end', () => resolve({ name: file.name, mimetype: mime, content: data }));
        });
        rReq.on('error', () => resolve(null));
        rReq.setTimeout(8000, () => { rReq.destroy(); resolve(null); });
        rReq.end();
        return;
      }
      let data = '';
      res.on('data', c => { if (data.length < 32768) data += c; }); // 32KB cap
      res.on('end', () => resolve({ name: file.name, mimetype: mime, content: data }));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(8000, () => { req.destroy(); resolve(null); });
    req.end();
  });
}

// ── Download a shared file's RAW BYTES (any type) ─────────────────────────────
// FEATURE (2026-10): downloadFileContent above only handles readable TEXT (for
// the AI to read). For the PM-alert carrier fan-out we need the raw bytes of
// the attached document (often a PDF/xlsx) so we can RE-UPLOAD it to the
// carrier channel. Same Bearer-token auth against url_private, follows one
// redirect, but collects a Buffer with no text cap. Returns
// { name, mimetype, buffer } or null.
async function downloadFileBuffer(file) {
  if (!file || !file.url_private) return null;
  const config = getConfig();
  if (!config || !config.token) return null;

  const fetchTo = (urlStr, cb, redirectsLeft) => {
    const u = new URL(urlStr);
    const req = https.request({
      hostname: u.hostname,
      path:     u.pathname + u.search,
      method:   'GET',
      headers:  { Authorization: 'Bearer ' + config.token },
    }, (res) => {
      if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        return fetchTo(res.headers.location, cb, redirectsLeft - 1);
      }
      if (res.statusCode !== 200) { res.resume(); return cb(null); }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => { total += c.length; if (total <= 25 * 1024 * 1024) chunks.push(c); }); // 25MB cap
      res.on('end', () => cb(Buffer.concat(chunks)));
    });
    req.on('error', () => cb(null));
    req.setTimeout(20000, () => { req.destroy(); cb(null); });
    req.end();
  };

  return new Promise((resolve) => {
    fetchTo(file.url_private, (buf) => {
      if (!buf || !buf.length) return resolve(null);
      resolve({ name: file.name || 'attachment', mimetype: file.mimetype || 'application/octet-stream', buffer: buf });
    }, 2);
  });
}

// ── Just Me context reader: file metadata + bounded download ──────────────────
// getFileInfo(fileId) -> { ok:true, file } | { ok:false, error:<slack error code> }.
// Shared message payloads often omit url_private / previews; files.info fills them in.
async function getFileInfo(fileId) {
  try {
    const r = await slackWebApi('files.info', { file: fileId });
    if (r && r.ok && r.file) return { ok: true, file: r.file };
    return { ok: false, error: String((r && r.error) || 'unknown').slice(0, 64) };
  } catch (_) {
    return { ok: false, error: 'request failed' };
  }
}

// Hosts that may receive Slack credentials (dot-boundary match) and hosts a
// redirect may be followed to WITHOUT any credentials. slack-imgs.com (an open
// image proxy) is never followed and never authorized.
const SLACK_AUTH_HOSTS = ['slack.com'];
const SLACK_FOLLOW_HOSTS = [...SLACK_AUTH_HOSTS, 'slack-edge.com', 'slack-files.com'];
function _slackHostIn(host, list) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  return list.some((s) => h === s || h.endsWith('.' + s));
}
const _BOUNDED_MAX_REDIRECTS = 3;
const _BOUNDED_DEFAULT_MAX = 25 * 1024 * 1024;
const _BOUNDED_DEFAULT_TIMEOUT = 20000;
const _FILE_ID_RE = /^F[A-Z0-9]+$/;

// downloadFileBounded(file, { maxBytes, timeoutMs, signal, https })
//   -> { ok:true, buffer, mimetype, name } | { ok:false, reason }. Never throws.
// Attempt 1 sends Authorization: Bearer <token> only; on 401/403 or an HTML
// sign-in page for a non-HTML file, attempt 2 adds the Cookie header (the same
// one the Web API lane sends). Credentials go only to SLACK_AUTH_HOSTS, never
// to other followed hosts. Never truncates; over-size is a failure. Logs the
// file id, size, status and attempt number only (never URL, token or cookie).
async function downloadFileBounded(file, opts) {
  opts = opts || {};
  const httpsImpl = opts.https || https;
  const maxBytes = (typeof opts.maxBytes === 'number' && opts.maxBytes > 0) ? opts.maxBytes : _BOUNDED_DEFAULT_MAX;
  const timeoutMs = (typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0) ? opts.timeoutMs : _BOUNDED_DEFAULT_TIMEOUT;
  const signal = opts.signal || null;
  const fid = (file && typeof file.id === 'string' && _FILE_ID_RE.test(file.id)) ? file.id : '?';
  const logRes = (status, size, attempt) => {
    try { logger.info('[Slack] bounded download id=' + fid + ' status=' + status + ' size=' + size + ' attempt=' + attempt); } catch (_) {}
  };
  try {
    if (!file) return { ok: false, reason: 'no file' };
    const raw = file.url_private_download || file.url_private;
    let startUrl;
    try { startUrl = new URL(String(raw || '')); } catch (_) { return { ok: false, reason: 'not a Slack file URL' }; }
    if (startUrl.protocol !== 'https:' || !_slackHostIn(startUrl.hostname, SLACK_AUTH_HOSTS)) {
      return { ok: false, reason: 'not a Slack file URL' };
    }
    const config = getConfig();
    if (!config || !config.token) return { ok: false, reason: 'Slack not configured' };
    if (signal && signal.aborted) return { ok: false, reason: 'aborted' };

    const fileMime = String(file.mimetype || '').toLowerCase();
    const fileIsHtml = fileMime.includes('html');

    // One attempt: follow up to 3 re-checked redirects, stream with a hard cap.
    const attemptOnce = (withCookie) => new Promise((resolve) => {
      let settled = false;
      let active = null;
      let timer = null;
      let onAbort = null;
      const done = (r) => {
        if (settled) return; settled = true;
        if (timer) clearTimeout(timer);
        if (signal && onAbort) { try { signal.removeEventListener('abort', onAbort); } catch (_) {} }
        resolve(r);
      };
      const killActive = () => { try { if (active) active.destroy(); } catch (_) {} };
      timer = setTimeout(() => { killActive(); done({ fail: 'timeout' }); }, timeoutMs);
      if (signal) {
        onAbort = () => { killActive(); done({ fail: 'aborted' }); };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const hop = (urlStr, left) => {
        if (settled) return;
        let u;
        try { u = new URL(urlStr); } catch (_) { return done({ fail: 'bad redirect' }); }
        const authHost = _slackHostIn(u.hostname, SLACK_AUTH_HOSTS);
        if (u.protocol !== 'https:' || (!authHost && !_slackHostIn(u.hostname, SLACK_FOLLOW_HOSTS))) {
          return done({ fail: 'redirected off Slack' });
        }
        const headers = {};
        if (authHost) {
          headers.Authorization = 'Bearer ' + config.token;
          if (withCookie && config.allCookieHeader) headers.Cookie = config.allCookieHeader;
        }
        let req;
        try {
          req = httpsImpl.request({ hostname: u.hostname, path: u.pathname + u.search, method: 'GET', headers }, (res) => {
            const status = res.statusCode;
            const loc = res.headers && res.headers.location;
            if ([301, 302, 303, 307, 308].includes(status) && loc) {
              try { res.resume(); } catch (_) {}
              if (left <= 0) return done({ fail: 'too many redirects' });
              let next;
              try { next = new URL(loc, u).toString(); } catch (_) { return done({ fail: 'bad redirect' }); }
              return hop(next, left - 1);
            }
            const ctype = String((res.headers && res.headers['content-type']) || '').toLowerCase();
            const clen = parseInt(res.headers && res.headers['content-length'], 10);
            if (status !== 200) { try { res.resume(); } catch (_) {} return done({ status }); }
            if (!fileIsHtml && ctype.includes('text/html')) { killActive(); return done({ status, signin: true }); }
            if (Number.isFinite(clen) && clen > maxBytes) { killActive(); return done({ status, tooLarge: true }); }
            const chunks = [];
            let total = 0;
            res.on('data', (c) => {
              if (settled) return;
              total += c.length;
              if (total > maxBytes) { killActive(); return done({ status, tooLarge: true }); }
              chunks.push(c);
            });
            res.on('end', () => done({ status, buffer: Buffer.concat(chunks) }));
            res.on('error', () => done({ fail: 'stream error' }));
          });
        } catch (_) { return done({ fail: 'request failed' }); }
        active = req;
        req.on('error', () => done({ fail: 'network error' }));
        try { req.setTimeout(timeoutMs, () => { killActive(); done({ fail: 'timeout' }); }); } catch (_) {}
        req.end();
      };
      hop(startUrl.toString(), _BOUNDED_MAX_REDIRECTS);
    });

    const hasCookie = !!config.allCookieHeader;
    let last = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const r = await attemptOnce(attempt === 2);
      last = r;
      logRes(r.status != null ? r.status : (r.fail || '?'), r.buffer ? r.buffer.length : 0, attempt);
      if (r.fail) return { ok: false, reason: r.fail };
      if (r.tooLarge) return { ok: false, reason: 'too-large' };
      if (r.buffer) return { ok: true, buffer: r.buffer, mimetype: file.mimetype || 'application/octet-stream', name: file.name || 'attachment' };
      const needsAuth = r.signin || r.status === 401 || r.status === 403;
      if (needsAuth && attempt === 1 && hasCookie) continue;
      if (needsAuth) return { ok: false, reason: 'Slack file download needs re-auth' };
      return { ok: false, reason: 'HTTP ' + r.status };
    }
    return { ok: false, reason: last && last.status != null ? 'HTTP ' + last.status : 'download failed' };
  } catch (_) {
    return { ok: false, reason: 'download failed' };
  }
}

// ── Upload a file to a channel (Slack external upload flow) ───────────────────
// FEATURE (2026-10): posts a FILE (with an optional message) to a channel, used
// by the PM-alert carrier fan-out to attach the alert document. Slack's modern
// flow is 3 steps:
//   1. files.getUploadURLExternal  -> { upload_url, file_id }
//   2. HTTP POST the raw bytes to upload_url
//   3. files.completeUploadExternal(files=[{id}], channel_id, initial_comment)
// Enterprise xoxc tokens may or may not permit this; callers should treat a
// thrown error / {ok:false} as "upload not available" and fall back to a
// text-only post. Returns { ok, fileId? } or throws.
async function uploadFileToChannel(channelId, opts) {
  if (!channelId) throw new Error('channelId required');
  opts = opts || {};
  const buffer = opts.buffer;
  if (!buffer || !buffer.length) throw new Error('file buffer required');
  const filename = opts.filename || 'attachment';
  const title = opts.title || filename;
  const initialComment = opts.initialComment || '';

  // Step 1: get an upload URL.
  const step1 = await slackWebApi('files.getUploadURLExternal', {
    filename: filename,
    length: String(buffer.length),
  });
  if (!step1 || !step1.ok || !step1.upload_url || !step1.file_id) {
    throw new Error('getUploadURLExternal failed: ' + ((step1 && step1.error) || 'unknown'));
  }

  // Step 2: POST the raw bytes to the returned upload URL.
  await new Promise((resolve, reject) => {
    const u = new URL(step1.upload_url);
    const req = https.request({
      hostname: u.hostname,
      path:     u.pathname + u.search,
      method:   'POST',
      headers:  { 'Content-Type': 'application/octet-stream', 'Content-Length': buffer.length },
    }, (res) => {
      res.resume();
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error('upload POST status ' + res.statusCode));
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => { req.destroy(); reject(new Error('upload POST timeout')); });
    req.write(buffer);
    req.end();
  });

  // Step 3: complete the upload, attaching it to the channel.
  const completeParams = {
    files: JSON.stringify([{ id: step1.file_id, title: title }]),
    channel_id: channelId,
  };
  if (initialComment) completeParams.initial_comment = initialComment;
  const step3 = await slackWebApi('files.completeUploadExternal', completeParams);
  if (!step3 || !step3.ok) {
    throw new Error('completeUploadExternal failed: ' + ((step3 && step3.error) || 'unknown'));
  }
  return { ok: true, fileId: step1.file_id };
}

// Invisible sentinel the app prefixes onto any reply it posts into the SELF-DM,
// so the next poll can recognize + skip its OWN replies there (otherwise a
// self-DM reply — authored by your own user id — would be re-processed forever).
// Zero-width characters: invisible in the Slack client, stable across fetches.
const SELF_REPLY_MARKER = '\u200B\u2060'; // ZWSP + WORD JOINER

// Test-only: reset only the lane (selection, stats, chain, spacing clock); the
// name/peer caches are left alone, like the engines' __test__.resetSpeedup.
function _resetSpeedupForTests() {
  _laneSel = null;
  _laneStats = _newLaneStats();
  _slackChain = Promise.resolve();
  _slackLastAt = 0;
}
// Test-only: reset lane state (the name caches are deliberately NOT reset --
// resetting them would change today's call list).
function _resetForTests() {
  _slackChain = Promise.resolve();
  _slackLastAt = 0;
  _myUserId = null;
  _laneStats = _newLaneStats();
  _laneSel = null;
  _imPeerCache.clear();
}

module.exports = { isAuthenticated, checkLiveAuth, logout, sendSlackMessage, sendToChannel, sendBlocksToChannel, slackSaveConfig, getConfig, getChannels, readMessages, readThreadReplies, readDMs, listOpenDMs, findChannelByName, processAutoReplies, searchDirectory, openConversation, checkChannelMembership, resolveUserName, fetchUserProfile, fetchUserProfileDetailed, fetchTeamInfo, fetchTeamProfileSchema, downloadFileContent, downloadFileBuffer, getFileInfo, downloadFileBounded, uploadFileToChannel, SELF_REPLY_MARKER, getLaneStats, _setRawRequestForTests, _resetForTests };
// Test-only handles (never used by src/): slackWebApi is otherwise module-private.
module.exports.__test__ = { resetSpeedup: _resetSpeedupForTests, slackWebApi };
