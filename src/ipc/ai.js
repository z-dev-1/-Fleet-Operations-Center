/**
 * ipc/ai.js - AI features IPC handlers
 * ai:suggest, ai:ask, ai:chat
 * orcha:get-config, orcha:save-config, orcha:test, orcha:status, orcha:mwinit, orcha:refresh-creds
 * daily-notes:open-windows, daily-notes:run, daily-notes:get-log
 *
 * V-C: session path uses P.aapCache (cross-platform) instead of hardcoded AppData\Roaming path.
 *
 * Stage 3 hardening (2026-06-28):
 *   - Issue #8  MED: daily-notes:run caps batch size (MAX_DAILY_NOTES_BATCH = 100) and
 *                    validates each unit has equipmentId before dispatch.
 *   - Issue #13 LOW: ai:chat indicates which path was used (chat vs fallback) in response.
 *   - Issue #15 LOW: ai:ask + ai:suggest cap prompt/unit payload size.
 *   - All handlers migrated to handle() wrapper.
 */

const { BrowserWindow, screen: eScreen, session: eSession } = require('electron');
const store  = require('../store');
const { P }  = require('../config/paths');
const logger = require('../utils/logger')('ipc:ai');
const fs     = require('fs');
const { handle, requireString, requireStringMax, requireArrayMax } = require('./_safe');
const { ConfigError } = require('../utils/errors');
const { fleetChatAsk } = require('../ai/fleet-chat-route');
const { verifyOptsFor, rendererVerifyKind } = require('../orcha/verify');

// Module-scope handle to the app ctx (set in registerAIHandlers). Lets the
// standalone processOrchaAction() — which has no ctx of its own — reach the
// real runners (ctx.runFullSync) so the Slack SYNC/SP_PUSH/DBR intents can
// actually EXECUTE instead of just echoing a status string. Null until the
// AI handlers register (always true before any Slack message is processed).
let _appCtx = null;

// ── AI Core observability wrapper (spec §9/§4 migration) ────────────────────
// Phase 4: route UI/Fleet-Chat/DBR/WBR AI surfaces THROUGH AI Core for a
// standardized operational trace + task-aware routing classification, WITHOUT
// changing the underlying reasoning path (the relay cascade still answers).
// Best-effort: tracing never breaks a surface. Low-level non-AI helpers are
// deliberately NOT wrapped.
let _aiTrace; try { _aiTrace = require('../ai/trace'); } catch (_) { _aiTrace = null; }
let _aiRouter; try { _aiRouter = require('../ai/router'); } catch (_) { _aiRouter = null; }
async function _withAiCore(source, message, fn) {
  if (!_aiTrace) return fn();
  let routing = null;
  try { if (_aiRouter) routing = _aiRouter.route({ source, message }); } catch (_) {}
  const tr = _aiTrace.start({
    source,
    taskType: routing && routing.task ? routing.task.taskType : null,
    lane: routing && routing.recommendation ? routing.recommendation.lane : null,
  });
  if (routing && routing.recommendation) { try { tr.setModel(routing.recommendation.modelHint, routing.recommendation.lane); } catch (_) {} }
  try {
    const res = await fn(tr);
    tr.setValidation(true, false).setOutcome('answer').finish({ outcome: 'answer' });
    return res;
  } catch (e) {
    tr.setError(e).setOutcome('error').finish({ outcome: 'error' });
    throw e;
  }
}

// -- Phase 3: IPC rate limiter for expensive AI operations --
// Prevents renderer from flooding AI backends (Bedrock $$, Orcha WS) with
// concurrent requests. Simple per-channel concurrency cap: excess calls queue
// and resolve in order. No external dependency.
// PRIORITY (2026-10-28): opts.priority === 'high' (user-clicked actions like
// WR AI Fill) queues AHEAD of normal background calls, behind other high ones.
// limit.stats() exposes { active, queued } for the UI's "queued" indicator.
function _createLimiter(maxConcurrent) {
  let active = 0;
  const queue = []; // [{ run, high }]
  function limit(fn, opts) {
    const high = !!(opts && opts.priority === 'high');
    return new Promise((resolve, reject) => {
      const run = () => {
        active++;
        fn().then(resolve, reject).finally(() => {
          active--;
          if (queue.length > 0) queue.shift().run();
        });
      };
      if (active < maxConcurrent) run();
      else if (high) {
        const at = queue.findIndex((q) => !q.high);
        queue.splice(at === -1 ? queue.length : at, 0, { run, high });
      } else queue.push({ run, high });
    });
  }
  limit.stats = () => ({ active, queued: queue.length, queuedHigh: queue.filter((q) => q.high).length });
  return limit;
}
const _aiAskLimit  = _createLimiter(1);  // max 1 concurrent ai:ask
const _aiChatLimit = _createLimiter(1);  // max 1 concurrent ai:chat

// ai:ask low bypass (Phase 3, ai.gateway.priorities only): a batch 'low' call
// must never hold the single ai:ask limiter slot while it sits reservation-
// blocked in relay's gate, or a user-clicked 'high' WR AI Fill would wait behind
// it. Flag off (and every non-low call): the limiter path exactly as before.
function _gwPrioritiesOn() {
  try {
    const relay = require('../orcha/relay');
    const q = relay.queueStats ? relay.queueStats() : null;
    return !!(q && q.flags && q.flags.priorities);
  } catch (_) { return false; }
}
function _dispatchAiAsk(run, priority, deps = {}) {
  const limiter = deps.limiter || _aiAskLimit;
  const gwPrio = (typeof deps.gwPriorities === 'boolean') ? deps.gwPriorities : _gwPrioritiesOn();
  return (priority === 'low' && gwPrio) ? run() : limiter(run, { priority });
}

// -- Issue #15 / #8: size caps --
// NOTE: the Long Dwell AI-fill prompt injects the full FAS knowledge base
// (~32K chars on its own) PLUS the ownership rubric, per-unit source context,
// and the 7-field format spec — so the old 32000 cap rejected EVERY long-dwell
// AI-fill call ("prompt exceeds maximum length"). Raised to 64000 to fit the
// KB + rubric + context with headroom, while still bounding runaway prompts.
const MAX_PROMPT_LEN       = 64000;   // characters — ai:ask, ai:chat
const MAX_DAILY_NOTES_BATCH = 100;   // units    — daily-notes:run
const MAX_SUGGEST_KEYS      = 100;   // keys on unit object for ai:suggest (raised S28: enriched units have ~71 keys)


// 📊 DBR — Fleet Health (dbr.fleetData, default ON): the DBR answer source for Just Me / FAB.
// Returns the read-only model getter when the flag is on, else null (legacy QuickSight path).
function _fleetHealthFn() {
  try {
    if (require('../config/perf-flags').loadFleetDbr().enabled !== true) return null;
    return () => require('./fleet-dbr').currentModel();
  } catch (_) { return null; }
}

// Convert common Markdown to Slack's mrkdwn so replies render correctly in Slack
// (Slack bold is *single asterisk*, not **double**). Safe on plain text.
function _toSlackFormat(s) {
  if (!s) return s;
  return String(s)
    .replace(/\*\*([^*]+)\*\*/g, '*$1*')   // **bold** -> *bold*
    .replace(/^\s*#{1,6}\s*/gm, '');        // strip markdown headers
}

// Salvage the reply text when the AI returned a JSON object whose literal
// newlines made JSON.parse fail (long multi-line summaries do this). Pulls the
// value of the "reply" field out of the raw text so we never post the raw
// {"reply":"...","actions":[]} wrapper to Slack/chat.
function _salvageReply(raw) {
  if (!raw) return raw;
  // Only act if it looks like our action-JSON wrapper.
  const m = raw.match(/"reply"\s*:\s*"([\s\S]*?)"\s*,\s*"actions"\s*:/);
  if (m && m[1]) {
    // Unescape the standard JSON string escapes the model did emit.
    return m[1]
      .replace(/\\n/g, '\n').replace(/\\t/g, '\t')
      .replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return raw;
}

// -- Site / unit email report builder --
// Returns plain-text (not HTML) so the body renders correctly in OWA/mailto.
// Called from the EMAIL action handler when userMsg references a site or unit.
function _buildEmailReport(userMsg, rows, notesStore, allowedOperators) {
  const today = new Date().toLocaleDateString('en-US', { weekday:'short', month:'short', day:'numeric', year:'numeric' });

  // Per-operator data scoping: when the recipient (contact/channel) is tagged with
  // operators, hard-filter rows to those operators BEFORE any matching below.
  // Empty/undefined = unscoped (full fleet) — original behavior unchanged.
  if (Array.isArray(allowedOperators) && allowedOperators.length) {
    const _allow = allowedOperators.map(function(o){ return String(o||'').toUpperCase().trim(); }).filter(Boolean);
    if (_allow.length) {
      rows = (rows || []).filter(function(r){ return _allow.indexOf((r.operator||'').toUpperCase()) !== -1; });
    }
  }

  // Match against actual known sites/operators from the data — not a fixed regex.
  // This catches all-letter operator codes (AGNLI, TUZR, etc.) that the old
  // /[A-Z]{2,4}\d{2,3}/ pattern silently skipped.
  const msgUpper    = userMsg.toUpperCase();
  const knownSites  = [...new Set(rows.map(function(r){ return (r.domicileSite||'').toUpperCase(); }).filter(Boolean))];
  const knownOps    = [...new Set(rows.map(function(r){ return (r.operator||'').toUpperCase(); }).filter(Boolean))];
  const siteCode    = knownSites.find(function(s){ return s.length > 2 && msgUpper.includes(s); }) || null;
  const opCode      = !siteCode ? (knownOps.find(function(o){ return o.length > 2 && msgUpper.includes(o); }) || null) : null;
  const unitMatch   = userMsg.match(/\b([A-Za-z]?\d{5,8})\b/);
  const unitId      = unitMatch ? unitMatch[1].toUpperCase() : null;

  let targetRows = [];
  if (siteCode) {
    targetRows = rows.filter(function(r) {
      return (r.domicileSite||'').toUpperCase() === siteCode;
    });
  } else if (opCode) {
    targetRows = rows.filter(function(r) {
      return (r.operator||'').toUpperCase() === opCode;
    });
  } else if (unitId) {
    const r = rows.find(function(r){ return r.equipmentId === unitId; });
    if (r) targetRows = [r];
  }
  if (!targetRows.length) return null;

  const label   = siteCode || opCode || unitId;
  const total   = targetRows.length;
  const unavail = targetRows.filter(function(r){ return (r.lifecycleState||'').toLowerCase().includes('unavail'); });
  const avail   = targetRows.filter(function(r){ return !(r.lifecycleState||'').toLowerCase().includes('unavail'); });
  const uptakeRate = total ? Math.round((avail.length / total) * 100) : 0;

  const lines = [];
  lines.push('Fleet Report — ' + label);
  lines.push('Generated: ' + today);
  lines.push('');
  lines.push('SITE SUMMARY');
  lines.push('  Uptake Rate : ' + uptakeRate + '%');
  lines.push('  Total Units : ' + total);
  lines.push('  Available   : ' + avail.length);
  lines.push('  Unavailable : ' + unavail.length);

  if (unavail.length) {
    lines.push('');
    lines.push('UNAVAILABLE UNITS (' + unavail.length + ')');
    lines.push(('-').repeat(80));
    unavail.forEach(function(r) {
      const ns       = notesStore[r.equipmentId] || {};
      const timeline = (r.repairTimeline || ns.timeline || ns.notes || '').trim();
      const recentTl = timeline
        ? timeline.split('\n').slice(-5).join('\n          ')
        : 'No notes on file';
      lines.push('');
      lines.push('Unit     : ' + r.equipmentId + (r.assetType ? '  (' + r.assetType + ')' : ''));
      lines.push('Status   : ' + (r.lifecycleReason || r.lifecycleState || ''));
      lines.push('Vendor   : ' + (r.vendor || 'N/A'));
      lines.push('Down     : ' + (r.workDuration || 'unknown'));
      if (r.etc || r.pmBDue)
        lines.push('ETC/PM   : ' + (r.etc || r.pmBDue || ''));
      if (r.issueDetails || ns.issueSummary)
        lines.push('Issue    : ' + (r.issueDetails || ns.issueSummary || '').substring(0, 200));
      lines.push('Notes    : ' + recentTl);
      if (r.riskScore != null || r.riskLabel)
        lines.push('Uptake Risk : ' + (r.riskScore != null ? r.riskScore : 'N/A') + (r.riskLabel ? ' (' + r.riskLabel + ')' : ''));
    });
  }

  if (avail.length) {
    lines.push('');
    lines.push('AVAILABLE UNITS (' + avail.length + ')');
    lines.push(('-').repeat(80));
    avail.forEach(function(r) {
      lines.push('  ' + r.equipmentId + '  ' + (r.lifecycleState||'') + '  ' + (r.vendor||'') + (r.riskLabel ? '  Risk:' + r.riskLabel + (r.riskScore != null ? '(' + r.riskScore + ')' : '') : ''));
    });
  }

  // Uptake (fleet.uptake.com) predictive-maintenance insights — full detail,
  // not just risk score, so the AI has real diagnostic content to work with.
  const withInsights = targetRows.filter(function(r){ return Array.isArray(r.insightsList) && r.insightsList.length; });
  if (withInsights.length) {
    lines.push('');
    lines.push('UPTAKE INSIGHTS (fleet.uptake.com)');
    lines.push(('-').repeat(80));
    withInsights.forEach(function(r) {
      lines.push('');
      lines.push('Unit     : ' + r.equipmentId + (r.riskLabel ? '  Risk: ' + r.riskLabel + (r.riskScore != null ? ' (' + r.riskScore + ')' : '') : ''));
      if (r.vin) lines.push('VIN      : ' + r.vin);
      r.insightsList.forEach(function(ins) {
        lines.push('  - ' + (ins.title || 'Insight') + (ins.subsystem ? ' [' + ins.subsystem + ']' : '') + (ins.stillActive === false ? ' (resolved)' : ' (active)'));
        if (ins.guidance) lines.push('    Guidance : ' + String(ins.guidance).substring(0, 200));
        if (ins.summary)  lines.push('    Summary  : ' + String(ins.summary).substring(0, 200));
        if (ins.firstSeen || ins.lastSeen) lines.push('    Seen     : ' + (ins.firstSeen || '?') + ' \u2192 ' + (ins.lastSeen || '?'));
      });
    });
  } else if (targetRows.some(function(r){ return r.uptakeSynced; })) {
    lines.push('');
    lines.push('UPTAKE INSIGHTS: none flagged for this fleet segment.');
  }

  lines.push('');
  lines.push('---');
  lines.push('Sent from Fleet Operations Center');
  return lines.join('\n');
}

// -- Unified Orcha action handler (used by bubble + main + phone companion) --
// Builds the full fleet-context prompt (per-unit detail, contacts, memory,
// reminders), calls the AI, parses {reply, actions:[...]}, executes safe
// actions immediately, and returns pendingConfirm items for anything that
// sends externally (Slack/email) -- those require an explicit confirm step
// via confirmSend() below, regardless of caller (FAB button click or phone
// text reply).
// Simple deterministic fleet-count/status questions are answered directly
// from already-loaded rows/unavail data below, with NO AI call at all --
// requirement being: normal simple unit requests should bypass the AI
// cascade entirely rather than pay a 90-240s round trip for something a
// straight array filter/length can answer instantly and exactly.
function _tryFastPathAnswer(userMsg, rows, unavail) {
  const msg = (userMsg || '').trim().toLowerCase();
  // Anything with an action verb or a specific unit/site reference still
  // needs the full AI cascade -- only bare counting/status questions here.
  if (/\b(send|email|slack|remind|schedule|note|timeline|pin|unpin|move|create|draft)\b/.test(msg)) return null;
  if (/[A-Za-z]?\d{5,8}/.test(msg)) return null; // looks like a specific unit id

  const total = rows.length;
  if (!total) return null; // no fleet data loaded -- let the AI explain that itself

  if (/how many.*(unavailable|down|out of service)/.test(msg) || /^(unavailable|down)\s*count\??$/.test(msg)) {
    return unavail.length + ' of ' + total + ' units are currently unavailable.';
  }
  if (/how many.*\bavailable\b/.test(msg) && !/unavailable/.test(msg)) {
    return (total - unavail.length) + ' of ' + total + ' units are currently available.';
  }
  if (/how many (total )?(units|vehicles|trucks)\b/.test(msg)) {
    return 'There are ' + total + ' total units in the fleet.';
  }
  if (/uptake rate/.test(msg)) {
    const rate = Math.round(((total - unavail.length) / total) * 100);
    return 'Current uptake rate is ' + rate + '% (' + (total - unavail.length) + ' of ' + total + ' units available).';
  }
  return null;
}

// opts.signal    — optional AbortSignal threaded into relay.ask(); lets a
//                  caller (e.g. Slack Just Me's per-message job) cancel a
//                  hung AI call and clean up without waiting for the 240s
//                  outer safety timeout.
// opts.requestId — optional caller-supplied id for correlated logging.
// opts.untrustedContext — Just Me context reader (settings.comms.justMeReadContext,
//                  default OFF): { typedText, items } extracted from files/links Z
//                  shared. Present only on a context turn; every change it makes is
//                  an `_uc ? new : old` branch, so without it this function is
//                  byte-identical to before (tests/justme-context-parity-prompt).

// Design §16: _uc only when items is an array with at least one string `text`.
function _parseUntrustedContext(uc) {
  if (!uc || typeof uc !== 'object' || !Array.isArray(uc.items)) return null;
  const items = uc.items.filter(function(i){ return i && typeof i === 'object' && typeof i.text === 'string'; });
  if (!items.length) return null;
  return { typedText: String(uc.typedText == null ? '' : uc.typedText), items: items };
}
// Plan D8 (round-3 fix 1): shared content goes ONLY to the isolated, tool-less
// Claude lane. When that lane is missing or fails, answer with this fixed text
// instead of falling back to any other lane.
const _JM_LANE_UNAVAILABLE = "I can't read the shared content right now: the isolated AI reader (Claude Code) isn't available on this machine, so I didn't send it to any other AI lane.";

// Quick verify: the model envelope {reply, actions} is verified with only `reply` editable. The result gets the
// verify metadata for the badge; with verify off nothing is attached and the result object is returned as is.
// Quick verify: the model envelope {reply, actions} is verified with only `reply` editable. The result gets the
// verify metadata for the badge; with verify off nothing is attached and the result object is returned as is.
async function processOrchaAction(userMsg, opts = {}) {
  const vOut = {};
  const res = await _processOrchaActionInner(userMsg, opts, vOut);
  if (vOut.verify && res && typeof res === 'object' && !Array.isArray(res)) res.verify = vOut.verify;
  return res;
}

async function _processOrchaActionInner(userMsg, opts = {}, _vOut) {
  const vOut = {};
  const res = await _processOrchaActionInner(userMsg, opts, vOut);
  if (vOut.verify && res && typeof res === 'object' && !Array.isArray(res)) res.verify = vOut.verify;
  return res;
}

async function _processOrchaActionInner(userMsg, opts = {}, _vOut) {
  requireStringMax(userMsg, 'userMsg', MAX_PROMPT_LEN);
  const _uc = _parseUntrustedContext(opts.untrustedContext);
    const store = require('../store');
    // DBR_LOOKUP (settings.ai.dbrLookup / FLEET_AI_DBR_LOOKUP, default OFF): read once per call.
    let _dbrOn = false;
    try { _dbrOn = require('../config/perf-flags').loadDbrLookup().enabled === true; } catch (_) {}
    const _dbrSrcOk = opts.source === 'fab' || opts.source === 'slack-justme';
    // Conversation memory (7 days)
    let chatHistory = store.load('chatHistory', []);
    const weekAgo = Date.now() - (7 * 24 * 60 * 60 * 1000);
    chatHistory = chatHistory.filter(function(m){ return m.ts > weekAgo; });
    
    // Keep last 20 exchanges max for token management
    if (chatHistory.length > 40) chatHistory = chatHistory.slice(-40);
    
    const memoryContext = chatHistory.length > 0
      ? '\nRECENT CONVERSATION (remember this context):\n' + chatHistory.slice(-10).map(function(m){ return m.role + ': ' + m.text.substring(0, 150); }).join('\n') + '\n'
      : '';

    
    const relay = require('../orcha/relay');
    const fd = store.load('fleetData', {});
    const rows = fd.rows || [];
    const notesStore = store.load('notesStore', {});
    const unavail = rows.filter(r => (r.lifecycleState || '').toLowerCase().includes('unavail'));

    // CARRIER_INTEL pre-router (settings.ai.carrierIntel / FLEET_AI_CARRIER_INTEL, default ON):
    // SCAC-level analytical questions on Z's own surfaces, never a context turn. Read-only:
    // returns before the action loop, so no AI-proposed action can run.
    let _ciOn = false;
    try { _ciOn = require('../config/perf-flags').loadCarrierIntel().enabled === true; } catch (_) {}
    let _ci = null;
    if (_ciOn && !_uc && _dbrSrcOk) {
      try { _ci = require('../carrier-intel'); } catch (_) { logger.warn('[carrier-intel] load-failed'); }   // load failure → today's path
    }
    if (_ci) {
      let _ciHit = null;
      try { _ciHit = _ci.detect(userMsg, { rows, history: chatHistory }); } catch (e) { logger.warn('[carrier-intel] detect-failed'); }
      if (_ciHit) {
        let _r;
        try {
          _r = await _ci.run({ hit: _ciHit, userMsg: _ciHit.userMsg || userMsg, source: opts.source, signal: opts.signal, requestId: opts.requestId }, { fd });
        } catch (e) { return { ok: false, text: 'Error:' + e.message, action: 'chat' }; }   // abort only (run never throws otherwise)
        chatHistory.push({ role: 'user', text: userMsg, ts: Date.now() });
        chatHistory.push({ role: 'ai', text: _r.text, ts: Date.now() });
        store.save('chatHistory', chatHistory);
        logger.info('[ai:orcha-action] carrier intel answered (scac=' + _r.scac + ' units=' + _r.units + ' mode=' + _r.mode + ' removed=' + _r.removed + ' followUp=' + !!_ciHit.followUp + ' ms=' + _r.ms + ')');
        return { ok: true, text: _r.surface === 'fab' ? _r.text : _toSlackFormat(_r.text), action: 'carrier-intel', carrierIntel: true };
      }
    }

    // DBR_LOOKUP pre-router (flag on, Z's own surfaces, not a context turn):
    // "dbr for AUVTE" answers from live fleet data + QuickSight with no intent AI call.
    if (_dbrOn && !_uc && _dbrSrcOk) {
      const _dbr = require('../dbr/lookup');
      const _dbrContacts = store.load('contacts', []);
      // 📊 DBR — Fleet Health on (dbr.fleetData): answer from the DBR tab's model, no QuickSight.
      const _dbrFh = _fleetHealthFn();
      const _dbrAfp = _dbrFh ? null : store.load('quicksightDbr', null);
      const _dbrDsp = _dbrFh ? null : store.load('quicksightDbrDsp', null);
      const _hit = _dbrFh
        ? _dbr.detectFleetHealth(userMsg, { rows, contacts: _dbrContacts })
        : _dbr.detect(userMsg, { rows, contacts: _dbrContacts, afp: _dbrAfp, dsp: _dbrDsp });
      if (_hit) {
        let _r;
        try {
          _r = await _dbr.run(
            { target: _hit.rawTarget, kind: _hit.mine ? 'mine' : undefined, candidates: _hit.candidates, source: opts.source, signal: opts.signal, requestId: opts.requestId },
            _dbrFh ? { fd, contacts: _dbrContacts, fleetHealth: _dbrFh } : { fd, contacts: _dbrContacts, afp: _dbrAfp, dsp: _dbrDsp });
        } catch (e) { return {ok:false,text:'Error:'+e.message,action:'chat'}; }   // only on abort; same shape as the outer catch
        chatHistory.push({role:'user', text:userMsg, ts:Date.now()});
        chatHistory.push({role:'ai', text:_r.text, ts:Date.now()});
        store.save('chatHistory', chatHistory);
        logger.info('[ai:orcha-action] DBR lookup answered directly (no intent AI call)');
        return { ok: true, text: _toSlackFormat(_r.text), action: 'dbr-lookup', dbrLookup: true };
      }
    }

    // Context turn: never answer from the fast path without reading the content.
    const _fastAnswer = _uc ? null : _tryFastPathAnswer(userMsg, rows, unavail);
    if (_fastAnswer) {
      logger.info('[ai:orcha-action] fast-path answered directly from fleet data \u2014 AI cascade bypassed');
      chatHistory.push({role:'user', text:userMsg, ts:Date.now()});
      chatHistory.push({role:'ai', text:_fastAnswer, ts:Date.now()});
      store.save('chatHistory', chatHistory);
      return { ok: true, text: _fastAnswer, action: 'chat', fastPath: true };
    }

    // FIX (2026-08-17): the previous regex was /([A-Za-z]?\\d{5,8})/ — the
    // doubled backslash meant it matched a literal "\d", never an actual digit,
    // so unit-specific detail was NEVER attached (every unit summary went in
    // blind, and the model would hallucinate — e.g. asked for one unit, it
    // echoed a different ID with no real data). Rather than rely on a shape
    // guess at all, match against the REAL equipment IDs present in the fleet
    // data: find the longest equipmentId that appears as a whole token in the
    // message. This handles numeric IDs (208336), prefixed IDs (B62281,
    // AMZ3339, IND260155) and any future format without a brittle pattern.
    // FIX (2026-08-17): understand what the user MEANS the way they do.
    // One resolver (src/orcha/ai-context.js resolveEntities) matches the message
    // against the REAL units, domicile SITES, and OPERATORS in the data as whole
    // tokens — so "ABE40" resolves as the ABE40 site, "AMZ1997" as that unit,
    // "ABEOW" as the operator, etc. buildFleetContext then emits focused,
    // data-rich detail (unit timelines, or a site/operator roll-up) instead of
    // the old brittle /\d{5,8}/ regex that silently attached nothing.
    const { buildFleetContext, resolveEntities } = require('../orcha/ai-context');
    const _resolved = resolveEntities(userMsg, rows);
    // Context-aware assistant (design §D8): screen context, recent fleet changes,
    // Z's own recent actions and notes already sent. Only for Z's own surfaces
    // (opts.source 'fab' / 'slack-justme'); fails closed for anything else.
    let _aw = { text: '', focusUnitId: null };
    let _focus = null;
    let _effMsg = userMsg;
    try {
      const _cb = require('../orcha/awareness/context-block');
      _aw = _cb.buildAwarenessBlock({ source: opts.source, messageText: userMsg, resolvedUnitIds: _resolved.units });
      _focus = (_aw.focusUnitId && !_resolved.units.length && _cb.isDeictic(userMsg)) ? _aw.focusUnitId : null;
      // Context turn: "this" means the attachment, not the unit on screen (AC-42).
      if (_uc) _focus = null;
      _effMsg = _focus ? userMsg + '\n[screen focus: ' + _focus + ']' : userMsg;
    } catch (e) {
      _aw = { text: '', focusUnitId: null }; _focus = null; _effMsg = userMsg;
      logger.warn('[ai:orcha-action] awareness block failed: ' + e.message);
    }
    // Private Aperia tire data: Z's own surfaces only, tire/Aperia questions only (fails closed).
    let _apText = '';
    if (!_uc && _dbrSrcOk) {
      try {
        const _ap = await require('../aperia/ai-context').buildAperiaBlock({ source: opts.source, messageText: userMsg, unitIds: _resolved.units, ctx: _appCtx, signal: opts.signal });
        _apText = (_ap && _ap.text) || '';
      } catch (_e) { logger.warn('[ai:orcha-action] aperia block failed'); }
    }
    // Is this message actually about the fleet? True when it resolves to a real
    // unit/site/operator OR uses fleet action/keyword language. When false (a
    // general question or drafting request), we DON'T inject the fleet report —
    // so the assistant answers naturally instead of forcing a fleet lens.
    const _fleetKw = /\b(unit|units|fleet|truck|trailer|domicile|operator|vendor|unavailable|available|work\s*order|\bwr\b|flip|lifecycle|down|repair|uptake|risk\s*score|pm[\s-]?[bx]?\b|dot|sync|timeline|slack|email|send|report|update|summary|follow[\s-]?up|remind|schedule|\bfas\b|uptime\s*manager|\bscac\b|\bpoc\b|who('?s| is| covers| handles| owns| manages| approves| approve)|roster|\bsr\.?\s*pm\b|approve|approval|estimate|escalat|\bsev[2-5]\b|threshold|out of scope|dealer|amerit|cummins|cei\b|fleetnet|tow|cng|warranty|decisiv|\beol\b|\bnra\b|\bpv\b|\bdvir\b|\bpmr\b|\bmttr\b|reconditioning|ready to rent|offsite|what (is|does|mean)|define|glossary|acronym|process|procedure|who (do|should) i|can i|am i allowed)\b/i;
    // Round-3 fix 6: on a context turn only a resolved unit/site/operator pulls in
    // the fleet report, so _fleetKw words ("what does … mean", "summary") can't
    // crowd the document out of the prompt.
    const _fleetRelevant = _uc
      ? (_resolved.units.length > 0 || _resolved.groups.length > 0)
      : ((_resolved.units.length > 0) || (_resolved.groups.length > 0) || _fleetKw.test(userMsg || '') || !!_focus);
    // allowRoster: this IS Z's own personal assistant (internal), so FAS roster
    // personnel data may be surfaced — but only when the message is actually a
    // roster question (see _buildRosterContext), never dumped wholesale.
    const richContext = _fleetRelevant ? buildFleetContext(_effMsg, {
      maxUnits: 8, includeTimeline: true, includePM: true, includeRisk: true, allowRoster: true,
    }) : '';

    // siteReport still used by the EMAIL/SLACK *action* paths below (they attach
    // a full plain-text report when delivering data to someone).
    const siteReport = _buildEmailReport(_effMsg, rows, notesStore);

    // Anti-hallucination guard: only if the message names an ID-like token AND
    // the resolver found NOTHING (no unit, site, or operator) — then tell the
    // model plainly there's no data so it doesn't invent a summary. With the new
    // resolver this now correctly does NOT fire for real sites like ABE40.
    let notFoundNote = '';
    if (!_resolved.units.length && !_resolved.groups.length && rows.length) {
      const _idLike = (userMsg || '').match(/\b([A-Za-z]{2,}\d{1,}|[A-Za-z]?\d{4,})\b/);
      if (_idLike) {
        notFoundNote = '\\n\\nIMPORTANT: The fleet data currently loaded has NO unit, site, or operator matching "' + _idLike[1] + '". Do NOT invent or summarize data for it. Tell the user plainly that you have no data for "' + _idLike[1] + '" and ask them to confirm the ID.';
      }
    }
    // Load contact book
    const allContacts = store.load('contacts', []);
    const slackContacts = allContacts.filter(function(ct){ return ct.type === 'slack' && ct.slackId; });
    // Recent patterns for auto-suggest
    const recentPatterns = store.load('orchaPatterns', []).slice(-20);
    const frequentActions = {};
    recentPatterns.forEach(function(p){ (p.actions||[]).forEach(function(a){ frequentActions[a] = (frequentActions[a]||0) + 1; }); });

    const contactList = slackContacts.length 
      ? '\nKNOWN SLACK CONTACTS (you can also send to any email address or name not listed here):\n' + slackContacts.map(function(ct){ return '@' + ct.slackId + ' (' + ct.name + (ct.company ? ' - ' + ct.company : '') + ')'; }).join('\n') + '\n'
      : '';
    const emailContacts = allContacts.filter(function(ct){ return ct.email; });
    const emailContactList = emailContacts.length
      ? '\nEMAIL CONTACTS (use exact address for EMAIL action):\n' + emailContacts.map(function(ct){ return ct.name + ' <' + ct.email + '>'; }).join('\n') + '\n'
      : '';

    // Check due reminders
    const allReminders = store.load('reminders', []);
    const today = new Date().toISOString().split('T')[0];
    const dueReminders = allReminders.filter(function(r){ return r.when <= today; });
    const reminderText = dueReminders.length ? '\nDUE REMINDERS:\n' + dueReminders.map(function(r){ return r.unit + ': ' + r.note + ' (due ' + r.when + ')'; }).join('\n') + '\n' : '';

    // richContext (from resolveEntities/buildFleetContext) is the authoritative
    // data block: it already focuses on whatever units/site/operator the message
    // referenced, with fleet summary as the fallback. Keep contacts/reminders/
    // memory as supporting context. No more brittle unitDetail string.

    
    const d = new Date(); const dateStr = String(d.getMonth()+1).padStart(2,'0')+'/'+String(d.getDate()).padStart(2,'0'); const timeStr = String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
    let _promptBase = 'You are Z\'s personal AI assistant. You are talking privately with Z (this is Z\'s own channel — never a partner or customer). Be genuinely helpful with ANYTHING Z asks: general questions, thinking a problem through, explaining something, writing or drafting messages/emails/notes, brainstorming, or day-to-day help — exactly like a capable assistant chatting with the person they work for. You ALSO have live fleet data and can take fleet actions (below), so when Z asks about a unit, site, operator, or wants to send/update/create something, use that. But you are NOT limited to fleet topics — answer normal questions normally, conversationally, without forcing a fleet angle. DATE:'+dateStr+' TIME (24h):'+timeStr+'\n\nHOW TO RESPOND:\n- Talk like a sharp, warm, concise human assistant. Match Z\'s tone.\n- For a general question or request (not about the fleet): just answer or help directly — draft the email, explain the thing, think it through. No greeting boilerplate, no fleet framing.\n- For DRAFTING (email/message/note): write the actual draft Z asked for, ready to use. If Z wants it sent to someone, use the SLACK/EMAIL action; if Z just wants the text, return the draft in your reply so Z can copy it.\n- HONESTY: For general knowledge, answer as best you can and be upfront when you are not certain rather than making something up.\n- FAS KNOWLEDGE BASE FIRST: If a "=== FAS KNOWLEDGE BASE ===" section appears below, it is AUTHORITATIVE and it is your own knowledge (you ARE the FAS). For ANY question about ownership, estimate approval thresholds, who approves what, escalation/SEV levels, a process, vendor routing, or what a term/acronym means — if the KB answers it, ANSWER DIRECTLY from the KB and do NOT use ASK_INTERNAL. Example: "who approves 30k est?" → the KB says $30,000+ powered estimates are approved by L4H Leadership (HVE & EOL eval); FAS never approves, only escalates — so just answer that. Never defer a KB-answerable question to Quick.\n- INTERNAL AMAZON GUIDANCE: You can ask Quick (Amazon Quick), which can search Z\'s Slack conversations, email and internal Amazon data. When Z asks something internal that the FAS KNOWLEDGE BASE and fleet data do NOT cover — a specific Amazon/ATS process, tool, or system, or something in Z\'s Slack conversations or email — do NOT guess; return an ASK_INTERNAL action with the question phrased clearly, and keep your "reply" short (e.g. "Let me check on that — one sec."). For general knowledge, fleet-data questions, OR anything the FAS KNOWLEDGE BASE covers, answer directly and do NOT use ASK_INTERNAL.\n\nFLEET WORK (when the message IS about the fleet):\n- New messages (send/slack/message): ALWAYS start with appropriate greeting (Good morning/Good afternoon/Good evening based on time of day) then the content\n- Replies: Skip the greeting, just respond directly\n- Match what the user asks: update=status update, summary=brief summary, info=key details, follow-up=check on progress\n- If about a unit: focus on that unit only\n- If about a domicile/operator: focus on all units at that site/operator\n- If a DETAILED FLEET REPORT is provided below, that is your full and only source of truth for that site/operator/unit -- it has every unit status, vendor, down time, ETC/PM, issue details and full repair timeline/notes, plus the uptake rate (% available), AND -- separately -- any Uptake (fleet.uptake.com) predictive-maintenance risk score/label and full insight details (title, subsystem, guidance, active/resolved, first/last seen) under an UPTAKE INSIGHTS section for units that have been scraped by that third-party telematics tool. Uptake rate and Uptake insights are two different things -- do not conflate them, report both when present. Use ALL of it when relevant to what was asked: whether the user is asking a question (summarize thoroughly -- status, vendor, timeline, issue, uptake rate, uptake risk/insights) or sending it to someone (the system attaches the whole report; your job is just the intro line). Same data either way -- only the framing changes.\n- Keep Slack messages concise (3-5 sentences max), professional fleet language\n- VISUAL FORMATTING (for multi-unit summaries/reports only, NOT short replies): lead each unavailable-unit line with ONE status emoji matching its repair state -- 🔧 in repair/work in progress, ⏳ waiting on vendor/parts/estimate/approval, ✅ repair complete/ready, ⚠️ blocked/no tech/needs dealer/accident, 🚚 towing/transport. Use 🔴 before an Uptake risk score >= 70. Use Slack bold (*single asterisk*), NOT double asterisk. Exactly one emoji per unit line -- do not stuff emojis or add them to short conversational replies.\n- Never add recommendations or suggestions unless user explicitly asks\n\nCRITICAL — SEND vs ASK:\n- "send update/report/data/notes to [person] for [site]" = YOU are DELIVERING fleet info TO them.\n  Write the message as the person SENDING the report, not asking for one.\n  Your message body is just a 1-sentence intro — the system attaches the real data automatically.\n  WRONG: "Could you provide an update on AVP40?" (that is asking them)\n  RIGHT:  "Here is the latest AVP40 fleet status and notes, as requested." (that is delivering)\n- Only generate a question/follow-up when the user explicitly says "ask", "follow up", or "check on".\n\nACTIONS (JSON): TIMELINE({type:TIMELINE,unit:ID,entry:MM/DD-note}), SLACK({type:SLACK,recipient:handle_or_email,message:text}), SYNC (runs a REAL fleet sync, reports unit counts; for `sync`/`refresh fleet`/`pull latest`), SP_PUSH (runs the REAL SharePoint push; for `push to sharepoint`/`update the sheet`), DBR_PULL({type:DBR_PULL}) (runs the DBR pull for AFP+DSP; for `pull dbr`/`get dbr data`), BRIEFING({type:BRIEFING,operator:OPTIONAL_SCAC}) (posts the daily carrier briefing now; include operator to scope to one carrier, omit for all; for `send the briefing`), REVIEW_QUEUE({type:REVIEW_QUEUE}) (lists work-requests awaiting approval; for `show my review queue`), APPROVE_WR({type:APPROVE_WR,id:REVIEW_ID}) (submits a queued WR to AAP after confirm; for `approve <id>`), EMAIL_TRIAGE({type:EMAIL_TRIAGE}) (reads my Outlook inbox and AI-triages it: what is important, what to reply to, deletable noise, and any fleet-unit updates found; for `triage my inbox`, `check my email`, `what is in my inbox`), EMAIL, READ_SLACK, REMIND({type:REMIND,unit:ID,when:YYYY-MM-DD,note:text}), DAILY_NOTES, DRAFT_FOLLOWUPS, CREATE_WR({type:CREATE_WR,unit:ID,issue:text}), MOVE_UNIT({type:MOVE_UNIT,unit:ID,status:available|unavailable,reason:text}) — changes the unit REAL lifecycle in AAP (available=Active, unavailable=Unavailable); reason optional, defaults to Healthy for Active; user confirms before it commits, PIN({type:PIN,unit:ID}), UNPIN({type:UNPIN,unit:ID}), SCHEDULE({type:SCHEDULE,action:text,cron:text}), EMAIL({type:EMAIL,to:email,subject:text,body:text}), ASK_INTERNAL({type:ASK_INTERNAL,question:text}) — ask Quick an internal question (Slack, email, internal Amazon data) and return its answer\n\nRESPOND WITH JSON ONLY: {"reply":"your brief confirmation","actions":[...]}\n\nRULES:\n- actions=[] if just answering a question\n- Do EXACTLY what user asks. No extras.\n- SLACK: Send to whoever the user specifies. If user gives an email address or a name not in KNOWN SLACK CONTACTS, use it directly as recipient — the system will resolve it. NEVER refuse or ask for confirmation because someone is not in the contact list. Just attempt the send.\n- SLACK message style: greeting (if new msg) + context + status/update/summary as requested. Sign off naturally.\n- TIMELINE: professional fleet note, MM/DD - 1-2 sentences max.\n- Never invent FLEET data (unit status, numbers, vendors, dates). For general (non-fleet) questions, answer normally from your own knowledge.\\n\\n'+(_fleetRelevant?(richContext+(siteReport?'\\n\\nDETAILED FLEET REPORT (for delivery/attachment):\\n'+siteReport:'')+notFoundNote):'')+(_aw.text ? '\n\n' + _aw.text : '')+(_apText ? '\n\n' + _apText : '')+reminderText+memoryContext+contactList+emailContactList;
    if (_dbrOn) {
      // Flag on only: one-segment action-list patch (DBR_PULL limited to "no site named", DBR_LOOKUP added).
      const _pp = require('../dbr/intent').patchPrompt(_promptBase);
      if (_pp === _promptBase) logger.warn('[ai:orcha-action] DBR_LOOKUP prompt segment not found');
      _promptBase = _pp;
    }
    // Context turn (design §10 step 2): the packed, fenced content block goes
    // between the base prompt and the "User:" line. No context: unchanged.
    let prompt;
    let _packed = null;
    if (_uc) {
      const _jcb = require('../justme-context/context-block');
      const { LIMITS: _JL } = require('../justme-context/constants');
      // userMsg appears twice (the repeated request line and the "User:" line).
      let _budget = Math.min(_JL.CONTEXT_TOTAL_MAX_CHARS, _JL.PROMPT_TARGET_MAX_CHARS - _promptBase.length - 2 * userMsg.length - 1500);
      const _nonce = require('crypto').randomBytes(8).toString('hex');
      const _render = () => {
        _packed = _jcb.packContext(_uc.items, _budget);
        return _promptBase + _jcb.renderBlock(_packed, _nonce, userMsg) + '\\nUser: ' + userMsg;
      };
      prompt = _render();
      // Item headers and sanitize() (neutralize can lengthen text) make the block
      // larger than the packed chars. relay cuts prompts past 60,000 chars, which
      // would drop the END fence and the "User:" line, so shrink until it fits.
      for (let _i = 0; _i < 3 && prompt.length > _JL.PROMPT_TARGET_MAX_CHARS && _budget >= 2000; _i++) {
        _budget -= (prompt.length - _JL.PROMPT_TARGET_MAX_CHARS) + 500;
        prompt = _render();
      }
      if (prompt.length > _JL.PROMPT_TARGET_MAX_CHARS && _budget >= 2000) { _budget = 0; prompt = _render(); }
      logger.info('[ai:orcha-action] context turn: base=' + _promptBase.length + ' packed=' + _packed.chars + ' items=' + _uc.items.length);
    } else {
      prompt = _promptBase + '\\nUser: ' + userMsg;
    }
    // D8 reply on a context turn: no chatHistory save, never another lane.
    const _laneUnavailable = () => ({ ok: true, text: _JM_LANE_UNAVAILABLE, action: 'chat', contextPacking: _packed.report, laneUnavailable: true });
    try {
      if (_uc && !(typeof relay.isolatedLaneAvailable === 'function' && relay.isolatedLaneAvailable())) {
        logger.warn('[ai:orcha-action] context turn: isolated lane unavailable — content not sent');
        return _laneUnavailable();
      }
      logger.info('[ai:orcha-action] Calling relay.ask (' + prompt.length + ' chars)...');
      let aiText;
      if (_uc) {
        // Round-3 fix 1: shared content only ever reaches the isolated, tool-less
        // Claude worker (no fleet-brain session, no WS, no Bedrock fallback).
        try {
          aiText = await relay.ask(prompt, { signal: opts.signal, requestId: opts.requestId, source: 'orcha_action:' + (opts.source || 'chat'), isolated: true, ...verifyOptsFor(relay, 'justme-envelope', _vOut, { editableKeys: ['reply'] }) });
        } catch (_laneErr) {
          if (opts.signal && opts.signal.aborted) throw _laneErr;   // abort → today's outer catch (ok:false)
          logger.warn('[ai:orcha-action] context turn: isolated lane failed: ' + require('../justme-context/log-safe').errTag(_laneErr));
          return _laneUnavailable();
        }
      } else {
        aiText = await relay.ask(prompt, { signal: opts.signal, requestId: opts.requestId, source: 'orcha_action:' + (opts.source || 'chat'), ...verifyOptsFor(relay, 'justme-envelope', _vOut, { editableKeys: ['reply'] }) });
      }
      logger.info('[ai:orcha-action] Got response: ' + (aiText ? aiText.length + ' chars' : 'EMPTY'));
      if (!aiText) return {ok:false,text:'AI empty',action:'chat'};
      if (_aw.text) { try { require('../orcha/awareness/context-block').markInjected(Date.now()); } catch (_) {} }
      let parsed; const jm = aiText.match(/\{[\s\S]*\}/);
      if (jm) try { parsed = JSON.parse(jm[0]); } catch(e) {}
      // JSON.parse fails when the model's long multi-line reply contains raw
      // newlines (invalid in a JSON string). Salvage the reply text instead of
      // dumping the raw {"reply":...} wrapper to Slack. Also normalize markdown.
      if (!parsed) return _uc
        ? {ok:true,text:_toSlackFormat(_salvageReply(aiText)),action:'chat',contextPacking:_packed.report}
        : {ok:true,text:_toSlackFormat(_salvageReply(aiText)),action:'chat'};
      // Action gate (design §11, security control a): on a context turn only the
      // actions Z typed as commands survive, with screened free text.
      let _dropped = [];
      if (_uc) {
        const _g = require('../justme-context/action-gate').filterActions(Array.isArray(parsed.actions) ? parsed.actions : [], { typedText: _uc.typedText, contacts: allContacts });
        parsed.actions = _g.allowed;
        _dropped = _g.dropped;
      }
      const _ignoredNote = (_uc && _dropped.length)
        ? '\n\nℹ️ I ignored ' + _dropped.length + ' action(s) suggested by the attached/linked content (' + [...new Set(_dropped.map(function(d){ return d.type; }))].join(', ') + '). Only what you type as a command can trigger actions — for example "pin 208336" or "send the briefing".'
        : '';
      // Context turns leave only a placeholder in chatHistory, so document text
      // never re-enters a later prompt through RECENT CONVERSATION (design §10 step 5).
      const _aiMem = (txt) => _uc
        ? '(answered using ' + _uc.items.length + ' attached/linked item(s); content not retained)'
        : txt;
      const results = [];
      const pendingConfirm = [];
      let _internalAnswer = null; // set by ASK_INTERNAL — overrides the reply
      let _dbrAnswer = null;      // set by DBR_LOOKUP — overrides the reply
      let _dbrSeen = false;       // one lookup per message
      // A lookup must never trigger a pull: DBR_LOOKUP wins over DBR_PULL in the same response.
      if (_dbrOn && Array.isArray(parsed.actions) && parsed.actions.some(function(x){ return x && x.type === 'DBR_LOOKUP'; })) {
        parsed.actions = parsed.actions.filter(function(x){ return !(x && x.type === 'DBR_PULL'); });
      }
      for (const a of (parsed.actions||[])) {
        if (a.type==='TIMELINE'&&a.unit&&a.entry) { const ns=store.load('notesStore',{}); const u=ns[a.unit]||{}; u.timeline=u.timeline?u.timeline+'\\n'+a.entry:a.entry; ns[a.unit]=u; store.save('notesStore',ns); try { const _s = require('electron').BrowserWindow.getAllWindows()[0]; if(_s) _s.webContents.send('notes:updated',{unitId:a.unit,timeline:u.timeline}); } catch(e){} results.push('Timeline:'+a.unit+' done');
          try { const _al = require('../orcha/awareness/action-log'); const _rec = _al.fromTimeline('add', a.unit, a.entry, 'user-via-orcha'); if (_rec) _al.record(_rec); } catch (_) {}
          try { require('../orcha/repair-history').addEvent(a.unit, {summary:a.entry,vendor:'',outcome:'in-progress'}); } catch(e){} }
        if (a.type==='SLACK'&&a.recipient&&a.message) {
          // Build real fleet data body.
          // If the user asked to send data for a site/operator but we have no fleet data
          // loaded yet, do NOT fall back to the AI's invented text (which is usually a
          // question asking the recipient for data — the opposite of what was intended).
          // Per-operator scoping: if the target contact is tagged with operators,
          // the report is hard-limited to those operators (empty = full, unchanged).
          const _scRL = a.recipient.toLowerCase().replace(/^@/, '');
          const _scContact = allContacts.find(function(ct){ return (ct.name && ct.name.toLowerCase().includes(_scRL)) || (ct.slackId && ct.slackId.toLowerCase() === _scRL) || (ct.email && ct.email.toLowerCase() === _scRL); });
          const _scOps = (_scContact && Array.isArray(_scContact.operators)) ? _scContact.operators : [];
          const realReport  = _buildEmailReport(_effMsg, rows, notesStore, _scOps);
          const _msgUp      = userMsg.toUpperCase();
          const _knownS     = [...new Set(rows.map(r => (r.domicileSite||''). toUpperCase()).filter(Boolean))];
          const _knownO     = [...new Set(rows.map(r => (r.operator||''). toUpperCase()).filter(Boolean))];
          const _siteHit    = _knownS.find(s => s.length > 2 && _msgUp.includes(s))
                           || _knownO.find(o => o.length > 2 && _msgUp.includes(o));
          if (!realReport && _siteHit) {
            // User asked to send data for a known site but report is empty — stop, explain
            results.push('Slack not sent: no fleet data found for ' + _siteHit + '. Sync fleet data first.');
            continue; // eslint-disable-line no-continue
          }
          const slackBody = realReport || a.message;

          // Resolve recipient: contact book first (exact match), then fuzzy Slack search.
          // This prevents partial names like "zila" from matching the wrong Slack user.
          // Strip a leading @ -- the AI copies the exact "@slackId (Name)"
          // format shown in KNOWN SLACK CONTACTS, so a.recipient often comes
          // back as the literal Slack ID (e.g. "@U024WLE7Q11") rather than a
          // name. The old name-only .includes() check never matched that, so
          // the contact fell through to a raw findUser() search for the
          // literal ID string and failed with "Could not find recipient".
          const rLower = a.recipient.toLowerCase().replace(/^@/, '');
          const matchedContact = allContacts.find(ct =>
            (ct.name && ct.name.toLowerCase().includes(rLower)) ||
            (ct.slackId && ct.slackId.toLowerCase() === rLower) ||
            (ct.email && ct.email.toLowerCase() === rLower)
          );

          // Never send automatically — regardless of how the user phrased the
          // request, a real Slack send always needs an explicit confirm click.
          // This is the single choke point every AI-driven SLACK action passes
          // through, so no phrasing can bypass the confirmation prompt.
          pendingConfirm.push({
            id: 'pc' + Date.now() + Math.random().toString(36).slice(2, 6),
            channel: 'slack',
            recipientName: matchedContact ? matchedContact.name : a.recipient,
            contact: matchedContact || null,
            rawRecipient: a.recipient,
            body: slackBody,
            isRealData: !!realReport
          });
          results.push('Ready to send Slack message to ' + (matchedContact ? matchedContact.name : a.recipient) + ' — confirm below.');
        }
        if (a.type==='SYNC') {
          // Actually run a fleet sync (was previously a no-op status string).
          try {
            if (_appCtx && typeof _appCtx.runFullSync === 'function') {
              const sr = await _appCtx.runFullSync();
              const after = store.load('fleetData', {});
              const n = Array.isArray(after.rows) ? after.rows.length : 0;
              const unavailN = (after.rows || []).filter(r => (r.lifecycleState||'').toLowerCase().includes('unavail')).length;
              results.push('Fleet synced — ' + n + ' units (' + unavailN + ' unavailable).' + (sr && sr.usedCache ? ' (served from cache)' : ''));
            } else {
              results.push('Sync unavailable: fleet engine not ready yet. Try again in a moment.');
            }
          } catch (e) { results.push('Sync failed: ' + e.message); }
        }
        if (a.type==='SP_PUSH') {
          // Actually run the real, read-back-verified SharePoint push.
          try {
            const scheduler = require('../scheduler');
            const r = await scheduler.runSpNow();
            if (r && r.ok) results.push('SharePoint push verified.');
            else if (r && r.blocked) results.push('SharePoint push blocked: ' + r.blocked + '. (Usually stale fleet data — sync first, then retry.)');
            else if (r && r.skipped) results.push('SharePoint push skipped: ' + r.skipped + '.');
            else if (r && r.partial) results.push('SharePoint push partial: ' + r.partial + '.');
            else results.push('SharePoint push did not verify — check the Schedulers view for detail.');
          } catch (e) { results.push('SharePoint push failed: ' + e.message); }
        }
        if (a.type==='EMAIL_TRIAGE') {
          // Read-only: scan the Outlook inbox + AI-triage, then post a digest to
          // Slack. Mailbox/DM mutations (sending a reply, DMing an operator) are
          // NOT done from here — those stay in the in-app overlay behind explicit
          // buttons. Here we only surface what the triage found.
          try {
            const triage = require('../scrapers/email_triage');
            const res = await triage.runTriage({});
            if (res && res.authBlocked) {
              results.push('📨 Inbox triage: Outlook needs a sign-in. Open Outlook on the web once, then try again.');
            } else {
              const emails = Array.isArray(res && res.emails) ? res.emails : [];
              const high = emails.filter(e => e.importance === 'high');
              const replies = emails.filter(e => e.replySuggested && (e.replyState === 'none' || !e.replyState));
              const deletes = emails.filter(e => e.deleteSuggested);
              const unitEmails = emails.filter(e => (e.unitRefs || []).length);
              const lines = ['📨 Inbox triage — ' + emails.length + ' email(s) scanned:'];
              if (high.length) {
                lines.push('📌 Important (' + high.length + '):');
                high.slice(0, 8).forEach(e => lines.push('  • ' + (e.fromName || e.from) + ' — ' + e.subject + (e.summary ? ' · ' + e.summary.slice(0, 140) : '')));
              }
              if (unitEmails.length) {
                lines.push('🚚 Fleet-unit updates found:');
                unitEmails.slice(0, 8).forEach(e => {
                  (e.unitRefs || []).forEach(u => {
                    lines.push('  • ' + u.unit + (u.update ? ' — ' + u.update : '') + (u.ready ? ' (READY for pickup)' : '') + (e.unitUpdateApplied ? ' [added to timeline]' : ''));
                  });
                });
              }
              if (replies.length) {
                lines.push('✉️ Suggested replies (' + replies.length + ') — open the 📨 Inbox Triage panel in the app to draft/send:');
                replies.slice(0, 6).forEach(e => lines.push('  • ' + (e.fromName || e.from) + ' — ' + e.subject));
              }
              if (deletes.length) lines.push('🗑️ ' + deletes.length + ' deletable (noise) — review in the app.');
              if (lines.length === 1) lines.push('Nothing notable — no important mail, unit updates, or replies needed.');
              results.push(lines.join('\n'));
            }
          } catch (e) { results.push('Inbox triage failed: ' + e.message); }
        }
        if (a.type==='DBR_PULL' && _dbrSrcOk && !_dbrSeen && _fleetHealthFn()) {
          // 📊 DBR — Fleet Health replaced the QuickSight pull: answer with the my-sites
          // Fleet Health roll-up (read-only) instead of running the retired pull.
          _dbrSeen = true;
          try {
            const r = await require('../dbr/lookup').run({ kind: 'mine', source: opts.source }, { fd, contacts: allContacts, fleetHealth: _fleetHealthFn() });
            _dbrAnswer = r.text;
          } catch (e) { results.push('Fleet Health lookup failed: ' + e.message); }
        } else if (a.type==='DBR_PULL') {
          // DBR DATA pull on demand: builds 📊 DBR — Fleet Health and AI-drafts rows with
          // units down. No same-day fleet sync yet reports "will retry" rather than failing.
          try {
            const scheduler = require('../scheduler');
            const r = await scheduler.runDbrNow();
            const x = r && r.fleetHealth;
            let s;
            if (!x) s = '—';
            else if (x.ok) s = (x.rowCount != null ? x.rowCount + ' rows' : 'built') + (x.drafts && x.drafts.ok ? ', ' + x.drafts.drafted + '/' + x.drafts.eligible + ' AI drafts' : '');
            else if (x.blocked) s = "waiting for today's fleet sync — will keep retrying";
            else if (x.skipped) s = x.skipped;
            else if (x.failed || x.error) s = 'failed';
            else s = 'done';
            results.push('DBR pull — Fleet Health: ' + s + '.');
          } catch (e) { results.push('DBR pull failed: ' + e.message); }
        }
        if (a.type==='DBR_LOOKUP' && _dbrOn) {
          // Read-only DBR answer for one site/domicile/SCAC (live fleet + QuickSight when pulled today).
          // Never pulls, never sends, no pendingConfirm. With the flag off this type is ignored.
          if (!_dbrSrcOk) {
            results.push('DBR lookup is only available from the app assistant or Just Me.');
          } else if (!_dbrSeen) {
            _dbrSeen = true;
            try {
              const _fh = _fleetHealthFn();
              const r = await require('../dbr/lookup').run({ target: a.target, kind: a.kind, source: opts.source, signal: opts.signal, requestId: opts.requestId }, _fh ? { fd, contacts: allContacts, fleetHealth: _fh } : { fd, contacts: allContacts });
              _dbrAnswer = r.text;
            } catch (e) {
              if (opts.signal && opts.signal.aborted) throw e;
              logger.warn('[ai:orcha-action] DBR_LOOKUP failed: ' + e.message);
              results.push('DBR lookup failed: ' + e.message);
            }
          }
        }
        if (a.type==='BRIEFING') {
          // Run the daily carrier briefing on demand (force bypasses the
          // once-per-day dedup). Optional a.operator scopes to one operator.
          try {
            const cb = require('../scrapers/carrier_briefing');
            const { sendToChannel, openConversation, checkLiveAuth } = require('../scrapers/slack_send');
            const deps = { sendToChannel, openConversation, checkLiveAuth };
            if (a.operator && String(a.operator).trim()) {
              const r = await cb.sendOperatorBriefing(String(a.operator).trim(), deps, { force: true }, (m)=>logger.info(m));
              results.push(r && r.sent ? ('Carrier briefing posted for ' + a.operator + '.') : ('Carrier briefing not sent for ' + a.operator + ': ' + ((r && r.reason) || 'unknown') + '.'));
            } else {
              const r = await cb.runDailyBriefing(deps, { force: true }, (m)=>logger.info(m));
              const sent = (r && r.results) ? r.results.filter(x => x.sent).length : 0;
              const total = (r && r.results) ? r.results.length : 0;
              results.push('Carrier briefing run — ' + sent + '/' + total + ' operators posted.');
            }
          } catch (e) { results.push('Carrier briefing failed: ' + e.message); }
        }
        if (a.type==='REVIEW_QUEUE') {
          // List pending work-request review items so they can be approved.
          try {
            const review = store.load('partnerWRs_review', []) || [];
            // Pending = anything not yet submitted/cancelled. 'ready' items are
            // classified and one "approve <id>" away from AAP; 'pending'/
            // 'classifying' still need the Review tab to finish.
            const pending = review.filter(x => x && x.status !== 'submitted' && x.status !== 'cancelled' && x.status !== 'rejected');
            if (!pending.length) {
              results.push('Review queue is empty — nothing waiting for approval.');
            } else {
              const lines = pending.slice(0, 15).map(x => {
                const ready = x.status === 'ready' ? ' ✅ready' : (' (' + (x.status || '?') + ')');
                return '• ' + (x.id || '?') + ' — ' + (x.unit || '?') + (x.aiTitle || x.issue ? ' — ' + String(x.aiTitle || x.issue).slice(0, 60) : '') + (x.aiVendor ? ' [' + x.aiVendor + ']' : '') + ready;
              });
              results.push('Pending review (' + pending.length + '):\n' + lines.join('\n') + '\nReply "approve <id>" to submit a ✅ready one to AAP.');
            }
          } catch (e) { results.push('Could not read review queue: ' + e.message); }
        }
        if (a.type==='APPROVE_WR' && a.id) {
          // Approve/submit a queued work request to AAP. Routed through
          // pendingConfirm so it needs an explicit YES before mutating AAP —
          // same safety gate as Slack/email/lifecycle.
          try {
            const review = store.load('partnerWRs_review', []) || [];
            const item = review.find(x => x && String(x.id) === String(a.id));
            if (!item) {
              results.push('No review item found with id ' + a.id + '. Reply "show review queue" to list ids.');
            } else {
              pendingConfirm.push({
                id: 'pc' + Date.now() + Math.random().toString(36).slice(2, 6),
                channel: 'approve-wr',
                recipientName: 'WR ' + item.id + ' (' + (item.unit || '?') + ')',
                reviewId: item.id,
              });
              results.push('Ready to submit WR ' + item.id + ' for ' + (item.unit || '?') + ' to AAP — confirm below.');
            }
          } catch (e) { results.push('Approve failed: ' + e.message); }
        }
        if (a.type==='EMAIL') {
          try {
            let toAddr = (a.to || '').trim();
            // If no @ in address, try to look up contact by name
            if (!toAddr.includes('@')) {
              const emailContact = allContacts.find(ct => ct.email &&
                ct.name.toLowerCase().includes(toAddr.toLowerCase()));
              if (emailContact) toAddr = emailContact.email;
            }
            if (!toAddr.includes('@')) {
              results.push('Email failed: no email address found for "' + (a.to||'') + '" — add one in Contact Book');
            } else {
              // Build a real data report. If user asked to send data for a known
              // site but we have nothing, stop — do not send AI's invented question.
              // Per-operator scoping for email recipients (empty = full, unchanged).
              const _emTo = (a.to || '').toLowerCase().trim();
              const _emC = allContacts.find(function(ct){ return (ct.email && ct.email.toLowerCase() === _emTo) || (ct.name && ct.name.toLowerCase().includes(_emTo)); });
              const _emScOps = (_emC && Array.isArray(_emC.operators)) ? _emC.operators : [];
              const reportHtml  = _buildEmailReport(userMsg, rows, notesStore, _emScOps);
              const _emMsgUp    = userMsg.toUpperCase();
              const _emSites    = [...new Set(rows.map(r => (r.domicileSite||''). toUpperCase()).filter(Boolean))];
              const _emOps      = [...new Set(rows.map(r => (r.operator||''). toUpperCase()).filter(Boolean))];
              const _emSiteHit  = _emSites.find(s => s.length > 2 && _emMsgUp.includes(s))
                               || _emOps.find(o => o.length > 2 && _emMsgUp.includes(o));
              if (!reportHtml && _emSiteHit) {
                results.push('Email not sent: no fleet data found for ' + _emSiteHit + '. Sync fleet data first.');
                continue;
              }
              const _knownSites2 = [...new Set(rows.map(function(r){ return (r.domicileSite||'').toUpperCase(); }).filter(Boolean))];
              const _knownOps2   = [...new Set(rows.map(function(r){ return (r.operator||'').toUpperCase(); }).filter(Boolean))];
              const _mu2         = userMsg.toUpperCase();
              const _label2      = _knownSites2.find(function(s){ return s.length>2&&_mu2.includes(s); })
                                || _knownOps2.find(function(o){ return o.length>2&&_mu2.includes(o); })
                                || null;
              const autoSubject = _label2
                ? 'Fleet Report \u2014 ' + _label2 + ' \u2014 ' + new Date().toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})
                : null;
              // Never send automatically — same choke point as SLACK above.
              // Every AI-driven EMAIL action lands here and waits for confirm.
              pendingConfirm.push({
                id: 'pc' + Date.now() + Math.random().toString(36).slice(2, 6),
                channel: 'email',
                recipientName: toAddr,
                to: toAddr,
                subject: a.subject || autoSubject || 'Message from Fleet Operations Center',
                body: reportHtml || a.body || '',
                isRealData: !!reportHtml
              });
              results.push('Ready to email ' + toAddr + ' — confirm below.');
            }
          } catch(emailErr) { results.push('Email error: ' + emailErr.message); }
        }
        if (a.type==='DRAFT_FOLLOWUPS') {
          const stale = rows.filter(function(r){ return (r.lifecycleState||'').toLowerCase().includes('unavail') && r.vendor && r.vendor !== '--'; });
          const drafts = stale.slice(0,5).map(function(r){ return r.equipmentId + ' (' + r.vendor + '): Request status update — unit down ' + (r.workDuration||'?') + '.'; });
          results.push('Follow-up drafts:\n' + drafts.join('\n'));
        }
        if (a.type==='DAILY_NOTES') {
          const unavailUnits = rows.filter(function(r){ return (r.lifecycleState||'').toLowerCase().includes('unavail'); });
          const ns = store.load('notesStore', {});
          const today = new Date();
          const mm = String(today.getMonth()+1).padStart(2,'0');
          const dd = String(today.getDate()).padStart(2,'0');
          let count = 0;
          unavailUnits.forEach(function(r){
            const uid = r.equipmentId;
            const unit = ns[uid] || {};
            const vendor = r.vendor || 'no vendor';
            const reason = r.lifecycleReason || 'unknown';
            const entry = mm+'/'+dd+' - Status: '+reason+'. Vendor: '+vendor+'. Pending update.';
            unit.timeline = unit.timeline ? unit.timeline + '\n' + entry : entry;
            ns[uid] = unit;
            count++;
          });
          store.save('notesStore', ns);
          results.push('Daily notes: ' + count + ' units updated');
        }
        if (a.type==='DRAFT_FOLLOWUPS') {
          const stale = rows.filter(function(r){ return (r.lifecycleState||'').toLowerCase().includes('unavail') && r.vendor && r.vendor !== '--'; });
          const drafts = stale.slice(0,5).map(function(r){ return r.equipmentId + ' (' + r.vendor + '): Request status — down ' + (r.workDuration||'?'); });
          results.push('Follow-up drafts:\n' + drafts.join('\n'));
        }
        if (a.type==='CREATE_WR'&&a.unit&&a.issue) {
          // BUG FIX (2026-07-16): this previously pushed {unit, issue,
          // status:'pending'} into a local 'wrQueue' store key that NOTHING
          // ever reads back -- no background job, no UI list, nothing. It
          // fired a 'wr:created' IPC event that zero renderer code listens
          // for. The chat reply said "WR created for X" but nothing was
          // ever actually created in AAP -- a complete fake-success dead
          // end (confirmed by full codebase search: no consumer of wrQueue
          // or wr:created exists).
          //
          // Fixed: routes through the SAME AI-classification + review-queue
          // pipeline that partner-submitted WRs already use
          // (partner-wr.js's classifyRequest + 'partnerWRs_review' store
          // key) rather than either (a) still faking it, or (b) calling
          // aap_create_wr.js's createWorkRequest() directly with only
          // {unit, issue} and no vendor/area/subcategory -- the chat prompt
          // above doesn't extract those fields, and submitting an
          // incomplete WR straight to AAP from a casual chat message
          // without any human review is not an acceptable substitute for a
          // fake success. This way it gets AI-classified (title, area,
          // vendor, urgency) exactly like a partner-submitted request, and
          // shows up in the existing Review queue for one-click approval.
          try {
            const { classifyRequest } = require('./wr-classify');
            const review = store.load('partnerWRs_review', []);
            const reqId = 'CHAT-' + Date.now().toString(36).toUpperCase();
            let chatReq = {
              id: reqId, unit: a.unit, site: '', issue: a.issue,
              reportedBy: 'Orcha Chat', phone: '', photo: '',
              createdAt: new Date().toISOString(), status: 'classifying',
            };
            review.push(chatReq);
            store.save('partnerWRs_review', review);
            try {
              // Context turn: classification stays on the isolated lane (fix 1).
              chatReq = _uc
                ? await classifyRequest(chatReq, relay, { isolated: true, source: 'orcha_action:slack-justme' })
                : await classifyRequest(chatReq, relay);
            } catch (classifyErr) {
              chatReq.status = 'pending';
              // Context turn: JSON.parse errors quote the (document-derived) AI output.
              const _ce = _uc ? require('../justme-context/log-safe').errTag(classifyErr) : classifyErr.message;
              chatReq.aiError = _ce;
              logger.warn('[ai:orcha-action] CREATE_WR classify failed: ' + _ce);
            }
            const review2 = store.load('partnerWRs_review', []);
            const idx2 = review2.findIndex(r => r.id === reqId);
            if (idx2 !== -1) review2[idx2] = chatReq;
            store.save('partnerWRs_review', review2);
            try { const _w = require('electron').BrowserWindow.getAllWindows()[0]; if(_w) _w.webContents.send('partner:new-requests', { count: review2.length }); } catch(e){}
            results.push(chatReq.status === 'ready'
              ? 'Added to WR review queue for ' + a.unit + ': "' + (chatReq.aiTitle || a.issue) + '" — approve in Partner Requests to submit to AAP.'
              : 'Logged request for ' + a.unit + ' but AI classification failed — check Partner Requests review queue to fill in manually.');
          } catch (e) {
            results.push('Could not queue WR for ' + a.unit + ': ' + e.message);
          }
        }
        if (a.type==='MOVE_UNIT'&&a.unit&&a.status) {
          // MOVE_UNIT performs the REAL AAP lifecycle change (via setLifecycle),
          // not just a local display update. Route through pendingConfirm so a
          // conversational request ("make unit X available") requires an explicit
          // confirm click before mutating AAP — same safety gate as Slack/email.
          const fd2 = store.load('fleetData', {});
          const target = (fd2.rows||[]).find(function(r){return r.equipmentId===a.unit;});
          if (!target) {
            results.push('Cannot change lifecycle: unit ' + a.unit + ' not found in fleet data — sync first.');
          } else if (!target.assetUrl) {
            results.push('Cannot change lifecycle for ' + a.unit + ': no AAP asset URL (re-sync the app, then retry).');
          } else {
            const _state  = a.status === 'available' ? 'Active' : 'Unavailable';
            const _reason = (a.reason && String(a.reason).trim())
              ? String(a.reason).trim()
              : (_state === 'Active' ? 'Healthy' : '');
            // Open work-order awareness: if flipping to Active while an open WR
            // exists, surface it in the confirm prompt so the user knows AAP may
            // block it (they can still confirm to attempt — "insist").
            const _openU = parseInt(target.openUnplanned, 10) || 0;
            const _openP = parseInt(target.openPlanned, 10) || 0;
            const _woNote = (_state === 'Active' && (_openU + _openP) > 0)
              ? ' \u26a0 open WR (' + (_openU ? _openU + ' unplanned' : '') + (_openU && _openP ? ', ' : '') + (_openP ? _openP + ' planned' : '') + (target.vendor ? ' \u2014 ' + target.vendor : '') + ') \u2014 AAP may block; confirm to attempt anyway'
              : '';
            pendingConfirm.push({
              id: 'pc' + Date.now() + Math.random().toString(36).slice(2, 6),
              channel: 'lifecycle',
              recipientName: a.unit + ' \u2192 ' + _state + (_reason ? ' (' + _reason + ')' : '') + _woNote,
              equipmentId: target.equipmentId,
              assetUrl: target.assetUrl,
              state: _state,
              reason: _reason,
            });
          }
        }
        if (a.type==='PIN'&&a.unit) {
          const pins = store.load('pins', []);
          if (!pins.includes(a.unit)) { pins.push(a.unit); store.save('pins', pins); }
          try { const _w = require('electron').BrowserWindow.getAllWindows()[0]; if(_w) _w.webContents.send('pins:updated', pins); } catch(e){}
          results.push('Pinned ' + a.unit);
        }
        if (a.type==='UNPIN'&&a.unit) {
          let pins = store.load('pins', []);
          pins = pins.filter(function(p){return p !== a.unit;});
          store.save('pins', pins);
          try { const _w = require('electron').BrowserWindow.getAllWindows()[0]; if(_w) _w.webContents.send('pins:updated', pins); } catch(e){}
          results.push('Unpinned ' + a.unit);
        }
        if (a.type==='SCHEDULE'&&a.action&&a.cron) {
          const schedules = store.load('schedules', []);
          schedules.push({action:a.action, cron:a.cron, created:new Date().toISOString(), active:true});
          store.save('schedules', schedules);
          results.push('Scheduled: ' + a.action + ' (' + a.cron + ')');
        }
        if (a.type==='ASK_INTERNAL' && a.question) {
          // Ask Quick (internal Q&A, query-only: src/orcha/internal-qa.js) through
          // the relay, with its Orcha > Claude safety net. The answer is plain
          // text and becomes the reply Z sees; it is never parsed for actions.
          // Synchronous by design: Z asked a question and is waiting on the answer.
          try {
            const { askInternalQuick } = require('../orcha/internal-qa');
            logger.info('[ai:orcha-action] ASK_INTERNAL -> Quick (internal Q&A): ' +
              (_uc ? '(' + String(a.question).length + ' chars, context turn)' : String(a.question).slice(0, 120)));
            // Context turn (fix 7): isolated lane and a length-only log.
            const air = await askInternalQuick(a.question,
              { signal: opts.signal, requestId: opts.requestId, isolated: !!_uc, redactLog: !!_uc }, { relay });
            if (air && air.ok && air.answer) {
              _internalAnswer = air.answer;
            } else {
              _internalAnswer = "I tried to check with Quick but couldn't get an answer right now (" + ((air && air.error) || 'unknown') + "). I can retry in a sec.";
            }
          } catch (e) {
            if (opts.signal && opts.signal.aborted) throw e;
            logger.warn('[ai:orcha-action] ASK_INTERNAL failed: ' + e.message);
            _internalAnswer = "I ran into a snag reaching Quick — I can try again in a sec.";
          }
        }
        // (duplicate EMAIL handler removed — handled above with real report body)
        if (a.type==='REMIND'&&a.unit&&a.when&&a.note) {
          const reminders = store.load('reminders', []);
          reminders.push({unit:a.unit, when:a.when, note:a.note, created:new Date().toISOString()});
          store.save('reminders', reminders);
          results.push('Reminder set: ' + a.unit + ' on ' + a.when);
        }
        if (a.type==='READ_SLACK') {
          const {readDMs} = require('../../src/scrapers/slack_send');
          try {
            const dms = await readDMs(10);
            if (dms && dms.length) {
              const summary = dms.slice(0,5).map(function(m){ return (m.user||'unknown') + ': ' + (m.text||'').substring(0,100); }).join('\n');
              results.push('📩 Recent messages:\n' + summary);
            } else { results.push('No new messages'); }
          } catch(e) { results.push('Slack read error: ' + e.message); }
        }
      }
      // Learn pattern
      try {
        const patterns = store.load('orchaPatterns', []);
        patterns.push({ts:Date.now(), input:userMsg, actions:(parsed.actions||[]).map(function(a){return a.type;})});
        if (patterns.length > 200) patterns.splice(0, patterns.length - 200);
        store.save('orchaPatterns', patterns);
      } catch(e){}
      // ASK_INTERNAL: Quick's text answer IS the reply Z wanted — return it
      // directly (prefixed briefly) instead of the model's short placeholder.
      if (_internalAnswer) {
        const _finalInternal = _toSlackFormat(_internalAnswer);
        chatHistory.push({role:'user', text:userMsg, ts:Date.now()});
        chatHistory.push({role:'ai', text:_aiMem(_internalAnswer), ts:Date.now()});
        store.save('chatHistory', chatHistory);
        return _uc
          ? {ok:true,text:_finalInternal+_ignoredNote,action:'internal',source:'internal_qa',contextPacking:_packed.report}
          : {ok:true,text:_finalInternal,action:'internal',source:'internal_qa'};
      }
      // DBR_LOOKUP: the lookup text IS the reply (the model's short line is dropped).
      if (_dbrAnswer) {
        const _finalDbr = _toSlackFormat(_dbrAnswer);
        chatHistory.push({role:'user', text:userMsg, ts:Date.now()});
        chatHistory.push({role:'ai', text:_aiMem(_dbrAnswer), ts:Date.now()});
        store.save('chatHistory', chatHistory);
        const _dbrExtra = results.length ? '\n' + results.join('\n') : '';
        return _uc
          ? {ok:true,text:_finalDbr+_dbrExtra+_ignoredNote,action:'dbr-lookup',pendingConfirm,contextPacking:_packed.report}
          : {ok:true,text:_finalDbr+_dbrExtra,action:'dbr-lookup',pendingConfirm};
      }
      // Save to conversation memory
      chatHistory.push({role:'user', text:userMsg, ts:Date.now()});
      chatHistory.push({role:'ai', text:_aiMem(parsed.reply||''), ts:Date.now()});
      store.save('chatHistory', chatHistory);
      return _uc
        ? {ok:true,text:_toSlackFormat(parsed.reply||'')+(results.length?'\n'+results.join('\n'):'')+_ignoredNote,action:results.length?'multi':'chat',pendingConfirm,contextPacking:_packed.report}
        : {ok:true,text:_toSlackFormat(parsed.reply||'')+(results.length?'\n'+results.join('\n'):''),action:results.length?'multi':'chat',pendingConfirm};
    } catch(e) { return {ok:false,text:'Error:'+e.message,action:'chat'}; }
}

// -- Confirmed send --
// processOrchaAction() never sends directly -- it returns a pendingConfirm
// item (recipient + real report body) and the caller (FAB renderer or phone
// companion) must get an explicit confirmation before this runs. Nothing
// goes out without it.
// Wrapper records the user's confirmed send in the assistant action log
// (recipient/state only, never the body). Export name unchanged.
async function confirmSend(item) {
  const result = await _confirmSendImpl(item);
  if (result && result.ok) {
    try { const _al = require('../orcha/awareness/action-log'); const _rec = _al.fromConfirmSend(item, result); if (_rec) _al.record(_rec); } catch (_) {}
  }
  return result;
}

async function _confirmSendImpl(item) {
  if (!item || !item.channel) return { ok: false, error: 'Nothing to send' };
  try {
    if (item.channel === 'slack') {
      const { sendSlackMessage, sendToChannel, openConversation } = require('../../src/scrapers/slack_send');
      const contact = item.contact;
      let r2;
      if (contact && contact.channelId) {
        r2 = await sendToChannel(contact.channelId, item.body);
      } else if (contact && contact.slackId) {
        const chId = await openConversation({ id: contact.slackId, type: 'person' });
        r2 = await sendToChannel(chId, item.body);
      } else if (contact && contact.email) {
        r2 = await sendSlackMessage(contact.email, item.body);
      } else {
        r2 = await sendSlackMessage(item.rawRecipient, item.body);
      }
      const sendOk = !!(r2 && r2.ok !== false);
      return sendOk
        ? { ok: true, message: 'Slack sent to ' + item.recipientName }
        : { ok: false, error: 'Slack send failed' };
    }
    if (item.channel === 'email') {
      const { sendFleetEmail } = require('../scrapers/email_sender');
      const emailRes = await sendFleetEmail({
        to: item.to,
        subject: item.subject,
        htmlBody: item.body ? '<pre>' + item.body.replace(/&/g,'&amp;').replace(/</g,'&lt;') + '</pre>' : '',
        plainText: item.body || '',
      });
      if (emailRes.ok) return { ok: true, message: 'Email sent to ' + item.to };
      // SMTP failed — open the in-app composer pre-filled so the user can still send.
      try {
        const _ew = require('electron').BrowserWindow.getAllWindows()[0];
        if (_ew) _ew.webContents.send('email:compose', { to: item.to, subject: item.subject, body: item.body || '' });
      } catch (_) {}
      return { ok: false, error: 'SMTP failed — composer opened instead' };
    }
    if (item.channel === 'lifecycle') {
      // Real AAP lifecycle mutation, gated behind the confirm click.
      // The conversational MOVE_UNIT path now shares the SAME API-first-with-
      // browser-fallback behaviour as the detail-page button (aap:set-lifecycle
      // in ipc/scrapers.js): the version-locked JSON API + source read-back
      // (and auto-clear of a blocking DVIR when going Active), falling back to
      // the proven BrowserWindow automation on any failure or when the
      // fasConfig.useLifecycleApi flag is off (it is off by default).
      const _applied = (st, rsn) => {
        try {
          const fd = store.load('fleetData', {});
          const t = (fd.rows||[]).find(r => r.equipmentId === item.equipmentId);
          if (t) {
            t.lifecycleState = st;
            if (rsn) t.lifecycleReason = rsn;
            store.save('fleetData', fd);
          }
          const _w = require('electron').BrowserWindow.getAllWindows()[0];
          if (_w) _w.webContents.send('fleet:refresh');
        } catch (_) {}
      };

      // item.reason arrives here as the friendly label the MOVE_UNIT handler
      // built (e.g. 'Healthy', 'Off-site Shop Repair'). The API module wants
      // the AAP reason CODE; the browser automation wants the friendly text.
      const _REASON_CODE = {
        'healthy': 'HEALTHY',
        'off-site shop repair': 'OFFSITE_SHOP_REPAIR',
        'offsite shop repair': 'OFFSITE_SHOP_REPAIR',
        'pm failed': 'PM_FAILED',
        'preventative maintenance': 'PREVENTATIVE_MAINTENANCE',
        'parts delay': 'PARTS_DELAY',
        'damaged-moderate': 'DAMAGED_MODERATE',
        'sensor detected damage': 'SENSOR_DETECTED_DAMAGE',
        'safety inspection post accident': 'SAFETY_INSPECTION_POST_ACCIDENT',
        'license or permit issue': 'LICENSE_OR_PERMIT_ISSUE',
        'impounded/tow': 'IMPOUNDED_TOW',
        'gps malfunctioning': 'GPS_MALFUNCTIONING',
        'campaign': 'CAMPAIGN',
      };
      const _friendlyReason = String(item.reason || '').trim();
      const _codeReason = _REASON_CODE[_friendlyReason.toLowerCase()] || _friendlyReason.toUpperCase().replace(/[\s/]+/g, '_');

      let useApi = false;
      try { useApi = require('../orcha/fas/config').get().useLifecycleApi === true; } catch (_) { useApi = false; }
      if (useApi) {
        try {
          const api = require('../scrapers/aap_lifecycle_api');
          const wantActive = String(item.state).trim().toUpperCase() === 'ACTIVE';
          const r = wantActive
            ? await api.setLifecycleActiveWithDvir({ unit: item.equipmentId, assetUrl: item.assetUrl, reason: _codeReason || 'HEALTHY' })
            : await api.setLifecycleApi({ unit: item.equipmentId, assetUrl: item.assetUrl, state: item.state, reason: _codeReason || '' });
          if (r && (r.status === 'done' || r.status === 'noop') && r.verified) {
            _applied(item.state, item.reason);
            return { ok: true, message: 'Unit ' + item.equipmentId + ' set to ' + item.state + (item.reason ? ' - ' + item.reason : '') + ' in AAP \u2014 VERIFIED' + (r.version ? ' (v' + r.version + ')' : '') + (r.dvirCleared && r.dvirCleared.length ? ' [DVIR cleared: ' + r.dvirCleared.length + ']' : '') };
          }
          if (r && r.status === 'execution_uncertain') {
            return { ok: false, error: 'EXECUTION_UNCERTAIN: the change may have applied but could not be verified \u2014 re-check before relying on it.' };
          }
          if (r && r.needsWorkOrder) {
            return { ok: false, error: 'Open DVIR must be cleared but no open work request was found to reference \u2014 supply a WR number.' };
          }
          try { logger.warn('[lifecycle-confirm] API path failed (' + (r && (r.error || r.status)) + '); falling back to browser automation'); } catch (_) {}
        } catch (e) {
          try { logger.warn('[lifecycle-confirm] API path threw (' + e.message + '); falling back'); } catch (_) {}
        }
      }

      // FALLBACK: proven BrowserWindow automation (gets the friendly reason text).
      const { setLifecycleState } = require('../scrapers/setLifecycle');
      const lr = await setLifecycleState({
        equipmentId: item.equipmentId,
        assetUrl:    item.assetUrl,
        state:       item.state,
        reason:      item.reason || '',
      });
      if (lr && lr.success) {
        _applied(item.state, item.reason);
        return { ok: true, message: 'Unit ' + item.equipmentId + ' set to ' + item.state + (item.reason ? ' - ' + item.reason : '') + ' in AAP' };
      }
      return { ok: false, error: (lr && lr.message) || 'AAP did not confirm the lifecycle change' };
    }
    if (item.channel === 'approve-wr') {
      // Approve a queued work request -> submit it to AAP via the SAME
      // createWorkRequest() path the Review UI uses. The review item (once
      // AI-classified) carries req.payload + req.unit, which is exactly what
      // createWorkRequest(payload, unit, log) expects. Gated behind confirm.
      try {
        const review = store.load('partnerWRs_review', []) || [];
        const item2 = review.find(x => x && String(x.id) === String(item.reviewId));
        if (!item2) return { ok: false, error: 'Review item ' + item.reviewId + ' no longer in the queue.' };
        if (!item2.payload) return { ok: false, error: 'WR ' + item.reviewId + ' is not classified/ready yet — open the Review tab to finish it first.' };
        const fd = store.load('fleetData', {}) || {};
        const unit = (fd.rows || []).find(r => r.equipmentId === item2.unit) || { equipmentId: item2.unit };
        const { createWorkRequest } = require('../scrapers/aap_create_wr');
        const r = await createWorkRequest(item2.payload, unit, (m) => logger.info('[approve-wr] ' + m));
        if (r && (r.ok || r.success || r.workRequestId)) {
          // Mark the review item submitted so it leaves the pending list.
          try {
            const rev2 = store.load('partnerWRs_review', []) || [];
            const idx = rev2.findIndex(x => x && String(x.id) === String(item.reviewId));
            if (idx !== -1) { rev2[idx].status = 'submitted'; rev2[idx].submittedAt = new Date().toISOString(); if (r.workRequestId) rev2[idx].workRequestId = r.workRequestId; store.save('partnerWRs_review', rev2); }
          } catch (_) {}
          return { ok: true, message: 'WR ' + item.reviewId + ' submitted to AAP for ' + item2.unit + (r.workRequestId ? ' (WR ' + r.workRequestId + ')' : ''), unit: item2.unit, workRequestId: r.workRequestId };
        }
        return { ok: false, error: (r && (r.error || r.message)) || 'AAP did not confirm the WR submission' };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    }
    return { ok: false, error: 'Unknown channel: ' + item.channel };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function registerAIHandlers(ctx) {
  _appCtx = ctx; // expose to processOrchaAction (Slack SYNC/SP_PUSH/DBR runners)
  const { suggestDropdowns, askOrcha, sendOrchaChat, loadOrchaConfig, saveOrchaConfig } = require('../../src/scrapers/orcha_ws');
  const relay = require('../orcha/relay');
  const send  = ctx.sendToWindow;

  // Issue #15: prompt length cap
  handle('ai:suggest', async (_e, unit) => {
    if (!unit || typeof unit !== 'object') throw new ConfigError('unit must be an object', 'unit');
    const keyCount = Object.keys(unit).length;
    if (keyCount > MAX_SUGGEST_KEYS) {
      throw new ConfigError('unit object too large (' + keyCount + ' keys, max ' + MAX_SUGGEST_KEYS + ')', 'unit');
    }
    return suggestDropdowns(unit);
  });

  // Issue #15: prompt length cap
  // Phase 3: rate-limited to 1 concurrent call
  // FIX (2026-08-17): was using askOrcha (WS-only, no fallback) which hangs
  // when the Orcha WS queue is busy. Switch to relay.ask — the full automatic
  // chain (Orcha WS -> CLI -> Claude Code -> Bedrock) so ai:ask is reliable for
  // all callers (Daily Call AI Review, WBR Generate, etc.)
  handle('ai:ask', async (_e, prompt, askOpts) => {
    requireStringMax(prompt, 'prompt', MAX_PROMPT_LEN);
    // priority:'high' = an interactive, user-clicked request (WR AI Fill): it
    // jumps ahead of queued background AI work at every queue it passes through.
    // 'low' = batch background fill (long-dwell / analytics fill-all); it is
    // non-high everywhere in legacy mode, so flag-off ordering is unchanged.
    const _priority = (askOpts && (askOpts.priority === 'high' || askOpts.priority === 'low')) ? askOpts.priority : 'normal';
    // Phase 4: traced through AI Core (source 'ui') for observability + task
    // routing classification. Reasoning path (relay cascade) is UNCHANGED.
    return _withAiCore('ui', prompt, async (tr) => {
    // FIX: ai:ask runs through a single-slot limiter (_aiAskLimit). If the
    // underlying relay.ask HANGS (Orcha WS down + claude-code stalling), the one
    // slot is never released, so the NEXT ai:ask (e.g. the next WR's AI Fill)
    // queues behind it forever and "fails as if stuck on the first WR". Guard
    // every call with a hard timeout + AbortSignal so a slow/stuck backend call
    // fails fast, RELEASES the slot, and each WR's AI Fill is independent.
    // 180s hard cap per ai:ask. The relay.ask cascade can try BOTH lanes
    // (Orcha WS, then the claude-code fallback whose credential check adds
    // ~30-50s), and interactive fills often contend with background AI jobs
    // (briefing / relay-reconcile / deep-scan), so a working-but-slow call can
    // run well past 90s. The old 90s cap aborted those mid-flight ("Aborted by
    // caller"). 180s lets a genuinely-working call finish while still failing a
    // truly stuck backend fast enough to release the single ai:ask slot.
    const AI_ASK_TIMEOUT_MS = 180000;
    // Quick verify: only these renderer-selected kinds are accepted (strings only); anything else is ignored.
    // The budget ends 5 s before the 180 s abort. Verify off: no extra options, same result object as before.
    const _verifyOut = {};
    const _vKind = rendererVerifyKind(askOpts);
    const _verifyAsk = _vKind ? verifyOptsFor(relay, _vKind, _verifyOut, { budgetMs: AI_ASK_TIMEOUT_MS - 5000 }) : {};
    const _run = () => {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), AI_ASK_TIMEOUT_MS);
      // Phase 3: relay.askWithTimeout = the old Promise.race (flag off), or a
      // timeout that also cancels the call and frees its slot (abortOnTimeout).
      return relay.askWithTimeout(prompt, {
        signal: ac.signal, priority: _priority, source: 'ui_ai_ask', trace: tr,
        timeoutMs: AI_ASK_TIMEOUT_MS + 2000,
        timeoutMessage: 'ai:ask timed out after ' + (AI_ASK_TIMEOUT_MS / 1000) + 's',
        ..._verifyAsk,
      }).finally(() => clearTimeout(timer));
    };
    const text = await _dispatchAiAsk(_run, _priority);
    // Normalize: relay.ask returns a raw string; callers expect { ok, text }
    if (typeof text === 'string') return (_verifyOut.verify ? { ok: true, text, verify: _verifyOut.verify } : { ok: true, text });
    return text; // in case it's already an object
    });
  });

  // Live AI queue depth for the UI ("Queued — N ahead" on WR AI Fill).
  handle('ai:queue-status', () => {
    const a = _aiAskLimit.stats();
    let r = {}, b = {};
    try { r = relay.queueStats ? relay.queueStats() : {}; } catch (_) {}
    try { const fb = require('../orcha/fleet-brain'); b = fb.getStatus ? fb.getStatus() : {}; } catch (_) {}
    return {
      ok: true,
      askActive: a.active, askQueued: a.queued, askQueuedHigh: a.queuedHigh,
      relayActive: r.active || 0, relayWaiting: r.waiting || 0,
      relayByPriority: r.byPriority || null,
      brainQueue: b.queueLength || 0,
    };
  });

  // FAS knowledge base — the SINGLE SOURCE OF TRUTH for ownership / approval /
  // escalation (SEV) / vendor-routing rules. Exposed so the renderer (Long
  // Dwell AI-fill) injects the SAME authoritative rules the Slack assistant
  // uses, instead of a duplicated embedded rubric that can drift.
  handle('fas-knowledge:get', () => {
    try { return { ok: true, text: require('../orcha/fas-knowledge').FAS_KNOWLEDGE || '' }; }
    catch (e) { return { ok: false, error: e.message, text: '' }; }
  });

  // Issue #13: response now includes `path` field ('chat' or 'fallback')
  // so the renderer knows which code path ran.
  // Phase 3: rate-limited to 1 concurrent call
  handle('ai:chat', async (_e, prompt) => {
    requireStringMax(prompt, 'prompt', MAX_PROMPT_LEN);
    // Phase 4: Fleet Chat traced through AI Core (source 'fleet_chat').
    return _withAiCore('fleet_chat', prompt, async () => _aiChatLimit(async () => {
    // Inject Orcha system directive into every chat call
    const { ORCHA_DIRECTIVE } = require('../orcha/system-prompt');
    // Inject live fleet data summary
    const store = require('../store');
    const fd = store.load('fleetData', {});
    const rows = fd.rows || [];
    const unavail = rows.filter(r => (r.lifecycleState || '').toLowerCase().includes('unavail'));
    const offsite = rows.filter(r => (r.lifecycleReason || '').toLowerCase().includes('offsite'));
    const fleetSummary = '\n\nLIVE FLEET DATA (' + rows.length + ' total units):\n'
      + 'Unavailable: ' + unavail.length + ' | Offsite: ' + offsite.length + ' | Available: ' + (rows.length - unavail.length) + '\n'
      + 'Unavailable units:\n'
      + unavail.slice(0, 40).map(r => r.equipmentId + ' | ' + (r.vendor || 'no vendor') + ' | ' + (r.lifecycleReason || '') + ' | ' + (r.domicileSite || '') + ' | Down: ' + (r.workDuration || '?')).join('\n')
      + '\n';
    prompt = ORCHA_DIRECTIVE + fleetSummary + '\n\nUser: ' + prompt;
    // Quick modes (Quick enabled + connected) route through the relay; every
    // other case keeps the persistent Orcha chat with askOrcha fallback.
    return fleetChatAsk(prompt, { relay, sendOrchaChat, askOrcha, logger });
    }));
  });

  // Orcha config
  handle('orcha:get-config',    () => loadOrchaConfig());
  handle('orcha:save-config',   (_e, config) => {
    logger.info('[AI Config] orcha:save-config called with aiPreference=' + (config && config.aiPreference));
    saveOrchaConfig(config);
    return { ok: true };
  });

  // Relay health / auth
  handle('orcha:test',          async () => relay.healthCheck());
  handle('orcha:status',        () => relay.getStatus());
  handle('orcha:mwinit',        async () => relay.runMwinit());
  handle('orcha:refresh-creds', () => { relay.refreshCredentials(); return { ok: true }; });
  // Live agent discovery — powers the Settings → AI → Orcha Agent dropdown so
  // it reflects exactly the agents this machine's toolbox can call (instead of
  // a hardcoded list that goes stale). Never throws; returns ok:false on any
  // failure so the UI can fall back to its built-in defaults.
  handle('orcha:list-agents',   async (_e, opts) => relay.listAgents(opts || {}));
  // Ask the Claude Code lane which model it's actually running on (for the
  // Settings → AI → Claude Code "Detect current" button).
  handle('claude:detect-model', async () => relay.detectClaudeModel());

  // ── Instance Management (dual-instance cluster) — Stage 7 ──────────────────
  // Read-only status for the dashboard + the control actions. Every control
  // routes through the cluster backend, which enforces leadership/authorization
  // (e.g. handoff only works if WE are the leader) — a UI click cannot bypass
  // those rules. All wrapped so a disabled/absent cluster never throws.
  const _cluster = () => { try { return require('../cluster'); } catch (_) { return null; } };
  handle('cluster:get-dashboard', async () => {
    const c = _cluster(); if (!c) return { enabled: false, unavailable: true };
    try { return await c.getDashboard(); } catch (e) { return { enabled: false, error: e.message }; }
  });
  handle('cluster:set-auto-failover', (_e, on) => {
    const c = _cluster(); if (!c) return { ok: false, error: 'cluster unavailable' };
    return c.setAutoFailover(!!on);
  });
  handle('cluster:handoff', async () => {
    const c = _cluster(); if (!c) return { ok: false, error: 'cluster unavailable' };
    return c.handoffLeadership();
  });
  handle('cluster:set-mode', (_e, mode) => {
    const c = _cluster(); if (!c) return { ok: false, error: 'cluster unavailable' };
    return c.setModeRuntime(String(mode || ''));
  });
  handle('cluster:reconcile', async () => {
    const c = _cluster(); if (!c) return { ok: false, error: 'cluster unavailable' };
    return c.requestReconcile();
  });

  // -- AI Config (preference + per-backend config) --
  // Returns full config: preference, orcha settings, claude settings + live status
  handle('ai:get-ai-config', () => {
    const orchaCfg = (() => {
      try {
        if (fs.existsSync(P.orchaConfig)) return JSON.parse(fs.readFileSync(P.orchaConfig, 'utf8'));
      } catch (_) {}
      return {};
    })();
    const os = require('os'), path = require('path');
    const claudeBin = process.platform === 'win32'
      ? path.join(os.homedir(), 'AppData', 'Local', 'Toolbox', 'bin', 'claude.exe')
      : path.join(os.homedir(), '.toolbox', 'bin', 'claude');
    return {
      aiPreference:     relay.getPreference(),
      mode:             orchaCfg.mode || 'local',
      host:             orchaCfg.host || 'localhost',
      port:             orchaCfg.port || 4799,
      orchaAgentId:     orchaCfg.orchaAgentId || 'orcha_default',
      modelId:          orchaCfg.modelId || '',
      claudeBin,
      claudeTimeoutMs:  orchaCfg.claudeTimeoutMs || 60000,
      claudePoolSize:   relay.getClaudePoolSize ? relay.getClaudePoolSize() : (orchaCfg.claudePoolSize || 1),
      claudeAvailable:  require('fs').existsSync(claudeBin),
    };
  });

  // Save AI config — persists preference + both backends, hot-applies preference
  handle('ai:save-ai-config', (_e, config) => {
    const existing = (() => {
      try {
        if (fs.existsSync(P.orchaConfig)) return JSON.parse(fs.readFileSync(P.orchaConfig, 'utf8'));
      } catch (_) {}
      return {};
    })();
    const merged = {
      ...existing,
      mode:            config.mode             || existing.mode || 'local',
      host:            config.host             || existing.host || 'localhost',
      port:            config.port             || existing.port || 4799,
      aiPreference:    config.aiPreference     || 'auto',
      // Orcha agent selects the server-side model (orcha_default = Opus 4.6).
      orchaAgentId:    config.orchaAgentId     || existing.orchaAgentId || 'orcha_default',
      // Bedrock fallback model. Empty string is a valid "use app default" value,
      // so honor it explicitly when the key is present rather than dropping it.
      modelId:         (config.modelId !== undefined ? config.modelId : (existing.modelId || '')),
      claudeTimeoutMs: config.claudeTimeoutMs  || 60000,
      // Claude Code lane model (passed as `--model`). Empty = claude-code
      // default. Applies to the Claude fallback lane AND attachment reading.
      claudeModelId:   (config.claudeModelId !== undefined ? config.claudeModelId : (existing.claudeModelId || '')),
      // Number of parallel Claude Code worker processes (1-5). Default 1 avoids
      // the startup file-lock race between parallel claude.exe workers.
      claudePoolSize:  Math.min(5, Math.max(1, parseInt(config.claudePoolSize, 10) || existing.claudePoolSize || 1)),
    };
    const tmp = P.orchaConfig + '.tmp';
    fs.mkdirSync(require('path').dirname(P.orchaConfig), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmp, P.orchaConfig);
    relay.setPreference(merged.aiPreference);
    relay.setAgent(merged.orchaAgentId);
    if (relay.setClaudePoolSize) relay.setClaudePoolSize(merged.claudePoolSize);
    relay.setClaudeTimeout(merged.claudeTimeoutMs);
    relay.setClaudeModel(merged.claudeModelId);
    logger.info('[AI Config] Saved. preference=' + merged.aiPreference + ', agent=' + merged.orchaAgentId + ', modelId=' + (merged.modelId || '(default)') + ', claudeModel=' + (merged.claudeModelId || '(default)') + ', claudeTimeoutMs=' + merged.claudeTimeoutMs);
    return { ok: true, preference: merged.aiPreference };
  });

  // Test the Claude Code path directly
  handle('ai:test-claude', () => relay.testClaude());

  // Amazon Quick lane: Test / Connect / Forget / Status (sender-guarded).
  require('./ai-quick').registerQuickIPC(handle, relay, require('../orcha/awareness/screen-context'));

  // Daily Notes - open Relay + Offsite windows side-by-side (with auto-login)
  handle('daily-notes:open-windows', async (_e, opts) => {
    const { runAutoLoginLoop, partitionForUrl } = require('../orcha/auto-login');
    const { width, height } = eScreen.getPrimaryDisplay().workAreaSize;
    const halfW = Math.floor(width / 2);
    const winH  = Math.floor(height * 0.85);
    const topY  = Math.floor(height * 0.05);
    const windows = [];

    if (opts.relayUrl) {
      const partition = partitionForUrl(opts.relayUrl) || '';
      const ses = partition ? eSession.fromPartition(partition) : eSession.defaultSession;
      const relayWin = new BrowserWindow({
        width: halfW, height: winH, x: 0, y: topY,
        title: 'Relay Garage - ' + (opts.unitId || ''),
        icon: require('../config/app-icon').getAppIconPath(),
        webPreferences: { nodeIntegration: false, contextIsolation: true, session: ses },
      });
      runAutoLoginLoop(relayWin, { label: 'ai-split-relay' });
      relayWin.loadURL(opts.relayUrl);
      // After the Relay Garage page loads, auto-toggle the Conversation open and
      // scroll to the latest comment so the user lands right on the thread
      // instead of having to click "Toggle Comments" + scroll down every time.
      // Best-effort: retries a few times (the button renders after data loads)
      // and never throws. Mirrors the selector logic used by the inline split.
      relayWin.webContents.on('did-finish-load', () => {
        try {
          relayWin.webContents.executeJavaScript(
            '(function(){' +
              'if(window.__fleetDailyConv)return;' +
              'var tries=0;' +
              'function go(){' +
                'tries++;' +
                'var done=false;' +
                'var btns=document.querySelectorAll("button,a,[role=button]");' +
                'for(var i=0;i<btns.length;i++){' +
                  'if((btns[i].textContent||"").indexOf("Toggle Comments")>-1){btns[i].click();done=true;break;}' +
                '}' +
                'if(done){' +
                  'window.__fleetDailyConv=true;' +
                  // Give the comments a moment to render, then scroll to newest.
                  'setTimeout(function(){' +
                    'try{' +
                      'var h1s=document.querySelectorAll("h1,h2,h3");var conv=null;' +
                      'for(var j=0;j<h1s.length;j++){if((h1s[j].textContent||"").trim()==="Conversation"){conv=h1s[j];break;}}' +
                      'var sc=document.querySelector(".rg-full-height-sheet")||(conv&&conv.closest("div"))||document.scrollingElement||document.body;' +
                      'if(sc){sc.scrollTop=sc.scrollHeight;}' +
                      'window.scrollTo(0,document.body.scrollHeight);' +
                    '}catch(e){}' +
                  '},1200);' +
                '} else if(tries<10){ setTimeout(go,800); }' +
              '}' +
              'setTimeout(go,1000);' +
            '})()'
          ).catch(() => {});
        } catch (_) {}
      });
      windows.push(relayWin);
    }

    if (opts.offsiteUrl) {
      const partition = partitionForUrl(opts.offsiteUrl) || '';
      const ses = partition ? eSession.fromPartition(partition) : eSession.defaultSession;
      const offsiteWin = new BrowserWindow({
        width: halfW, height: winH, x: halfW, y: topY,
        title: 'Offsite Event - ' + (opts.unitId || ''),
        icon: require('../config/app-icon').getAppIconPath(),
        webPreferences: { nodeIntegration: false, contextIsolation: true, session: ses },
      });
      runAutoLoginLoop(offsiteWin, { label: 'ai-split-offsite' });
      offsiteWin.loadURL(opts.offsiteUrl);
      windows.push(offsiteWin);
    }

    if (windows.length === 1) {
      windows[0].setBounds({ x: Math.floor(width * 0.1), y: topY, width: Math.floor(width * 0.8), height: winH });
    }

    // Link the pair so closing EITHER window closes the other — the user keeps
    // the two side-by-side windows but only has to click close once. A guard
    // flag prevents the mutual 'closed' handlers from recursing.
    if (windows.length === 2) {
      let _closingPair = false;
      const closeSibling = (other) => {
        if (_closingPair) return;
        _closingPair = true;
        try { if (other && !other.isDestroyed()) other.close(); } catch (_) {}
      };
      windows[0].on('closed', () => closeSibling(windows[1]));
      windows[1].on('closed', () => closeSibling(windows[0]));
    }
    return { opened: windows.length };
  });

  // Issue #8: batch size cap + per-unit shape validation
  handle('daily-notes:run', async (_e, units) => {
    if (!Array.isArray(units) || units.length === 0) {
      throw new ConfigError('units must be a non-empty array', 'units');
    }
    if (units.length > MAX_DAILY_NOTES_BATCH) {
      throw new ConfigError(
        'daily-notes:run batch too large (' + units.length + ', max ' + MAX_DAILY_NOTES_BATCH + ')',
        'units'
      );
    }
    // Each element must have a non-empty equipmentId string
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (!u || typeof u !== 'object') {
        throw new ConfigError('units[' + i + '] must be an object', 'units');
      }
      if (typeof u.equipmentId !== 'string' || u.equipmentId.trim() === '') {
        throw new ConfigError('units[' + i + '].equipmentId must be a non-empty string', 'units');
      }
    }
    const { runDailyNotes } = require('../../src/scrapers/daily_notes');
    // V-C: use P.aapCache instead of hardcoded AppData path
    let session = { cookies: [] };
    try {
      if (fs.existsSync(P.aapCache)) session = JSON.parse(fs.readFileSync(P.aapCache, 'utf8'));
    } catch (_) { /* no session yet - proceed without cookies */ }
    return runDailyNotes(units, session, askOrcha, (msg) => {
      logger.info(msg);
      if (send) send('daily-notes:progress', msg);
    });
  });

  handle('daily-notes:get-log', () => {
    const { loadNotesLog } = require('../../src/scrapers/daily_notes');
    return loadNotesLog();
  });
  // S28: Append entry to unit timeline
  handle('ai:append-timeline', async (_e, data) => {
    if (!data || !data.unitId || !data.entry) throw new ConfigError('unitId and entry required', 'data');
    const store = require('../store');
    const ns = store.load('notesStore', {});
    const unit = ns[data.unitId] || {};
    const existing = unit.timeline || '';
    unit.timeline = existing ? existing + '\n' + data.entry : data.entry;
    // Track as a manually-confirmed entry (immutable truth) so a later Orcha
    // deep-scan regeneration merges it back in instead of discarding it when
    // it rebuilds the timeline from raw vendor comments.
    unit.manualEntries = Array.isArray(unit.manualEntries) ? unit.manualEntries : [];
    unit.manualEntries.push(data.entry);
    ns[data.unitId] = unit;
    store.save('notesStore', ns);
    try { const _al = require('../orcha/awareness/action-log'); const _rec = _al.fromTimeline('add', data.unitId, data.entry, 'user'); if (_rec) _al.record(_rec); } catch (_) {}
    
    // Also update fleet_data row
    const fd = store.load('fleetData', {});
    if (fd.rows) {
      const row = fd.rows.find(r => r.equipmentId === data.unitId);
      if (row) row.repairTimeline = unit.timeline;
      store.save('fleetData', fd);
    }

    // Notify renderer for instant refresh (parity with notes:add-timeline)
    try {
      const wins = require('electron').BrowserWindow.getAllWindows();
      const main = wins.find(w => !w.isDestroyed() && w.webContents.getURL().includes('localhost:5173'));
      if (main) main.webContents.send('notes:updated', { unitId: data.unitId, timeline: unit.timeline });
    } catch (e) { /* no active renderer window yet */ }

    logger.info('[AI] Timeline appended for ' + data.unitId + ': ' + data.entry.substring(0, 60));
    return { ok: true };
  });
  // -- Unified Orcha action handler (used by bubble + main) --
  // Only the app's own renderer gets the awareness block; preload is also
  // injected into AAP corp pages, so other senders fail closed (no source).
  handle('ai:orcha-action', async (_e, userMsg) => {
    let _isApp = false;
    try { _isApp = !!require('../orcha/awareness/screen-context')._isAppSender(_e); } catch (_) {}
    return processOrchaAction(userMsg, _isApp ? { source: 'fab' } : {});
  });

  // -- Confirmed send --
  // ai:orcha-action never sends directly — it returns a pendingConfirm item
  // (recipient + real report body) and the renderer shows Send/Cancel buttons.
  // This handler fires ONLY after the user explicitly clicks Send. Regardless
  // of how the original request was phrased, nothing ever goes out without it.
  handle('ai:confirm-send', async (_e, item) => confirmSend(item));




  // Load saved AI preference at startup so relay.ask() uses the correct
  // path immediately -- without this, relay defaults to 'auto' on every
  // restart regardless of what the user saved in AI Config.
  try {
    if (fs.existsSync(P.orchaConfig)) {
      const saved = JSON.parse(fs.readFileSync(P.orchaConfig, 'utf8'));
      if (saved.aiPreference && ['auto', 'orcha', 'claude', 'balanced'].includes(saved.aiPreference)) {
        relay.setPreference(saved.aiPreference);
        logger.info('[AI Config] Startup: loaded preference=' + saved.aiPreference);
      }
    }
  } catch (e) {
    logger.warn('[AI Config] Startup: failed to load saved preference:', e.message);
  }

  // Direct email send from chat compose bubble.
  // Strategy:
  //   1. SMTP (silent) -- if password is configured in Settings -> Accounts -> Email
  //   2. OWA in-app window -- opens an Electron BrowserWindow with the OWA compose URL
  //      pre-filled (To, Subject, Body). Uses the existing session so auth is shared.
  //      Defaults to Office 365 OWA; override via emailConfig.owaUrl.
  handle('ai:send-email', async (_e, data) => {
    if (!data || !data.to || !data.body) throw new Error('to and body required');
    requireStringMax(data.to,   'to',   256);
    if (data.subject) requireStringMax(data.subject, 'subject', 256);
    requireStringMax(data.body, 'body', 32000); // fleet reports can be large

    const { sendFleetEmail, loadEmailConfig } = require('../scrapers/email_sender');
    const cfg    = loadEmailConfig();
    const method = cfg.emailMethod || 'auto';
    // Use <pre> so plain-text fleet reports render with correct spacing on SMTP.
    // OWA path uses data.body (plain text) in the &body= URL param — no HTML.
    const htmlBody = '<pre style="font-family:Courier New,monospace;font-size:12px;white-space:pre-wrap">'
      + (data.body || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
      + '</pre>';

    // Helper: open OWA compose window
    function openOWACompose() {
      const { BrowserWindow, session: eSession } = require('electron');
      const { getAppIconPath } = require('../config/app-icon');
      const owaBase = (cfg.owaUrl || 'https://outlook.office365.com/mail/deeplink/compose').replace(/\/$/, '');
      const owaUrl  = owaBase
        + '?to='      + encodeURIComponent(data.to)
        + '&subject=' + encodeURIComponent(data.subject || 'Message from Fleet Operations Center')
        + '&body='    + encodeURIComponent(data.body || '');
      const owaWin = new BrowserWindow({ width: 960, height: 720, title: 'Compose Email — ' + data.to, icon: getAppIconPath(), webPreferences: { nodeIntegration: false, contextIsolation: true, session: eSession.defaultSession } });
      owaWin.setMenu(null);
      owaWin.loadURL(owaUrl);
      owaWin.once('ready-to-show', () => owaWin.show());
      return { ok: true, method: 'owa' };
    }

    // Microsoft Graph was removed (2026-09-02) — email uses SMTP or OWA only.
    // A legacy 'graph' method value degrades to the auto (SMTP -> OWA) cascade.

    // -- SMTP --
    if (method === 'smtp' || ((method === 'auto' || method === 'graph') && (cfg.password || cfg.pass) && (cfg.password || cfg.pass).trim())) {
      const res = await sendFleetEmail({ to: data.to, subject: data.subject || 'Message from Fleet Operations Center', htmlBody });
      if (res.ok) return { ok: true, method: 'smtp' };
      logger.warn('[ai:send-email] SMTP failed (' + res.error + ')' + (method === 'smtp' ? '' : ', falling back to OWA'));
      if (method === 'smtp') return { ok: false, error: res.error || 'SMTP failed' };
    }

    // -- OWA --
    return openOWACompose();
  });


  // -- ai:build-report --
  // Called by the renderer's direct data-send interceptor BEFORE the AI ever
  // sees the message. Extracts the site/operator from the query, pulls matching
  // rows from the fleet store, and returns the plain-text report that the compose
  // bubble pre-fills. No AI involved — pure data retrieval.
  handle('ai:build-report', (_e, opts) => {
    const query = (opts && opts.query) || '';
    const store = require('../store');
    const fd    = store.load('fleetData', {});
    const rows  = fd.rows || [];
    const notesStore = store.load('notesStore', {});

    if (!rows.length) {
      return { ok: false, error: 'No fleet data loaded — sync first.' };
    }

    const report = _buildEmailReport(query, rows, notesStore);
    if (!report) {
      // Also try extracting a site code directly from the query and checking
      // if it appears anywhere in the data, to give a more helpful error.
      const msgUp = query.toUpperCase();
      const allSites = [...new Set(rows.map(r => (r.domicileSite||'').toUpperCase()).filter(Boolean))];
      const allOps   = [...new Set(rows.map(r => (r.operator||'').toUpperCase()).filter(Boolean))];
      const hit = allSites.find(s => s.length > 2 && msgUp.includes(s))
               || allOps.find(o => o.length > 2 && msgUp.includes(o));
      return {
        ok: false,
        error: hit
          ? 'No units found for ' + hit + ' in current fleet data.'
          : 'No site or operator recognized in your message. Try including the site code (e.g. AVP40).',
      };
    }

    // Extract site label for the subject line
    const msgUp2   = query.toUpperCase();
    const allSites2 = [...new Set(rows.map(r => (r.domicileSite||'').toUpperCase()).filter(Boolean))];
    const allOps2   = [...new Set(rows.map(r => (r.operator||'').toUpperCase()).filter(Boolean))];
    const label     = allSites2.find(s => s.length > 2 && msgUp2.includes(s))
                   || allOps2.find(o => o.length > 2 && msgUp2.includes(o))
                   || 'Fleet';

    return { ok: true, report, label };
  });

  logger.info('AI IPC handlers registered');
}

module.exports = { registerAIHandlers, processOrchaAction, confirmSend, __test__: { dispatchAiAsk: _dispatchAiAsk, createLimiter: _createLimiter, setAppCtx: (c) => { _appCtx = c || null; } } };
